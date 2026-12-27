#!/usr/bin/env node
/**
 * T-6.9 续传识别 UX 探针（§5.1 续传识别 / §5.3 刷新页面、关闭浏览器后重开 / §8.7）
 *
 * 覆盖：
 * - 纯逻辑：formatExpiryTime 本地时间格式化与非法值回退
 * - 场景 A：已完成 60%（3/5 片）后刷新页面/重开浏览器，重选同一文件命中未完成任务，
 *   提示「发现未完成任务，已上传 60%」与过期时间；确认前不上传任何分片；
 *   点击「继续上传」后仅补传剩余 2 片并自动合并，文件字节与摘要一致
 * - 场景 B：命中未完成任务后点击「放弃并取消」，二次确认后调用取消接口，
 *   后端任务/分片登记/临时目录清零且不生成资源
 *
 * 用法：`node scripts/probe-resume-ux.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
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
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
  database: process.env.DB_NAME || dbDefaults.name,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3130;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_resumeux_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-resumeux-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-resumeux-temp-${probeId}`);
const MB = 1024 * 1024;
/** 25 MB / 5MB = 5 片等长分片：3 片正好 60%，2 片正好 40%（§8.7） */
const FILE_SIZE = 25 * MB;
const CHUNK_SIZE = 5 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;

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
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) result.push(...listFiles(full));
    else result.push(full);
  }
  return result;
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
globalThis.ShadowRoot = window.ShadowRoot || class ShadowRoot {};
globalThis.DocumentFragment = window.DocumentFragment;
globalThis.Event = window.Event;
globalThis.MouseEvent = window.MouseEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.XMLHttpRequest = window.XMLHttpRequest;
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

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}
function clickButton(text) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
  if (!button) throw new Error(`未找到按钮「${text}」`);
  button.click();
  return button;
}

const vite = await (
  await import('vite')
).createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let conn;
let child;
let root;
try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      UPLOAD_CHUNK_CONCURRENCY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await tick(250);
  }
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const cookie = `${csrfCookie}; ${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;

  // ---- 纯逻辑：过期时间格式化 ----
  const { formatExpiryTime } = await vite.ssrLoadModule('/src/components/upload/upload-queue.ts');
  const sampleDate = new Date('2026-12-28T06:07:00.000Z');
  const pad = (v) => String(v).padStart(2, '0');
  const expected =
    `${sampleDate.getFullYear()}-${pad(sampleDate.getMonth() + 1)}-${pad(sampleDate.getDate())} ` +
    `${pad(sampleDate.getHours())}:${pad(sampleDate.getMinutes())}`;
  assert(
    formatExpiryTime(sampleDate.toISOString()) === expected,
    '纯逻辑：过期时间按本地中文格式展示',
  );
  assert(
    formatExpiryTime('') === '' && formatExpiryTime('bad') === '',
    '纯逻辑：非法过期时间安全回退',
  );

  const chunkRequests = [];
  const cancelRequests = [];
  const uploadedResults = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?')) {
      chunkRequests.push(Number(new URL(`${base}${url}`).searchParams.get('index')));
    }
    if (url.includes('/cancel')) cancelRequests.push(url);
    return realFetch(`${base}${url}`, { ...init, headers });
  };

  /** 直接调用服务端接口上传前 N 片，模拟页面刷新/浏览器关闭前的进度 */
  async function seedChunks(content, name, uploadedCount) {
    const contentHash = sha256Hex(content);
    const fileKey = sha256Hex(`${name.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${contentHash}`);
    const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
      sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
    );
    const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        fileKey,
        name,
        size: FILE_SIZE,
        mime: 'application/pdf',
        lastModified: LAST_MODIFIED,
        chunkSize: CHUNK_SIZE,
        totalChunks: TOTAL_CHUNKS,
        chunkHashes,
      }),
    }).then((r) => r.json());
    if (initRes?.code !== 0) throw new Error(`模拟初始化失败：${JSON.stringify(initRes)}`);
    for (let index = 0; index < uploadedCount; index += 1) {
      const res = await realFetch(
        `${base}/${apiPrefix}/uploads/${initRes.data.uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            Cookie: cookie,
            'X-CSRF-Token': csrfToken,
          },
          body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
        },
      );
      if (!res.ok) throw new Error(`模拟分片 ${index} 上传失败`);
    }
    return { ...initRes.data, contentHash, chunkHashes };
  }

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );
  /** 每次调用模拟一次页面刷新/重开浏览器：重新挂载组件 */
  function mountPanel() {
    root = createRoot(document.getElementById('root'));
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/resources'] },
        React.createElement(
          AuthProvider,
          null,
          React.createElement(
            UploadConfigProvider,
            null,
            React.createElement(UploadPanel, {
              onUploaded: (result) => uploadedResults.push(result),
            }),
          ),
        ),
      ),
    );
  }
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '上传面板配置加载完成',
  );
  const panelText = () => document.getElementById('root').textContent ?? '';
  function selectFile(tag, prefix) {
    const name = `${prefix}-resumeux.pdf`;
    const content = makeContent(tag);
    const file = new window.File([content], name, {
      type: 'application/pdf',
      lastModified: LAST_MODIFIED,
    });
    const input = document.querySelector('[data-testid="upload-input"]');
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    return { name, content };
  }

  // ---- 场景 A：上传到 60% 后刷新页面并重选同文件 ----
  const aFile = { name: 'T-6.9-A-resumeux.pdf', content: makeContent('resumeux-a-') };
  const aSeed = await seedChunks(aFile.content, aFile.name, 3);
  chunkRequests.length = 0;
  cancelRequests.length = 0;
  uploadedResults.length = 0;
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 A 页面刷新后重新挂载',
  );
  selectFile('resumeux-a-', 'T-6.9-A');
  await waitFor(() => panelText().includes('发现未完成任务'), '场景 A 命中未完成任务提示');
  const aExpiryText = formatExpiryTime(aSeed.expiresAt);
  assert(
    panelText().includes('发现未完成任务，已上传 60%') && panelText().includes(aExpiryText),
    `场景 A：提示「已上传 60%」与过期时间 ${aExpiryText}`,
  );
  assert(chunkRequests.length === 0, '场景 A：用户确认前不自动上传任何分片');
  clickButton('继续上传');
  await waitFor(() => panelText().includes('上传成功（分片合并）'), '场景 A 续传并合并完成');
  assert(
    chunkRequests.length === 2 && chunkRequests.every((index) => index >= 3),
    `场景 A：仅补传剩余 2 片（实际请求 ${chunkRequests.join(',')}），不重传已完成 60%`,
  );
  assert(
    uploadedResults.length === 1 && uploadedResults[0].originalName === aFile.name,
    '场景 A：续传完成后触发 onUploaded 刷新列表',
  );
  const [[aResource]] = await conn.query(
    'SELECT content_hash, relative_path FROM resources WHERE uploader_id = ? AND original_name = ?',
    [username, aFile.name],
  );
  assert(
    aResource?.content_hash === aSeed.contentHash &&
      sha256Hex(readFileSync(join(storageRoot, aResource.relative_path))) === aSeed.contentHash,
    '场景 A：合并后文件字节与整体摘要一致',
  );
  assert(
    listFiles(join(tempRoot, aSeed.uploadId)).length === 0,
    '场景 A：合并后临时分片目录无残留',
  );

  // ---- 场景 B：命中未完成任务后放弃并取消 ----
  const bFile = { name: 'T-6.9-B-resumeux.pdf', content: makeContent('resumeux-b-') };
  const bSeed = await seedChunks(bFile.content, bFile.name, 2);
  chunkRequests.length = 0;
  cancelRequests.length = 0;
  uploadedResults.length = 0;
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 B 页面刷新后重新挂载',
  );
  selectFile('resumeux-b-', 'T-6.9-B');
  await waitFor(() => panelText().includes('发现未完成任务'), '场景 B 命中未完成任务提示');
  assert(panelText().includes('发现未完成任务，已上传 40%'), '场景 B：提示已上传 40%');
  clickButton('放弃并取消');
  await waitFor(
    () => document.body.textContent.includes('放弃后将取消服务端未完成任务并清除已上传分片'),
    '场景 B 放弃二次确认弹层',
  );
  assert(
    document.body.textContent.includes('放弃后将取消服务端未完成任务并清除已上传分片'),
    '场景 B：放弃前要求二次确认',
  );
  clickButton('确定放弃');
  await waitFor(() => panelText().includes('暂无上传任务'), '场景 B 队列清空');
  await tick(300);
  assert(
    cancelRequests.length === 1 && cancelRequests[0].includes(bSeed.uploadId),
    '场景 B：确认后调用一次 POST /api/uploads/:upload_id/cancel',
  );
  const [[bTask]] = await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?', [
    bSeed.uploadId,
  ]);
  const [[bChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [bSeed.uploadId],
  );
  assert(Number(bTask.n) === 0 && Number(bChunks.n) === 0, '场景 B：后端任务与分片登记归零');
  assert(
    listFiles(join(tempRoot, bSeed.uploadId)).length === 0,
    '场景 B：放弃后临时分片目录无残留',
  );
  const [[bResource]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND original_name = ?',
    [username, bFile.name],
  );
  assert(Number(bResource.n) === 0 && uploadedResults.length === 0, '场景 B：未生成资源记录');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  if (root) root.unmount();
  await vite.close().catch(() => {});
  dom.window.close();
  if (child && !child.killed) child.kill('SIGTERM');
  if (conn) await conn.end().catch(() => {});
  for (const target of [storageRoot, tempRoot]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
  const cleanup = await mysql.createConnection(db).catch(() => null);
  if (cleanup) {
    await cleanup
      .query(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id LIKE ?)',
        [`__probe_resumeux_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_resumeux_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_resumeux_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_resumeux_%`,
        `__probe_resumeux_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_resumeux_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_resumeux_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.9 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.9 续传识别 UX 探针全部通过。');
