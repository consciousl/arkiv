#!/usr/bin/env node
/**
 * T-6.3 初始化 / 续传入口封装探针（FR-80 / FR-82 / FR-85 / §5.5）
 *
 * 覆盖：
 * - `pendingChunkIndexes` 纯逻辑（去重、越界剔除、全部已传）
 * - `initChunkUpload` 真实请求：新任务 INIT、幂等续传（含已上传索引）、秒传命中
 * - UploadPanel UI 集成：分片文件 → 续传就绪 → 重新选同文件命中未完成任务并显示待传片数
 *
 * 用法：`node scripts/probe-chunk-init.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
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
const port = 3124;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_initwrap_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-initwrap-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-initwrap-temp-${probeId}`);
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const LAST_MODIFIED = 1760000000000;
const FILE_NAME = 'probe-chunk-init.pdf';
const TOTAL_CHUNKS = 5;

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
function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
function makeContent() {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write('arkiv', offset + 8, 'ascii');
  }
  return buffer;
}

const content = makeContent();
const contentHash = sha256Hex(content);
const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, i) =>
  sha256Hex(content.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, FILE_SIZE))),
);
const fileKey = sha256Hex(
  `${FILE_NAME.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${contentHash}`,
);

// ---- jsdom 环境（保留 Node 原生 File / FormData / Response） ----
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
globalThis.FormData = window.FormData;
globalThis.XMLHttpRequest = window.XMLHttpRequest;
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
    removeEventListener: () => false,
    dispatchEvent: () => false,
  }));

let sessionCookieHeader = '';
let csrfCookieHeader = '';
let csrfToken = '';
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
  return realFetch(`${base}${url}`, { ...init, headers });
};

const vite = await (
  await import('vite')
).createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

let conn;
let child;
let root;
try {
  const { initChunkUpload, pendingChunkIndexes } = await vite.ssrLoadModule(
    '/src/api/chunk-upload.ts',
  );
  assert(
    pendingChunkIndexes(5, [0, 2, 2, 99, -1]).join(',') === '1,3,4',
    'pendingChunkIndexes 去重、剔除越界并升序返回待传索引',
  );
  assert(
    pendingChunkIndexes(3, [0, 1, 2]).length === 0 && pendingChunkIndexes(0, []).length === 0,
    'pendingChunkIndexes 全部已传或总数为 0 返回空数组',
  );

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
  csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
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
  assert(loginRes.ok, '探针账号登录成功并取得会话');

  const initInput = {
    fileKey,
    name: FILE_NAME,
    size: FILE_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  };
  const first = await initChunkUpload(initInput);
  assert(
    first.uploadId &&
      first.status === 'INIT' &&
      !first.canInstantUpload &&
      first.uploadedChunkIndexes.length === 0,
    'initChunkUpload 首次返回新任务 INIT 且无已传索引',
  );

  // 上传 0、2 两片后再次初始化（模拟刷新后重算）
  for (const index of [0, 2]) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${first.uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: `${sessionCookieHeader}; ${csrfCookieHeader}`,
          'X-CSRF-Token': csrfToken,
        },
        body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
      },
    );
    assert(res.status === 200, `上传分片 ${index} 成功`);
  }
  const resumed = await initChunkUpload(initInput);
  assert(
    resumed.uploadId === first.uploadId && resumed.expiresAt === first.expiresAt,
    'initChunkUpload 续传命中同一 upload_id 且不延长过期时间',
  );
  assert(
    resumed.uploadedChunkIndexes.join(',') === '0,2' &&
      pendingChunkIndexes(TOTAL_CHUNKS, resumed.uploadedChunkIndexes).join(',') === '1,3,4',
    '续传返回已上传索引 [0,2]，待传队列剔除后为 [1,3,4]',
  );

  // UploadPanel UI 集成：同文件重新选择命中未完成任务
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );
  const container = document.getElementById('root');
  root = createRoot(container);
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
          React.createElement(UploadPanel, { onUploaded: () => {} }),
        ),
      ),
    ),
  );
  await waitFor(
    () => (document.getElementById('root').textContent ?? '').includes('选择文件'),
    '上传面板渲染',
  );

  const fileInput = container.querySelector('[data-testid="upload-input"]');
  const uiFile = new window.File([content], FILE_NAME, {
    type: 'application/pdf',
    lastModified: LAST_MODIFIED,
  });
  Object.defineProperty(fileInput, 'files', { configurable: true, value: [uiFile] });
  fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(
    () => (document.getElementById('root').textContent ?? '').includes('已上传 2 片、待传 3 片'),
    'UploadPanel 命中未完成任务并显示待传片数',
  );
  const text = document.getElementById('root').textContent ?? '';
  assert(text.includes('续传就绪'), 'UploadPanel 显示续传就绪状态');
  assert(
    text.includes('已找到未完成任务，已上传 2 片、待传 3 片'),
    'UploadPanel 正确剔除已上传分片',
  );

  // 补齐剩余分片并合并，随后再次初始化应命中秒传
  for (const index of [1, 3, 4]) {
    await realFetch(
      `${base}/${apiPrefix}/uploads/${first.uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: `${sessionCookieHeader}; ${csrfCookieHeader}`,
          'X-CSRF-Token': csrfToken,
        },
        body: content.subarray(index * CHUNK_SIZE, Math.min((index + 1) * CHUNK_SIZE, FILE_SIZE)),
      },
    );
  }
  const mergeRes = await realFetch(`${base}/${apiPrefix}/uploads/${first.uploadId}/merge`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `${sessionCookieHeader}; ${csrfCookieHeader}`,
      'X-CSRF-Token': csrfToken,
    },
    body: JSON.stringify({ fileHash: contentHash }),
  }).then((r) => r.json());
  assert(mergeRes?.code === 0, '补齐分片后合并成功');

  const instant = await initChunkUpload(initInput);
  assert(
    instant.canInstantUpload === true &&
      instant.uploadId === '' &&
      instant.status === 'INSTANT' &&
      instant.resource?.id,
    'initChunkUpload 命中已有资源返回秒传结果与资源信息',
  );
} finally {
  if (root) root.unmount();
  if (child) child.kill();
  if (conn) await conn.end().catch(() => {});
  await vite.close().catch(() => {});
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
        [`__probe_initwrap_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_initwrap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_initwrap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_initwrap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_initwrap_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.3 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.3 初始化 / 续传入口封装探针全部通过。');
