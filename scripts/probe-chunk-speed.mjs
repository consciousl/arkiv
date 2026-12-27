#!/usr/bin/env node
/**
 * T-6.6 进度、速度与剩余时间探针（FR-86）
 *
 * 覆盖：
 * - upload-progress 纯逻辑：滑动窗口速度、剩余时间格式化、暂停清空样本、续传从已有字节继续
 * - 真实后端 + jsdom 渲染 UploadPanel：
 *   1. 按「已成功分片字节数 / 总字节数」显示百分比（5MB/21MB 的首片为 24% 而非 20%）
 *   2. 显示「已传 X / Y · 速度/s · 剩余 N 秒」
 *   3. 断网暂停时进度不虚涨、速度与剩余时间消失；恢复后从已有比例接着走
 *
 * 用法：`node scripts/probe-chunk-speed.mjs`
 */
import { spawn } from 'node:child_process';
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
const port = 3127;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_speed_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-speed-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-speed-temp-${probeId}`);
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
async function waitFor(predicate, label, timeoutMs = 15000) {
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
  const { appendProgressSample, speedFromSamples, estimateRemainingSeconds, formatRemainingTime } =
    await vite.ssrLoadModule('/src/utils/upload-progress.ts');

  // ---- 1. 纯逻辑 ----
  let samples = [];
  samples = appendProgressSample(samples, 0, 1000);
  samples = appendProgressSample(samples, 5 * MB, 2000);
  samples = appendProgressSample(samples, 10 * MB, 3000);
  assert(
    speedFromSamples(samples) === 5 * MB,
    `滑动窗口速度按字节增量/时间差计算（实测 ${speedFromSamples(samples)} B/s）`,
  );
  assert(
    estimateRemainingSeconds(FILE_SIZE, 10 * MB, 5 * MB) === 3,
    '剩余时间按剩余字节/速度向上取整',
  );
  assert(
    formatRemainingTime(5) === '剩余 5 秒' &&
      formatRemainingTime(72) === '剩余 1 分 12 秒' &&
      formatRemainingTime(3660) === '剩余 1 小时 1 分' &&
      formatRemainingTime(null) === '计算中',
    '剩余时间中文格式化覆盖秒/分/小时/未知',
  );
  assert(
    estimateRemainingSeconds(FILE_SIZE, FILE_SIZE, 5 * MB) === null &&
      estimateRemainingSeconds(FILE_SIZE, 0, 0) === null,
    '速度未知或已完成时不显示剩余时间',
  );
  // 暂停清空样本后速度归零；续传从已有 10MB 继续累计
  samples = [];
  assert(speedFromSamples(samples) === 0, '暂停清空样本后速度归零，进度不虚涨');
  samples = appendProgressSample(samples, 10 * MB, 5000);
  samples = appendProgressSample(samples, 15 * MB, 6000);
  assert(
    speedFromSamples(samples) === 5 * MB &&
      estimateRemainingSeconds(FILE_SIZE, 15 * MB, 5 * MB) === 2,
    '续传从已有字节继续累计速度与剩余时间',
  );
  const trimmed = appendProgressSample(
    [
      { uploadedBytes: 0, atMs: 0 },
      { uploadedBytes: MB, atMs: 1000 },
      { uploadedBytes: 2 * MB, atMs: 7000 },
    ],
    3 * MB,
    8000,
  );
  assert(trimmed.length === 3 && trimmed[0].atMs === 1000, '窗口裁剪保留差分起点样本');

  // ---- 2. 真实后端 + jsdom 渲染 UploadPanel ----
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
  let pauseAfterFirstChunk = false;
  let offlineTriggered = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (url.includes('/chunks?') && chunkDelayMs > 0) {
      await new Promise((r) => setTimeout(r, chunkDelayMs));
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    const response = await realFetch(`${base}${url}`, { ...init, headers });
    if (pauseAfterFirstChunk && !offlineTriggered && url.includes('/chunks?') && response.ok) {
      offlineTriggered = true;
      // 等待本片成功回调与 React 渲染完成，再触发断网暂停
      setTimeout(() => {
        online = false;
        window.dispatchEvent(new window.Event('offline'));
      }, 50);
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
  const fileInput = () => document.querySelector('[data-testid="upload-input"]');
  const panelText = () => document.getElementById('root').textContent ?? '';
  const seenTexts = new Set();
  const seenPercents = [];
  sampler = setInterval(() => {
    const text = panelText();
    seenTexts.add(text);
    for (const match of text.matchAll(/(\d+)%/g)) {
      const value = Number(match[1]);
      if (seenPercents[seenPercents.length - 1] !== value) seenPercents.push(value);
    }
  }, 25);
  const hasSpeed = (text) => /\d+(?:\.\d+)? (?:KB|MB|GB)\/s/.test(text);
  const hasEta = (text) => /剩余 \d+ (?:秒|分|小时)/.test(text);
  const anySeen = (fn) => Array.from(seenTexts).some(fn);
  function selectFile(tag, prefix) {
    const name = `${prefix}-progress.pdf`;
    const file = new window.File([makeContent(tag)], name, {
      type: 'application/pdf',
      lastModified: LAST_MODIFIED,
    });
    Object.defineProperty(fileInput(), 'files', { configurable: true, value: [file] });
    fileInput().dispatchEvent(new window.Event('change', { bubbles: true }));
    return name;
  }

  // ---- 场景 1：按字节进度 + 速度 + 剩余时间 ----
  chunkDelayMs = 650;
  seenTexts.clear();
  seenPercents.length = 0;
  selectFile('prog-a-', 'T-6.6-A');
  await waitFor(() => panelText().includes('全部分片已上传，等待合并'), '场景 1 全部分片完成');
  const detailSamples = Array.from(seenTexts)
    .join('\n')
    .split('\n')
    .filter((line) => line.includes(' / 21 MB'));
  assert(
    seenPercents.includes(24) || seenPercents.includes(48) || seenPercents.includes(71),
    `进度按已成功分片字节数计算（观察到的百分比序列：${seenPercents.join(',')}）`,
  );
  assert(
    detailSamples.some((line) => line.includes('已传 ') && line.includes(' / 21 MB')),
    '显示「已传 X / 总量」',
  );
  assert(
    anySeen(hasSpeed) && anySeen(hasEta),
    `显示上传速度与剩余时间（示例：${
      Array.from(seenTexts)
        .find((t) => hasSpeed(t) && hasEta(t))
        ?.match(/已传 [^）)]+/)?.[0] ?? '未捕获'
    }）`,
  );

  // ---- 场景 2：断网暂停不虚涨，恢复后从已有比例继续（独立挂载，隔离队列） ----
  root.unmount();
  mountPanel();
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-input"]')),
    '场景 2 上传面板重新挂载',
  );
  chunkDelayMs = 250;
  pauseAfterFirstChunk = true;
  offlineTriggered = false;
  seenTexts.clear();
  seenPercents.length = 0;
  selectFile('prog-b-', 'T-6.6-B');
  await waitFor(() => panelText().includes('网络已断开，已暂停'), '场景 2 首片成功后断网暂停');
  await tick(80);
  const pausedText = panelText();
  const pausedPercent = /(\d+)%/.exec(pausedText)?.[1] ?? '';
  const pausedTransferred = /已传 ([^·\n]+) \/ 21 MB/.exec(pausedText)?.[1] ?? '';
  assert(Boolean(pausedPercent) && Boolean(pausedTransferred), '暂停时显示已传字节与百分比');
  await tick(1300); // 跨过一次速度采样周期
  const afterPauseText = panelText();
  const stillPercent = /(\d+)%/.exec(afterPauseText)?.[1] ?? '';
  const stillTransferred = /已传 ([^·\n]+) \/ 21 MB/.exec(afterPauseText)?.[1] ?? '';
  assert(
    stillPercent === pausedPercent && stillTransferred === pausedTransferred,
    `暂停期间进度不虚涨（${pausedTransferred} / ${pausedPercent}% → ${stillTransferred} / ${stillPercent}%）`,
  );
  assert(!hasSpeed(afterPauseText) && !hasEta(afterPauseText), '暂停期间不显示速度与剩余时间');
  online = true;
  window.dispatchEvent(new window.Event('online'));
  const resumedPercents = [];
  const resumeDeadline = Date.now() + 10000;
  while (Date.now() < resumeDeadline && !panelText().includes('全部分片已上传，等待合并')) {
    const p = Number(/(\d+)%/.exec(panelText())?.[1] ?? -1);
    if (p >= 0 && resumedPercents[resumedPercents.length - 1] !== p) resumedPercents.push(p);
    await tick(25);
  }
  assert(
    panelText().includes('全部分片已上传，等待合并') &&
      resumedPercents.every((p) => p >= Number(pausedPercent)),
    `续传从已有比例接着走（暂停 ${pausedPercent}% → 恢复序列 ${resumedPercents.join(',')}）`,
  );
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
        [`__probe_speed_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_speed_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_speed_%`,
        `__probe_speed_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_speed_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_speed_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.6 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.6 进度、速度与剩余时间探针全部通过。');
