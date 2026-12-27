#!/usr/bin/env node
/**
 * T-6.7 暂停 / 继续 / 取消交互探针（FR-86 / §5.5 取消 / §5.3 用户主动取消）
 *
 * 覆盖：
 * - 手动暂停立即停止取新片并中止在途请求，已成功分片保留、进度不虚涨
 * - 网络恢复不自动恢复手动暂停；点击「继续」仅补传未完成分片，已落库分片不重传
 * - 取消须二次确认；确认后调用 POST /api/uploads/:upload_id/cancel，
 *   前端队列清空、后端任务与分片登记归零、磁盘临时目录无残留
 *
 * 用法：`node scripts/probe-chunk-controls.mjs`
 */
import { spawn } from 'node:child_process';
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
const port = 3128;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_ctrl_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-ctrl-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-ctrl-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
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
async function waitFor(predicate, label, timeoutMs = 15000) {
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
function clickIfExists(text) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
  if (!button) return false;
  button.click();
  return true;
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

  let chunkDelayMs = 0;
  let pauseOnFirstChunk = false;
  let firstChunkSucceeded = false;
  let pauseClicked = false;
  const chunkRequests = [];
  const cancelRequests = [];
  const initRequests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?')) {
      chunkRequests.push(Number(new URL(`${base}${url}`).searchParams.get('index')));
      if (chunkDelayMs > 0) {
        await new Promise((r) => setTimeout(r, chunkDelayMs));
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      }
      // 首片已成功后，后续分片请求等待主流程点击「暂停」，避免操作窗口被错过
      if (pauseOnFirstChunk && firstChunkSucceeded && !pauseClicked) {
        for (let i = 0; i < 100 && !pauseClicked && !init.signal?.aborted; i += 1) {
          await tick(50);
        }
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      }
    }
    const response = await realFetch(`${base}${url}`, { ...init, headers });
    if (url.includes('/cancel')) cancelRequests.push(url);
    if (url.includes('/uploads/init')) initRequests.push(Date.now());
    if (pauseOnFirstChunk && !firstChunkSucceeded && url.includes('/chunks?') && response.ok) {
      firstChunkSucceeded = true;
    }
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
    const name = `${prefix}-controls.pdf`;
    const file = new window.File([makeContent(tag)], name, {
      type: 'application/pdf',
      lastModified: LAST_MODIFIED,
    });
    const input = document.querySelector('[data-testid="upload-input"]');
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  }

  // ---- 场景 A：手动暂停 → 网络恢复不自动继续 → 手动继续 ----
  chunkDelayMs = 600;
  pauseOnFirstChunk = true;
  firstChunkSucceeded = false;
  pauseClicked = false;
  chunkRequests.length = 0;
  selectFile('ctrl-a-', 'T-6.7-A');
  await waitFor(() => {
    if (!firstChunkSucceeded) return false;
    if (!clickIfExists('暂停')) return false;
    pauseClicked = true;
    return true;
  }, '场景 A 首片成功后点击暂停');
  await waitFor(() => panelText().includes('已暂停上传'), '场景 A 手动暂停生效');
  assert(initRequests.length === 1, '场景 A：初始化请求仅发起 1 次（无重复初始化覆盖状态）');
  assert(panelText().includes('已暂停'), '场景 A：手动暂停显示「已暂停」与剩余片数');
  const pausedCount = chunkRequests.length;
  const pausedText = panelText();
  const pausedPercent = /(\d+)%/.exec(pausedText)?.[1] ?? '';
  const pausedBytes = /已传 ([^·\n]+) \/ 21 MB/.exec(pausedText)?.[1] ?? '';
  assert(
    pausedBytes === '5 MB' && pausedPercent === '24',
    '场景 A：暂停保留已成功首片（5 MB / 24%）',
  );
  await tick(1300);
  assert(
    chunkRequests.length === pausedCount &&
      /(\d+)%/.exec(panelText())?.[1] === pausedPercent &&
      /已传 ([^·\n]+) \/ 21 MB/.exec(panelText())?.[1] === pausedBytes,
    '场景 A：暂停期间不取新片且进度不虚涨',
  );
  window.dispatchEvent(new window.Event('online'));
  await tick(120);
  assert(panelText().includes('已暂停上传'), '场景 A：网络恢复不自动恢复手动暂停');

  const [aRows] = await conn.query(
    'SELECT chunk_index FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
    [username],
  );
  const persisted = new Set(aRows.map((r) => Number(r.chunk_index)));
  clickButton('继续');
  await waitFor(() => panelText().includes('全部分片已上传，等待合并'), '场景 A 继续后完成');
  const resumed = chunkRequests.slice(pausedCount);
  assert(
    resumed.every((index) => !persisted.has(index)) && new Set(resumed).size === 5 - persisted.size,
    `场景 A：继续仅补传未完成分片（已落库 ${persisted.size} 片未重传，恢复请求 ${resumed.join(',')}）`,
  );
  const [[aChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
    [username],
  );
  assert(Number(aChunks.n) === 5, '场景 A：继续后数据库登记 5 片');

  // ---- 场景 B：取消（二次确认 + 后端清理） ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 B 上传面板重新挂载',
  );
  chunkDelayMs = 250;
  pauseOnFirstChunk = false;
  chunkRequests.length = 0;
  cancelRequests.length = 0;
  selectFile('ctrl-b-', 'T-6.7-B');
  await waitFor(() => {
    try {
      clickButton('取消');
      return true;
    } catch {
      return false;
    }
  }, '场景 B 取消按钮出现');
  await waitFor(
    () => document.body.textContent.includes('取消后已上传的分片将全部清除且不可恢复'),
    '场景 B 取消二次确认弹层',
  );
  assert(
    document.body.textContent.includes('取消后已上传的分片将全部清除且不可恢复'),
    '场景 B：取消前要求二次确认',
  );
  clickButton('确定取消');
  await waitFor(() => panelText().includes('暂无上传任务'), '场景 B 队列清空');
  await tick(400);
  assert(cancelRequests.length === 1, '场景 B：确认后调用一次 POST /api/uploads/:upload_id/cancel');
  const cancelledUploadId = decodeURIComponent(
    cancelRequests[0].split('/cancel')[0].split('/').pop(),
  );
  const [[taskCount]] = await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?', [
    cancelledUploadId,
  ]);
  const [[chunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [cancelledUploadId],
  );
  assert(Number(taskCount.n) === 0 && Number(chunkCount.n) === 0, '场景 B：后端任务与分片登记归零');
  assert(
    listFiles(join(tempRoot, cancelledUploadId)).length === 0,
    '场景 B：取消后磁盘临时分片目录无残留',
  );
  const [[resourceCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND original_name = ?',
    [username, 'T-6.7-B-controls.pdf'],
  );
  assert(Number(resourceCount.n) === 0, '场景 B：取消的文件未生成资源记录');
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
        [`__probe_ctrl_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_ctrl_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_ctrl_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_ctrl_%`,
        `__probe_ctrl_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_ctrl_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_ctrl_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.7 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.7 暂停 / 继续 / 取消交互探针全部通过。');
