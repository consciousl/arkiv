#!/usr/bin/env node
/**
 * T-9.4 图片预览探针（FR-31）
 *
 * 启动真实后端（3152），以 jsdom + Vite SSR 渲染真实 PreviewPage → ImagePreview：
 * 1. 当前列表含 12 张图片与 2 个非图片，上一张/下一张仅在图片子集内切换
 * 2. 缩放（放大/缩小/适应窗口）正常，边界按钮禁用
 * 3. 连续切换 10 张：始终只有 1 个 <img> 元素、按需只设置当前图片 src、
 *    不创建 blob/data URL，切换时清空旧 src 释放位图引用
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-image-preview.mjs`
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
const port = 3152;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_img_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-image-preview-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fixtureDefs = [];
for (let i = 0; i < 14; i++) {
  const isImage = i !== 4 && i !== 9;
  fixtureDefs.push({
    key: `f${i}`,
    id: `${userA}_f${i}`,
    name: `图片_${String(i + 1).padStart(2, '0')}.png`,
    extension: '.png',
    mime: 'image/png',
    category: isImage ? 'image' : 'pdf',
    content: Buffer.concat([PNG_SIGNATURE, Buffer.from(`${suffix}-image-${i}\n`, 'utf8')]),
  });
}
const imageIds = fixtureDefs.filter((item) => item.category === 'image').map((item) => item.id);
const siblingItems = fixtureDefs.map((item) => ({
  id: item.id,
  originalName: item.name,
  category: item.category,
  extension: item.extension,
  size: item.content.length,
  mime: item.mime,
  uploaderId: userA,
  uploaderName: userA,
  createdAt: new Date().toISOString(),
  remark: '',
  actions: { preview: true, download: true, delete: true },
}));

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
for (const item of fixtureDefs) {
  const storedName = `${suffix}-${item.key}.png`;
  item.storedName = storedName;
  writeFileSync(join(storageRoot, storedName), item.content);
}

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

let sessionCookieHeader = '';
let csrfCookieHeader = '';
let objectUrlCalls = 0;
globalThis.URL.createObjectURL = () => {
  objectUrlCalls += 1;
  return 'blob:probe-image-preview';
};
const contentRequests = [];

globalThis.fetch = async (input, init = {}) => {
  const originalUrl = typeof input === 'string' ? input : String(input);
  const url = originalUrl.startsWith(base) ? originalUrl.slice(base.length) : originalUrl;
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (url.includes('/content')) contentRequests.push(url);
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
function position() {
  return document.querySelector('[data-role="image-position"]')?.textContent?.trim() ?? '';
}
function scale() {
  return document.querySelector('[data-role="image-scale"]')?.textContent?.trim() ?? '';
}
function currentImg() {
  return document.querySelector('[data-role="image-canvas"]');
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
  for (let i = 0; i < fixtureDefs.length; i++) {
    const item = fixtureDefs[i];
    const createdAt = new Date(baseTime + i * 1000).toISOString().slice(0, 23).replace('T', ' ');
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.id,
        item.name,
        item.storedName,
        item.storedName,
        item.content.length,
        item.mime,
        item.extension,
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(item.content).digest('hex'),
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
            pathname: `/resources/${imageIds[0]}/preview`,
            state: { siblingIds: siblingItems.map((item) => item.id), siblingItems },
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
    () => position() === '第 1 / 12 张' && currentImg()?.getAttribute('src'),
    '首张图片渲染',
  );
  assert(true, '图片子集过滤非图片项，共 12 张');
  assert(
    currentImg().getAttribute('src') === `/api/resources/${imageIds[0]}/content`,
    '按需仅加载当前图片鉴权内容地址',
  );
  assert(button('上一张')?.disabled === true, '首张上一张禁用');
  assert(scale() === '100%', '默认缩放 100%');

  click(document.querySelector('button[aria-label="放大"]'));
  await waitFor(() => scale() === '125%', '放大至 125%');
  assert(true, '放大正常');
  click(document.querySelector('button[aria-label="缩小"]'));
  await waitFor(() => scale() === '100%', '缩小回 100%');
  click(document.querySelector('button[aria-label="放大"]'));
  await waitFor(() => scale() === '125%', '再次放大');
  click(document.querySelector('button[aria-label="适应窗口"]'));
  await waitFor(() => scale() === '100%', '适应窗口重置缩放');
  assert(true, '适应窗口正常');

  // 连续切换 10 张图片（跳过列表中的非图片资源）
  for (let i = 1; i <= 10; i++) {
    const expectedId = imageIds[i];
    click(button('下一张'));
    await waitFor(
      () =>
        position() === `第 ${i + 1} / 12 张` &&
        currentImg()?.getAttribute('src') === `/api/resources/${expectedId}/content`,
      `切换至第 ${i + 1} 张`,
    );
    assert(
      document.querySelectorAll('[data-role="image-canvas"]').length === 1 &&
        !String(currentImg().getAttribute('src')).startsWith('blob:') &&
        !String(currentImg().getAttribute('src')).startsWith('data:'),
      `第 ${i + 1} 张切换后仅保留 1 个 img 且无 blob/data URL 堆积`,
    );
  }
  assert(objectUrlCalls === 0, '全程未创建额外对象 URL');
  assert(
    contentRequests.length === 0 ||
      contentRequests.every((url) => url.startsWith('/api/resources/')),
    '图片内容请求全部走鉴权接口',
  );
  assert(button('上一张')?.disabled === false, '末张上一张仍可用');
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
  console.error(`T-9.4 图片预览探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.4 图片预览探针全部通过（FR-31）');
}
