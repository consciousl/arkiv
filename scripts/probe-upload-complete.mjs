#!/usr/bin/env node
/**
 * T-4.8 备注填写、上传完成操作日志与最近上传列表刷新探针（FR-15 / FR-60 / §5.2 步骤 7）
 *
 * 启动真实后端（3112），以 jsdom + Vite SSR 渲染真实 ResourcesPage：
 * - 备注随直传请求提交并在最近上传列表与数据库可见
 * - 每次上传完成写 UPLOAD_COMPLETE 操作日志（含「上传完成」详情）
 * - 连续上传后最近上传列表自动刷新且最新的排在最前
 *
 * 注意：React act() 内不执行真实网络 I/O，事件派发后退出 act 再轮询等待。
 *
 * 用法：`node scripts/probe-upload-complete.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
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
const port = 3112;
const base = `http://127.0.0.1:${port}`;
const username = `__probe_complete_${Date.now()}_${process.pid}`;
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
    env: { ...process.env, SERVER_PORT: String(port) },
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

// ---- jsdom 环境（保留 Node 原生 File / FormData / Response） ----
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
globalThis.XMLHttpRequest = window.XMLHttpRequest;
// Vite SSR 加载的前端模块使用 jsdom FormData，才能被 jsdom XHR 正确序列化为 multipart
globalThis.FormData = window.FormData;
globalThis.XMLHttpRequest = window.XMLHttpRequest;
// Vite SSR 加载的前端模块使用 jsdom FormData，才能被 jsdom XHR 正确序列化为 multipart
globalThis.FormData = window.FormData;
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

let sessionCookieHeader = '';
let csrfCookieHeader = '';
let activeDirect = 0;
let maxConcurrentDirect = 0;

/** 将前端相对路径请求桥接到真实后端，附带真实会话与 CSRF cookie */
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  try {
    const response = await realFetch(`${base}${url}`, { ...init, headers });
    if (url.includes('/api/auth/csrf')) {
      csrfCookieHeader = response.headers.get('set-cookie')?.split(';')[0] ?? csrfCookieHeader;
      dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
    }
    return response;
  } finally {
    // 无操作：并发计数由 XHR send 钩子负责
  }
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
  assert(loginRes.ok, '探针账号登录成功并取得会话');
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
  // XHR 并发计数（直传走 XHR 以获取真实上传进度）
  const nativeSend = window.XMLHttpRequest.prototype.send;
  window.XMLHttpRequest.prototype.send = function patchedSend(...args) {
    // jsdom XHR 不发送 cookie；探针手工同步真实会话与 CSRF cookie
    activeDirect += 1;
    maxConcurrentDirect = Math.max(maxConcurrentDirect, activeDirect);
    this.addEventListener(
      'loadend',
      () => {
        activeDirect -= 1;
      },
      { once: true },
    );
    return nativeSend.apply(this, args);
  };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: ResourcesPage } = await vite.ssrLoadModule('/src/pages/ResourcesPage.tsx');

  const container = document.getElementById('root');
  root = createRoot(container);
  root.render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/resources'] },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(UploadConfigProvider, null, React.createElement(ResourcesPage)),
      ),
    ),
  );
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-dropzone"]')),
    '上传配置加载完成',
  );

  const dropzone = document.querySelector('[data-testid="upload-dropzone"]');
  const fileInput = document.querySelector('[data-testid="upload-input"]');
  assert(Boolean(dropzone) && Boolean(fileInput), '上传面板渲染点选/拖拽区且 accept 来自后端配置');
  assert(
    fileInput?.accept.includes('.pdf') && fileInput?.accept.includes('.png'),
    '隐藏文件输入的 accept 与后端白名单一致',
  );

  // 设置备注
  const textarea = document.querySelector('textarea');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(textarea, '拖拽并发上传备注');
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));

  // 1. 拖拽 2 个不同类型文件，备注随请求提交
  const files = [
    makeFile('T-4.8-说明.txt', Buffer.from('hello arkiv 中文内容\n'), 'text/plain'),
    makeFile(
      'T-4.8-文档.pdf',
      Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'),
      'application/pdf',
    ),
  ];
  const dropEvent = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(dropEvent, 'dataTransfer', { value: { files } });
  dropzone.dispatchEvent(dropEvent);
  await waitFor(
    () => document.getElementById('root').textContent.includes('成功 2 · 失败 0'),
    '拖拽 2 个文件全部成功',
  );

  const text = document.getElementById('root').textContent ?? '';
  assert(text.includes('成功 2 · 失败 0'), '拖拽 2 个不同类型文件并发上传，队列显示全部成功');
  assert(maxConcurrentDirect >= 2, `多文件并发上传生效（峰值并发 ${maxConcurrentDirect}）`);
  assert(text.includes('最近上传（2）'), '上传完成后最近上传列表自动刷新为 2 条');
  assert(
    text.includes('拖拽并发上传备注') &&
      text.includes('T-4.8-说明.txt') &&
      text.includes('T-4.8-文档.pdf'),
    '最近上传列表可见文件名与备注',
  );

  const [rows] = await connection.execute(
    `SELECT original_name, remark, stored_name, uploader_id FROM resources WHERE uploader_id = ?`,
    [username],
  );
  assert(rows.length === 2, '数据库新增 2 条资源记录');
  assert(
    rows.every((r) => r.remark === '拖拽并发上传备注' && r.uploader_id === username),
    '备注与上传者随每个文件正确落库',
  );
  for (const row of rows) {
    const abs = join(storageRoot, row.stored_name);
    uploadedStoredNames.add(row.stored_name);
    assert(existsSync(abs), `磁盘存在落盘文件 ${row.original_name}`);
  }

  const [audits] = await connection.execute(
    `SELECT action, resource_name, detail, result FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE' ORDER BY id`,
    [username],
  );
  assert(audits.length === 2, '上传完成写入 2 条操作日志');
  assert(
    audits.every(
      (a) =>
        a.action === 'UPLOAD_COMPLETE' && a.result === 'SUCCESS' && a.detail.includes('上传完成'),
    ),
    '操作日志动作、结果与「上传完成」详情正确',
  );

  // 2. 再次上传并刷新列表：备注可变化，最新记录置顶
  const textarea2 = document.querySelector('textarea');
  const setter2 = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  ).set;
  setter2.call(textarea2, '第二批评注');
  textarea2.dispatchEvent(new window.Event('input', { bubbles: true }));
  const secondEvent = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(secondEvent, 'dataTransfer', {
    value: { files: [makeFile('T-4.8-追加.md', Buffer.from('# 追加文档\n'), 'text/markdown')] },
  });
  dropzone.dispatchEvent(secondEvent);
  await waitFor(
    () => document.getElementById('root').textContent.includes('成功 3 · 失败 0'),
    '追加上传成功',
  );
  const text2 = document.getElementById('root').textContent ?? '';
  assert(text2.includes('最近上传（3）'), '追加上传后最近上传列表自动刷新为 3 条');
  assert(text2.includes('第二批评注') && text2.includes('T-4.8-追加.md'), '追加上传备注在列表可见');
  const recentText = text2.slice(text2.indexOf('最近上传（3）'));
  assert(
    recentText.indexOf('T-4.8-追加.md') < recentText.indexOf('T-4.8-说明.txt'),
    '最新上传记录排在列表最前',
  );
  const [rowsAfter] = await connection.execute(
    `SELECT stored_name, remark FROM resources WHERE uploader_id = ? AND original_name = 'T-4.8-追加.md'`,
    [username],
  );
  assert(rowsAfter.length === 1 && rowsAfter[0].remark === '第二批评注', '追加上传备注正确落库');
  for (const row of rowsAfter) uploadedStoredNames.add(row.stored_name);
  const [auditsAfter] = await connection.execute(
    `SELECT action FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE'`,
    [username],
  );
  assert(auditsAfter.length === 3, '追加上传后操作日志同步写入第 3 条');

  if (failures.length) {
    console.error(`T-4.8 备注与上传完成探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.8 备注与上传完成探针全部通过（FR-15 / FR-60）');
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
