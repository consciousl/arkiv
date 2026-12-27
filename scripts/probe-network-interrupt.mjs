#!/usr/bin/env node
/**
 * T-7.1 网络中断 / 请求超时探针（§5.3 第 1 行 / FR-86）
 *
 * 覆盖三种中断方式：
 * - 断网：offline 事件 + fetch 网络错误，暂停队列并保留已成功分片；恢复后仅补传剩余分片
 * - 代理断连：连接重置（fetch TypeError），不触发 offline 事件，自动退避重试仅重试失败/在途分片
 * - 请求超时：504 网关超时与 TimeoutError，自动重试仅重试超时分片
 * 每种方式均校验：不重传已完成分片、合并成功、文件内容与摘要一致、无脏记录与临时分片残留
 *
 * 用法：`node scripts/probe-network-interrupt.mjs`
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
const port = 3131;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_netint_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-netint-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-netint-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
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
let online = true;
Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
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

  let chunkHandler = null;
  const chunkRequests = [];
  let successfulChunks = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?')) {
      const index = Number(new URL(`${base}${url}`).searchParams.get('index'));
      const attempt = chunkRequests.filter((i) => i === index).length + 1;
      chunkRequests.push(index);
      if (chunkHandler) {
        const overridden = chunkHandler(index, attempt);
        if (overridden === 'reset') throw new TypeError('Failed to fetch');
        if (overridden === 'timeout')
          throw new DOMException('The operation timed out', 'TimeoutError');
        if (overridden) return overridden;
      }
    }
    const response = await realFetch(`${base}${url}`, { ...init, headers });
    if (url.includes('/chunks?') && response.ok) successfulChunks += 1;
    return response;
  };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );
  function mountPanel() {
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
  }
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '上传面板配置加载完成',
  );
  const panelText = () => document.getElementById('root').textContent ?? '';
  function selectFile(tag, prefix) {
    const name = `${prefix}-netint.pdf`;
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
  const attemptsOf = (index) => chunkRequests.filter((i) => i === index).length;
  async function assertResource(name, expectedSha) {
    const [[row]] = await conn.query(
      'SELECT content_hash, relative_path FROM resources WHERE uploader_id = ? AND original_name = ?',
      [username, name],
    );
    assert(
      row?.content_hash === expectedSha &&
        sha256Hex(readFileSync(join(storageRoot, row.relative_path))) === expectedSha,
      `${name}：合并落库且下载内容与源文件逐字节一致`,
    );
    const [[chunks]] = await conn.query(
      'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
      [username],
    );
    assert(Number(chunks.n) === 0, `${name}：合并后 upload_chunks 清空无脏记录`);
    const [[tasks]] = await conn.query(
      "SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ? AND status <> 'COMPLETED'",
      [username],
    );
    assert(Number(tasks.n) === 0, `${name}：无未完成/失败残留任务`);
    assert(listFiles(tempRoot).length === 0, `${name}：临时目录无残留分片`);
  }

  // ---- 场景 1：断网（offline 事件 + fetch 网络错误） ----
  online = true;
  chunkRequests.length = 0;
  let dropNetwork = false;
  chunkHandler = (index) => {
    if (dropNetwork && index >= 2) return 'reset';
    return null;
  };
  successfulChunks = 0;
  const a = selectFile('netint-a-', 'T-7.1-A');
  await waitFor(() => successfulChunks === 2, '场景 1 前 2 片已成功落库');
  dropNetwork = true;
  online = false;
  window.dispatchEvent(new window.Event('offline'));
  await waitFor(() => panelText().includes('网络已断开，已暂停'), '场景 1 断网暂停生效');
  const pausedCount = chunkRequests.length;
  const [[pausedChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
    [username],
  );
  assert(
    Number(pausedChunks.n) === 2 && pausedCount >= 2,
    `场景 1 断网：已成功 2 片保留（请求 ${chunkRequests.join(',')}），暂停期间不发新请求`,
  );
  await tick(400);
  assert(chunkRequests.length === pausedCount, '场景 1 断网：等待期间不再发起新分片请求');
  dropNetwork = false;
  online = true;
  window.dispatchEvent(new window.Event('online'));
  await waitFor(() => panelText().includes('上传成功（分片合并）'), '场景 1 恢复后合并完成');
  const resumed = chunkRequests.slice(pausedCount);
  assert(
    chunkRequests.length === pausedCount + 3 &&
      resumed.join(',') === '2,3,4' &&
      [0, 1].every((index) => attemptsOf(index) === 1),
    `场景 1 断网：恢复后仅补传剩余 3 片（${resumed.join(',')}），已完成 2 片不重传`,
  );
  await assertResource(a.name, sha256Hex(a.content));

  // ---- 场景 2：代理断连（连接重置，不触发 offline 事件） ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 2 面板重新挂载',
  );
  chunkRequests.length = 0;
  chunkHandler = (index, attempt) =>
    attempt === 1 && (index === 1 || index === 3) ? 'reset' : null;
  const b = selectFile('netint-b-', 'T-7.1-B');
  await waitFor(
    () => panelText().includes('上传成功（分片合并）'),
    '场景 2 代理断连自动重试后合并完成',
  );
  assert(
    chunkRequests.length === TOTAL_CHUNKS + 2 &&
      [0, 2, 4].every((index) => attemptsOf(index) === 1) &&
      [1, 3].every((index) => attemptsOf(index) === 2),
    `场景 2 代理断连：仅重置的 1、3 片重试一次，总请求 ${chunkRequests.length}≈剩余分片数`,
  );
  await assertResource(b.name, sha256Hex(b.content));

  // ---- 场景 3：请求超时（504 网关超时 + TimeoutError） ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 3 面板重新挂载',
  );
  chunkRequests.length = 0;
  const gatewayTimeout = () =>
    new Response(JSON.stringify({ code: 504, message: '网关超时，请稍后重试', data: null }), {
      status: 504,
      headers: { 'Content-Type': 'application/json' },
    });
  chunkHandler = (index, attempt) => {
    if (index === 2 && attempt <= 2) return gatewayTimeout();
    if (index === 4 && attempt === 1) return 'timeout';
    return null;
  };
  const c = selectFile('netint-c-', 'T-7.1-C');
  await waitFor(
    () => panelText().includes('上传成功（分片合并）'),
    '场景 3 超时自动重试后合并完成',
  );
  assert(
    chunkRequests.length === TOTAL_CHUNKS + 3 &&
      [0, 1, 3].every((index) => attemptsOf(index) === 1) &&
      attemptsOf(2) === 3 &&
      attemptsOf(4) === 2,
    `场景 3 请求超时：仅超时的 2、4 片重试，总请求 ${chunkRequests.length}≈剩余分片数`,
  );
  await assertResource(c.name, sha256Hex(c.content));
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
        [`__probe_netint_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_netint_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_netint_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_netint_%`,
        `__probe_netint_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_netint_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_netint_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.1 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.1 网络中断 / 请求超时探针全部通过。');
