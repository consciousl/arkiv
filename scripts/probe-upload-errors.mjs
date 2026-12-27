#!/usr/bin/env node
/**
 * T-4.7 进度、状态、失败重试与明确提示端到端探针（FR-13 / §6.6）
 *
 * 以收窄配置（单文件上限 2MB、直传阈值 1MB）启动真实后端（3111），
 * 通过 jsdom + Vite SSR 渲染真实 UploadPanel，验证：
 * - 超限文件提示含当前上限与处理建议；.exe 非法格式提示含允许扩展名
 * - .pdf 伪装 PNG / .txt 伪装二进制均给出「文件内容与扩展名不匹配」与可操作建议
 * - 成功文件显示 100% 进度条；失败文件显示异常进度条与「重试」按钮
 * - 模拟网络失败后点击「重试」可恢复成功
 *
 * 用法：`node scripts/probe-upload-errors.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import { File as NodeFile } from 'node:buffer';
import { FormData as NodeFormData } from 'undici';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch.bind(globalThis);
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const rawConfig = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const dbDefaults = rawConfig.database;
const db = {
  host: process.env.DB_HOST || dbDefaults.host,
  port: Number(process.env.DB_PORT || dbDefaults.port),
  name: process.env.DB_NAME || dbDefaults.name,
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
};
const storageRoot = resolve(ROOT, process.env.STORAGE_ROOT || rawConfig.storage.root);
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3111;
const base = `http://127.0.0.1:${port}`;
const username = `__probe_errors_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';
const uploadedStoredNames = new Set();
let child;

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}

function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}

async function waitHealthy() {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      UPLOAD_CHUNK_SIZE_BYTES: '1048576',
      UPLOAD_CHUNK_THRESHOLD_BYTES: '1048576',
      UPLOAD_MAX_FILE_SIZE_BYTES: '2097152',
      UPLOAD_REQUEST_BODY_LIMIT_BYTES: '2097152',
      UPLOAD_ALLOWED_EXTENSIONS: '.pdf,.png,.txt',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务端口 ${port} 未就绪`);
}

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: `${base}/resources`,
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
globalThis.HTMLElement = window.HTMLElement;
globalThis.SVGElement = window.SVGElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.MouseEvent = window.MouseEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = false;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.ResizeObserver = globalThis.ResizeObserver;
window.matchMedia =
  window.matchMedia ||
  ((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
globalThis.XMLHttpRequest = window.XMLHttpRequest;
globalThis.FormData = window.FormData;

let sessionCookieHeader = '';
let csrfCookieHeader = '';
let failNextUpload = false;

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  const response = await realFetch(`${base}${url}`, { ...init, headers });
  if (url.includes('/api/auth/csrf')) {
    csrfCookieHeader = response.headers.get('set-cookie')?.split(';')[0] ?? csrfCookieHeader;
    dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  }
  return response;
};

const nativeSend = window.XMLHttpRequest.prototype.send;
window.XMLHttpRequest.prototype.send = function patchedSend(...args) {
  if (failNextUpload) {
    failNextUpload = false;
    this.addEventListener('load', () => {}, { once: true });
    setTimeout(() => this.dispatchEvent(new window.Event('error')), 0);
    return;
  }
  return nativeSend.apply(this, args);
};

const { createServer } = await import('vite');
const vite = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let root;
function makeFile(name, bytes, mime, lastModified = 1760000000000) {
  return new window.File([bytes], name, { type: mime, lastModified });
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}
function rowText(name) {
  const candidates = Array.from(document.getElementById('root').querySelectorAll('div')).filter(
    (el) => el.textContent?.includes(name) && el.textContent?.includes('移除'),
  );
  candidates.sort((a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0));
  return candidates[0]?.textContent ?? '';
}

let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
  });
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  await waitHealthy();

  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  csrfCookieHeader = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookieHeader,
      Origin: base,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  sessionCookieHeader = `${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
  assert(loginRes.ok, '探针账号登录成功');

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );

  root = createRoot(document.getElementById('root'));
  root.render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/resources'] },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(UploadConfigProvider, null, React.createElement(UploadPanel)),
      ),
    ),
  );
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-dropzone"]')),
    '配置加载',
  );

  const dropzone = document.querySelector('[data-testid="upload-dropzone"]');
  function drop(files) {
    const event = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files } });
    dropzone.dispatchEvent(event);
  }

  // 1. 超限、非法格式、伪装类型三类错例
  const pngMagic = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32, 0x41),
  ]);
  drop([
    makeFile('T-4.7-超限.txt', Buffer.alloc(2 * 1024 * 1024 + 10, 0x61), 'text/plain'),
    makeFile('T-4.7-非法.exe', Buffer.from('MZ'), 'application/octet-stream'),
    makeFile('T-4.7-伪装.pdf', pngMagic, 'application/pdf'),
    makeFile('T-4.7-伪装文本.txt', pngMagic, 'text/plain'),
  ]);
  await waitFor(
    () => document.getElementById('root').textContent.includes('成功 0 · 失败 4'),
    '四类错例渲染完成',
  );

  const oversize = rowText('T-4.7-超限.txt');
  assert(
    oversize.includes('超过单文件上限 2 MB') && oversize.includes('拆分或压缩'),
    '超限提示包含当前上限与拆分/压缩建议',
  );
  const exe = rowText('T-4.7-非法.exe');
  assert(
    exe.includes('不支持的文件类型「.exe」') && exe.includes('PDF / PNG / TXT'),
    '非法扩展名提示包含允许扩展名',
  );
  const fakePdf = rowText('T-4.7-伪装.pdf');
  assert(
    fakePdf.includes('文件内容与扩展名「.pdf」不匹配') && fakePdf.includes('重新导出'),
    '伪装 PDF 给出原因与重新导出/另存建议',
  );
  const fakeTxt = rowText('T-4.7-伪装文本.txt');
  assert(
    fakeTxt.includes('文件内容与扩展名「.txt」不匹配'),
    '伪装文本给出文件内容与扩展名不匹配提示',
  );

  // 2. 服务端三重校验文案（扩展名/MIME/magic number）均含可操作建议
  async function postDirect(fileName, bytes, mime) {
    const form = new NodeFormData();
    form.append('file', new NodeFile([bytes], fileName, { type: mime }), fileName);
    const response = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: {
        Cookie: `${sessionCookieHeader}; ${csrfCookieHeader}`,
        'X-CSRF-Token': decodeURIComponent(csrfCookieHeader.split('=')[1] ?? ''),
        Origin: base,
      },
      body: form,
    });
    return response.json();
  }
  const respExe = await postDirect('bad.exe', Buffer.from('MZ'), 'application/octet-stream');
  assert(
    respExe.code === 1002 &&
      respExe.message.includes('当前支持') &&
      respExe.message.includes('另存'),
    '服务端非法格式错误含允许格式与另存建议',
  );
  const respMime = await postDirect('mismatch.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'), 'image/png');
  assert(
    respMime.code === 1002 && respMime.message.includes('另存'),
    '服务端 MIME 不匹配错误含可操作建议',
  );
  const respMagic = await postDirect('disguised.pdf', pngMagic, 'application/pdf');
  assert(
    respMagic.code === 1002 &&
      respMagic.message.includes('文件内容与扩展名') &&
      respMagic.message.includes('重新导出'),
    '服务端伪装格式错误含原因与重新导出建议',
  );

  // 3. 正常文件 100% 进度条
  drop([makeFile('T-4.7-成功.txt', Buffer.from('hello progress\n'), 'text/plain')]);
  await waitFor(
    () => document.getElementById('root').textContent.includes('成功 1 · 失败 4'),
    '正常文件上传成功',
  );
  const successRow = rowText('T-4.7-成功.txt');
  assert(
    successRow.includes('100%') && successRow.includes('上传成功'),
    '成功文件显示 100% 进度条与成功状态',
  );

  const [rows] = await connection.execute(
    `SELECT stored_name FROM resources WHERE uploader_id = ?`,
    [username],
  );
  for (const r of rows) uploadedStoredNames.add(r.stored_name);

  // 4. 模拟一次网络失败并点击「重试」
  failNextUpload = true;
  drop([makeFile('T-4.7-重试.txt', Buffer.from('retry me\n'), 'text/plain')]);
  await waitFor(
    () => document.getElementById('root').textContent.includes('成功 1 · 失败 5'),
    '模拟网络失败',
  );
  const failedRow = rowText('T-4.7-重试.txt');
  assert(
    failedRow.includes('网络连接失败') && failedRow.includes('重试'),
    '网络失败显示可操作提示与「重试」按钮',
  );
  const retryRow = Array.from(document.getElementById('root').querySelectorAll('div')).find(
    (el) =>
      el.querySelector('button') &&
      el.textContent?.includes('T-4.7-重试.txt') &&
      el.textContent?.includes('移除'),
  );
  const retryButton = Array.from(retryRow?.querySelectorAll('button') ?? []).find(
    (btn) => btn.textContent.trim() === '重试',
  );
  assert(!fakePdf.includes('重试'), '伪装格式等校验类失败不显示无效「重试」按钮');
  assert(Boolean(retryButton), '失败队列条目提供「重试」按钮');
  retryButton.click();
  try {
    await waitFor(
      () => document.getElementById('root').textContent.includes('成功 2 · 失败 4'),
      '点击重试后上传成功',
    );
  } catch (err) {
    console.error('[debug] after retry=', document.getElementById('root').textContent);
    throw err;
  }
  assert(
    rowText('T-4.7-重试.txt').includes('100%'),
    `重试成功后进度条到 100%（实际：${rowText('T-4.7-重试.txt')}）`,
  );

  const [rowsAfter] = await connection.execute(
    `SELECT stored_name FROM resources WHERE uploader_id = ?`,
    [username],
  );
  for (const r of rowsAfter) uploadedStoredNames.add(r.stored_name);
  assert(rowsAfter.length === 2, '成功与重试文件共落库 2 条资源，错例无脏记录');

  if (failures.length) {
    console.error(`T-4.7 上传提示与重试探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.7 上传提示与重试探针全部通过（FR-13 / §6.6）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (root) root.unmount();
  await vite.close().catch(() => {});
  dom.window.close();
  if (child && !child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  for (const storedName of uploadedStoredNames) {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(join(storageRoot, storedName));
    } catch {
      // 已清理或不存在
    }
  }
}
