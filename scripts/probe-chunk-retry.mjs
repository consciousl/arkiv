#!/usr/bin/env node
/**
 * T-6.5 单片失败自动重试探针（FR-86 / §5.6）
 *
 * 覆盖：
 * - runChunkPool 纯逻辑：指数退避、maxRetries 上限、失败单片不影响其他片、退避期间取消
 * - 真实后端 + jsdom 渲染真实 UploadPanel（UPLOAD_CHUNK_RETRY_TIMES=2）：
 *   1. 人为让某一片返回 500 两次，该片重试成功且其他片进度不受影响
 *   2. 单片持续 500 超过重试次数后整体标记失败，点击「重试」仅补传剩余片
 *   3. 网络断开暂停队列、恢复后仅继续剩余分片，已完成分片不重传
 *
 * 用法：`node scripts/probe-chunk-retry.mjs`（先增量编译后端）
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
const port = 3126;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_retry_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-retry-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-retry-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
const LAST_MODIFIED = 1760000000000;
const TOTAL_CHUNKS = 5;
const RETRY_TIMES = 2;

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
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function fakeServerError() {
  return new Response(JSON.stringify({ code: 50000, message: '模拟服务端临时错误' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });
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

let online = true;
Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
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
let sampler;
try {
  const { runChunkPool, defaultRetryDelayMs, normalizeConcurrency } = await vite.ssrLoadModule(
    '/src/utils/chunk-pool.ts',
  );

  // ---- 1. 纯逻辑：指数退避、重试上限、不影响其他片、退避期间取消 ----
  assert(
    defaultRetryDelayMs(1) === 300 &&
      defaultRetryDelayMs(2) === 600 &&
      defaultRetryDelayMs(3) === 1200 &&
      defaultRetryDelayMs(10) === 5000,
    'defaultRetryDelayMs 为 300/600/1200 指数退避且上限 5000ms',
  );
  assert(normalizeConcurrency(4) === 4, 'normalizeConcurrency 仍按配置并发钳制');

  const delays = [];
  const calls = new Map();
  const withRetry = await runChunkPool(
    [0, 1, 2, 3],
    2,
    async (index) => {
      calls.set(index, (calls.get(index) ?? 0) + 1);
      if (index === 2 && (calls.get(index) ?? 0) <= 3) throw new Error('transient 500');
    },
    {
      maxRetries: 3,
      retryDelayMs: (attempt) => {
        delays.push(defaultRetryDelayMs(attempt));
        return 0;
      },
    },
  );
  assert(
    withRetry.succeeded.length === 4 &&
      withRetry.failed.length === 0 &&
      calls.get(2) === 4 &&
      calls.get(0) === 1 &&
      calls.get(1) === 1 &&
      calls.get(3) === 1,
    'maxRetries=3：单片前 3 次失败第 4 次成功，其余片仅尝试 1 次',
  );
  assert(
    delays.join(',') === '300,600,1200',
    `退避按 300/600/1200 递增（实测 ${delays.join('/')}）`,
  );

  const exhausted = new Map();
  const failedResult = await runChunkPool(
    [0, 1, 2],
    2,
    async (index) => {
      exhausted.set(index, (exhausted.get(index) ?? 0) + 1);
      if (index === 1) throw new Error('always 500');
    },
    { maxRetries: 3, retryDelayMs: () => 0 },
  );
  assert(
    failedResult.succeeded.length === 2 &&
      failedResult.failed.length === 1 &&
      failedResult.failed[0].index === 1 &&
      exhausted.get(1) === 4 &&
      exhausted.get(0) === 1,
    '超过 maxRetries 后仅该片进入 failed，其他片照常成功',
  );

  const abortDuringBackoff = new AbortController();
  let backoffStarted = false;
  const cancelled = await runChunkPool(
    [0, 1, 2, 3],
    1,
    async (index) => {
      if (index === 0) throw new Error('backoff');
    },
    {
      maxRetries: 3,
      signal: abortDuringBackoff.signal,
      retryDelayMs: () => {
        backoffStarted = true;
        abortDuringBackoff.abort();
        return 50;
      },
    },
  );
  assert(
    cancelled.cancelled && backoffStarted && cancelled.succeeded.length === 0,
    '退避期间取消立即停止取新片',
  );

  // ---- 2. 真实后端：启动服务（配置化 chunkRetryTimes=2） ----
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
      UPLOAD_CHUNK_RETRY_TIMES: String(RETRY_TIMES),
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
  const configRes = await realFetch(`${base}/${apiPrefix}/uploads/config`, {
    headers: { Cookie: cookie },
  });
  const configData = (await configRes.json()).data ?? {};
  assert(
    configData.chunkRetryTimes === RETRY_TIMES && configData.chunkConcurrency === 4,
    `GET /api/uploads/config 下发 chunkRetryTimes=${RETRY_TIMES} 与 chunkConcurrency=4`,
  );

  // 分片请求故障注入器
  let chunkHandler = null;
  const chunkRequests = [];
  const seenMessages = new Set();
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?')) {
      const index = Number(new URL(`${base}${url}`).searchParams.get('index'));
      chunkRequests.push(index);
      if (chunkHandler) {
        const overridden = chunkHandler(index, chunkRequests.filter((i) => i === index).length);
        if (overridden) return overridden;
      }
    }
    return realFetch(`${base}${url}`, { ...init, headers });
  };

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
        React.createElement(UploadConfigProvider, null, React.createElement(UploadPanel, null)),
      ),
    ),
  );
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '上传面板配置加载完成',
  );
  const fileInput = document.querySelector('[data-testid="upload-input"]');
  const panelText = () => document.getElementById('root').textContent ?? '';
  const occurrences = (text, needle) => text.split(needle).length - 1;
  // 持续采样界面文本，捕捉退避期间短暂出现的重试提示（随后会被最终状态覆盖）
  sampler = setInterval(() => {
    const text = panelText();
    if (text.includes('后第 1 次重试') || text.includes('后第 2 次重试')) seenMessages.add(text);
  }, 10);
  function selectFile(tag, prefix) {
    const name = `${prefix}-retry.pdf`;
    const content = makeContent(tag);
    const file = new window.File([content], name, {
      type: 'application/pdf',
      lastModified: LAST_MODIFIED,
    });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    return { content, name };
  }

  // ---- 场景 A：人为让第 3 片（index=2）连续两次 500，第 3 次成功 ----
  chunkRequests.length = 0;
  chunkHandler = (index, count) => {
    if (index === 2 && count <= RETRY_TIMES) return fakeServerError();
    return null;
  };
  const a = selectFile('retry-a-', 'T-6.5-A');
  await waitFor(
    () => occurrences(panelText(), '全部分片已上传，等待合并') >= 1,
    '场景 A 全部分片就绪',
  );
  const countOf = (index) => chunkRequests.filter((i) => i === index).length;
  assert(
    countOf(2) === RETRY_TIMES + 1 &&
      [0, 1, 3, 4].every((i) => countOf(i) === 1) &&
      chunkRequests.length === TOTAL_CHUNKS + RETRY_TIMES,
    `场景 A：第 3 片重试 ${RETRY_TIMES} 次后成功，其余 4 片各仅传 1 次（总请求 ${chunkRequests.length}）`,
  );
  assert(
    Array.from(seenMessages).some(
      (m) => m.includes('300ms 后第 1 次重试') || m.includes('600ms 后第 2 次重试'),
    ),
    '场景 A：界面给出单片指数退避重试提示',
  );
  assert(
    chunkRequests.findIndex((i, pos) => i === 2 && pos === chunkRequests.length - 1) > 0 &&
      countOf(0) === 1 &&
      countOf(1) === 1,
    '场景 A：第 3 片重试期间其他分片进度不受影响',
  );
  const [[aChunks]] = await conn.query(
    `SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE file_key = ?)`,
    [sha256Hex(`${a.name.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${sha256Hex(a.content)}`)],
  );
  assert(Number(aChunks.n) === TOTAL_CHUNKS, '场景 A：数据库登记 5 片无缺失');

  // ---- 场景 B：单片持续 500 超过重试次数 → 整体失败 → 手动「重试」 ----
  chunkRequests.length = 0;
  let blockIndex1 = true;
  chunkHandler = (index) => (blockIndex1 && index === 1 ? fakeServerError() : null);
  selectFile('retry-b-', 'T-6.5-B');
  await waitFor(() => panelText().includes('已重试 2 次'), '场景 B 超过重试次数标记失败');
  assert(panelText().includes('分片上传失败（已重试 2 次）'), '场景 B：超次失败给出明确提示');
  assert(countOf(1) === RETRY_TIMES + 1, '场景 B：失败片共尝试 首次 + 2 次重试');
  const retryButton = Array.from(document.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === '重试',
  );
  assert(Boolean(retryButton), '场景 B：失败队列出现「重试」按钮');
  const beforeManual = chunkRequests.length;
  blockIndex1 = false;
  retryButton.click();
  await waitFor(
    () => occurrences(panelText(), '全部分片已上传，等待合并') >= 2,
    '场景 B 手动重试补齐',
  );
  assert(
    countOf(1) === RETRY_TIMES + 2 && chunkRequests.length === beforeManual + 1,
    `场景 B：手动重试仅补传失败片（新增 ${chunkRequests.length - beforeManual} 个请求）`,
  );
  const [[bChunks]] = await conn.query(
    `SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE file_key = ?)`,
    [
      sha256Hex(
        `T-6.5-B-retry.pdf`.toLowerCase() +
          `|${FILE_SIZE}|${LAST_MODIFIED}|${sha256Hex(makeContent('retry-b-'))}`,
      ),
    ],
  );
  assert(Number(bChunks.n) === TOTAL_CHUNKS, '场景 B：手动重试后数据库登记 5 片');

  // ---- 场景 C：网络断开暂停队列，恢复后仅续传剩余分片 ----
  chunkRequests.length = 0;
  chunkHandler = null;
  selectFile('retry-c-', 'T-6.5-C');
  await waitFor(() => chunkRequests.length >= 2, '场景 C 分片上传已开始');
  online = false;
  window.dispatchEvent(new window.Event('offline'));
  await waitFor(() => panelText().includes('网络已断开，已暂停'), '场景 C 断网暂停');
  const pausedCount = chunkRequests.length;
  const pausedText = panelText();
  assert(pausedText.includes('网络已断开，已暂停'), '场景 C：断网后队列标记暂停并保留已传进度');
  const [cRows] = await conn.query(
    `SELECT chunk_index FROM upload_chunks
     WHERE upload_id IN (SELECT id FROM upload_tasks WHERE file_key = ?)`,
    [
      sha256Hex(
        `T-6.5-C-retry.pdf|${FILE_SIZE}|${LAST_MODIFIED}|${sha256Hex(makeContent('retry-c-'))}`,
      ),
    ],
  );
  const persisted = new Set(cRows.map((row) => Number(row.chunk_index)));
  await tick(450);
  assert(chunkRequests.length === pausedCount, '场景 C：暂停期间不再发出新的分片请求');
  online = true;
  window.dispatchEvent(new window.Event('online'));
  await waitFor(
    () => occurrences(panelText(), '全部分片已上传，等待合并') >= 3,
    '场景 C 恢复网络后继续',
  );
  const resumedRequests = chunkRequests.slice(pausedCount);
  assert(
    new Set(resumedRequests).size === TOTAL_CHUNKS &&
      resumedRequests.every((index) => !persisted.has(index)),
    `场景 C：恢复后仅补传未完成分片（已落库 ${persisted.size} 片未重传，恢复请求 ${resumedRequests.length} 次）`,
  );
  const [[cChunks]] = await conn.query(
    `SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE file_key = ?)`,
    [
      sha256Hex(
        `${'T-6.5-C-retry.pdf'.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${sha256Hex(makeContent('retry-c-'))}`,
      ),
    ],
  );
  assert(Number(cChunks.n) === TOTAL_CHUNKS, '场景 C：恢复后数据库登记 5 片');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  if (sampler) clearInterval(sampler);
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
        [`__probe_retry_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_retry_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_retry_%`,
        `__probe_retry_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_retry_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_retry_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.5 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.5 单片失败自动重试探针全部通过。');
