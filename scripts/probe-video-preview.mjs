#!/usr/bin/env node
/**
 * T-9.5 视频预览探针（FR-32 / FR-33 / §6.3）
 *
 * 启动真实后端（3153），以 jsdom + Vite SSR 渲染真实 VideoPreview：
 * 1. <video> 指向鉴权 /content、controls、preload=metadata，音量与全屏可用
 * 2. 拖动到 90% 时仅发起 HTTP Range 请求（206 + Content-Range + 精确字节），不整文件下载
 * 3. .mov 不纳入白名单（FR-33），落至无预览组件并提示下载源文件
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-video-preview.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';
import { installPdfjsNodePolyfills } from './probe-dom-polyfills.mjs';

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
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3153;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_vid_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-video-preview-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const mp4Name = `${suffix}-clip.mp4`;
const movName = `${suffix}-clip.mov`;
const mp4Id = `${userA}_mp4`;
const movId = `${userA}_mov`;
const mp4Content = Buffer.alloc(2 * 1024 * 1024);
Buffer.from('ftypisom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1').copy(mp4Content, 4);
for (let i = 1024; i < mp4Content.length; i++) mp4Content[i] = (i * 31) & 0xff;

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

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, mp4Name), mp4Content);
writeFileSync(join(storageRoot, movName), mp4Content.subarray(0, 4096));

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: `${base}/resources`,
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.location = window.location;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
globalThis.HTMLElement = window.HTMLElement;
globalThis.SVGElement = window.SVGElement;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.MouseEvent = window.MouseEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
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
globalThis.IS_REACT_ACT_ENVIRONMENT = false;
installPdfjsNodePolyfills(window);

let fullscreenCalls = 0;
window.HTMLVideoElement.prototype.requestFullscreen = function requestFullscreen() {
  fullscreenCalls += 1;
  return Promise.resolve();
};

let sessionCookieHeader = '';
let csrfCookieHeader = '';
globalThis.fetch = async (input, init = {}) => {
  const originalUrl = typeof input === 'string' ? input : String(input);
  const url = originalUrl.startsWith(base) ? originalUrl.slice(base.length) : originalUrl;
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

const { createServer } = await import('vite');
const vite = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}
function click(element) {
  if (!element) throw new Error('待点击元素不存在');
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}
function button(label) {
  return [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').trim() === label,
  );
}
function pageText() {
  return document.getElementById('root').textContent ?? '';
}

let root;
let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, hash],
  );
  const baseTime = Date.now() - 1000_000;
  for (const [id, name, ext, mime, size] of [
    [mp4Id, mp4Name, '.mp4', 'video/mp4', mp4Content.length],
    [movId, movName, '.mov', 'video/quicktime', 4096],
  ]) {
    const createdAt = new Date(baseTime).toISOString().slice(0, 23).replace('T', ' ');
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        name,
        name,
        size,
        mime,
        ext,
        createHash('sha256').update(id).digest('hex'),
        createHash('sha256').update(name).digest('hex'),
        '',
        userA,
        createdAt,
      ],
    );
  }

  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const health = await realFetch(`${base}/health`);
      if (health.ok) break;
    } catch {
      // 启动中
    }
    await tick(100);
  }
  const csrfInit = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfInit.json()).data?.csrfToken ?? '';
  csrfCookieHeader = csrfInit.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookieHeader,
    },
    body: JSON.stringify({ username: userA, password }),
  });
  assert(loginRes.ok, '探针账号登录成功');
  sessionCookieHeader = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, Route, Routes } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: PreviewPage } = await vite.ssrLoadModule('/src/pages/PreviewPage.tsx');

  root = createRoot(document.getElementById('root'));
  root.render(
    React.createElement(
      MemoryRouter,
      {
        initialEntries: [
          {
            pathname: `/resources/${mp4Id}/preview`,
            state: { siblingIds: [mp4Id, movId] },
          },
        ],
      },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(
          UploadConfigProvider,
          null,
          React.createElement(
            Routes,
            null,
            React.createElement(Route, {
              path: '/resources/:id/preview',
              element: React.createElement(PreviewPage),
            }),
          ),
        ),
      ),
    ),
  );

  await waitFor(
    () => Boolean(document.querySelector('[data-role="video-player"]')),
    '视频播放器渲染',
  );
  const video = document.querySelector('[data-role="video-player"]');
  assert(
    video.getAttribute('src') === `/api/resources/${mp4Id}/content` &&
      video.hasAttribute('controls') &&
      video.getAttribute('preload') === 'metadata',
    '<video> 指向鉴权内容接口、启用控制条与 metadata 预加载',
  );
  assert(
    pageText().includes('仅 .mp4 / .webm 承诺可播') && pageText().includes('HTTP Range'),
    '展示格式承诺与 Range 分片说明',
  );

  click(document.querySelector('button[aria-label="全屏"]'));
  await waitFor(() => fullscreenCalls === 1, '全屏调用');
  assert(true, '全屏按钮调用 requestFullscreen');

  assert(Boolean(document.querySelector('.ant-slider-handle')), '音量滑块可见');
  click(document.querySelector('button[aria-label="静音"]'));
  await waitFor(() => video.volume === 0, '静音作用到 video.volume');
  assert(true, '静音按钮生效');
  click(document.querySelector('button[aria-label="静音"]'));
  await waitFor(() => video.volume === 1, '取消静音恢复 video.volume');
  assert(true, '取消静音恢复音量');

  // 模拟拖动到 90%：浏览器发起 Range 请求，仅取尾部约 10% 字节
  const start = Math.floor(mp4Content.length * 0.9);
  const seekRes = await realFetch(`${base}/api/resources/${mp4Id}/content`, {
    headers: { Cookie: sessionCookieHeader, Range: `bytes=${start}-` },
  });
  const seekBytes = Buffer.from(await seekRes.arrayBuffer());
  assert(
    seekRes.status === 206 &&
      seekRes.headers.get('accept-ranges') === 'bytes' &&
      seekRes.headers.get('content-range') ===
        `bytes ${start}-${mp4Content.length - 1}/${mp4Content.length}`,
    '拖动到 90% 的 Range 请求返回 206 与精确 Content-Range',
  );
  assert(
    seekBytes.length === mp4Content.length - start && seekBytes.equals(mp4Content.subarray(start)),
    'Range 尾部字节与源文件一致且仅读取约 10% 数据',
  );

  click(button('下一项'));
  await waitFor(
    () =>
      document.querySelector('[data-preview-type]')?.getAttribute('data-preview-type') ===
      'unsupported',
    '.mov 兜底无预览',
  );
  assert(
    pageText().includes('暂无预览，可下载源文件'),
    'FR-33：.mov 不纳入视频预览白名单，提示下载源文件',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (root) root.unmount();
  await vite.close().catch(() => {});
  dom.window.close();
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        userA,
        userA,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [userA]);
      await connection.execute('DELETE FROM users WHERE id = ?', [userA]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-9.5 视频预览探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.5 视频预览探针全部通过（FR-32 / FR-33）');
}
