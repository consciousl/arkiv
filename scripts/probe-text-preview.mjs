#!/usr/bin/env node
/**
 * T-9.6 文本预览探针（FR-35 / §6.2 防 XSS）
 *
 * 启动真实后端（3154），以 jsdom + Vite SSR 渲染真实 TextPreview：
 * 1. UTF-8 BOM 与 GB18030 中文编码兜底
 * 2. Markdown 渲染消毒：<script> / onerror / javascript: 均不进入 DOM
 * 3. CSV 引号字段与表格化展示
 * 4. 100MB 文本仅按 Range 读取前 256KB，展示截断提示且首屏 ≤ 2s
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-text-preview.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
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
const port = 3154;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_txt_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-text-preview-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const utf8Content = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from('你好，Arkiv 文本预览\n第二行内容', 'utf8'),
]);
const gbkContent = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
const mdContent = Buffer.from(
  '# 安全标题\n\n**加粗文本**\n\n<script>window.__xss = true;</script>\n\n<img src=x onerror="window.__xss=true">\n\n[恶意链接](javascript:alert(1))\n',
  'utf8',
);
const csvContent = Buffer.from('名称,备注,数量\n"文件,一",说明,3\n二,"含""引号""文本",5\n', 'utf8');
const hugeName = `${suffix}-huge.txt`;
const hugeMarker = `超大文本首行 ${suffix}\n`;
const hugeSize = 100 * 1024 * 1024;

const fixtures = [
  { key: 'utf8', name: '带 BOM.txt', ext: '.txt', mime: 'text/plain', content: utf8Content },
  { key: 'gbk', name: 'GBK.txt', ext: '.txt', mime: 'text/plain', content: gbkContent },
  { key: 'md', name: '消毒.md', ext: '.md', mime: 'text/markdown', content: mdContent },
  { key: 'csv', name: '表格.csv', ext: '.csv', mime: 'text/csv', content: csvContent },
  { key: 'huge', name: hugeName, ext: '.txt', mime: 'text/plain', content: null, size: hugeSize },
].map((item) => ({
  ...item,
  id: `${userA}_${item.key}`,
  storedName: `${suffix}-${item.key}${item.ext}`,
  size: item.size ?? item.content.length,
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
for (const item of fixtures) {
  const path = join(storageRoot, item.storedName);
  if (item.content) writeFileSync(path, item.content);
  else {
    writeFileSync(path, hugeMarker, 'utf8');
    truncateSync(path, hugeSize);
  }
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
const contentRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const originalUrl = typeof input === 'string' ? input : String(input);
  const url = originalUrl.startsWith(base) ? originalUrl.slice(base.length) : originalUrl;
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  let logged = null;
  if (url.includes('/content')) {
    logged = { url, range: headers.get('Range'), status: 0 };
    contentRequests.push(logged);
  }
  const response = await realFetch(`${base}${url}`, { ...init, headers });
  if (logged) logged.status = response.status;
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
  for (let i = 0; i < fixtures.length; i++) {
    const item = fixtures[i];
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
        item.size,
        item.mime,
        item.ext,
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(item.name).digest('hex'),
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
            pathname: `/resources/${fixtures[0].id}/preview`,
            state: { siblingIds: fixtures.map((item) => item.id) },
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
    () => document.querySelector('[data-role="plain-text"]')?.textContent?.includes('你好，Arkiv'),
    'UTF-8 BOM 文本渲染',
  );
  assert(!pageText().includes('\ufeff'), 'UTF-8 BOM 已剥离且中文正确显示');

  click(button('下一项'));
  await waitFor(
    () => document.querySelector('[data-role="plain-text"]')?.textContent?.includes('中文测试'),
    'GB18030 文本渲染',
  );
  assert(true, 'GB18030/GBK 中文编码兜底正确');

  click(button('下一项'));
  await waitFor(
    () => Boolean(document.querySelector('[data-role="markdown-html"]')),
    'Markdown 渲染',
  );
  const html = document.querySelector('[data-role="markdown-html"]').innerHTML;
  assert(
    html.includes('<h1>安全标题</h1>') && html.includes('<strong>加粗文本</strong>'),
    'Markdown 正常内容渲染正确',
  );
  assert(
    !html.includes('<script') &&
      !html.includes('onerror=') &&
      !html.includes('javascript:') &&
      window.__xss === undefined,
    'Markdown 中 <script>/onerror/javascript: 均被消毒，无脚本执行',
  );

  click(button('下一项'));
  await waitFor(() => document.querySelectorAll('.ant-table-tbody td').length >= 4, 'CSV 表格渲染');
  const cells = [...document.querySelectorAll('.ant-table-tbody td')].map((td) =>
    (td.textContent ?? '').trim(),
  );
  assert(
    cells.includes('文件,一') &&
      cells.includes('含"引号"文本') &&
      cells.includes('3') &&
      cells.includes('5'),
    'CSV 引号字段与转义双引号解析正确',
  );

  const beforeHuge = contentRequests.length;
  const start = Date.now();
  click(button('下一项'));
  await waitFor(() => pageText().includes('仅预览前 256 KB'), '100MB 大文本截断提示');
  const elapsed = Date.now() - start;
  const hugeRequests = contentRequests.slice(beforeHuge);
  assert(elapsed <= 2000, `100MB 文本首屏 ${elapsed}ms ≤ 2000ms`);
  assert(
    hugeRequests.length === 1 &&
      hugeRequests[0].range === 'bytes=0-262143' &&
      hugeRequests[0].status === 206,
    '大文本仅发起 1 次 256KB Range 请求（206），无整文件下载',
  );
  assert(
    document.querySelector('[data-role="plain-text"]')?.textContent?.startsWith(hugeMarker.trim()),
    '大文本首部内容正确展示',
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
  console.error(`T-9.6 文本预览探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.6 文本预览探针全部通过（FR-35 / §6.2）');
}
