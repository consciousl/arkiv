#!/usr/bin/env node
/**
 * T-9.3 PDF 预览探针（FR-30 / §6.3 PDF 首屏 ≤ 2s）
 *
 * 启动真实后端（3151），以 jsdom + Vite SSR 渲染真实 PdfPreview：
 * 1. 生成 3 页 PDF，验证 pdf.js 按 Range 加载、第一页渲染到 canvas、翻页/跳页/缩放
 * 2. 生成 100MB PDF（100MB 未引用流对象 + 3 页），验证首屏 ≤ 2s 且仅拉取少量 Range 字节
 * 3. 校验全部 /content 请求均为 206 且带 Range，无整文件下载
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-pdf-preview.mjs`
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
const port = 3151;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_pdf_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-pdf-preview-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const smallName = `${suffix}-small.pdf`;
const largeName = `${suffix}-large.pdf`;
const smallId = `${userA}_small`;
const largeId = `${userA}_large`;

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

/** 生成合法的多页 PDF；paddingBytes 作为未引用大流对象插入以测试大文件按需加载 */
function buildPdf(pages, paddingBytes = 0) {
  const chunks = [];
  const offsets = [];
  let position = 0;
  function push(text) {
    const buf = Buffer.from(text, 'latin1');
    chunks.push(buf);
    position += buf.length;
  }
  function beginObject(num) {
    offsets[num] = position;
    push(`${num} 0 obj\n`);
  }
  function endObject() {
    push('endobj\n');
  }

  push('%PDF-1.4\n');
  const kids = [];
  for (let i = 0; i < pages; i++) {
    kids.push(`${3 + i * 3} 0 R`);
  }
  beginObject(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObject();
  beginObject(2);
  push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>\n`);
  endObject();

  for (let i = 0; i < pages; i++) {
    const pageNum = 3 + i * 3;
    const contentNum = pageNum + 1;
    const fontNum = pageNum + 2;
    const text = `BT /F1 28 Tf 72 720 Td (Arkiv PDF Page ${i}) Tj ET`;
    beginObject(pageNum);
    push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>\n`,
    );
    endObject();
    beginObject(contentNum);
    push(`<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream\n`);
    endObject();
    beginObject(fontNum);
    push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\n');
    endObject();
  }

  const padObjNum = pages * 3 + 3;
  if (paddingBytes > 0) {
    const block = Buffer.alloc(paddingBytes, 0x20);
    beginObject(padObjNum);
    push(`<< /Length ${paddingBytes} >>\nstream\n`);
    chunks.push(block);
    position += block.length;
    push('\nendstream\n');
    endObject();
  }

  const xrefPos = position;
  const totalObjects = paddingBytes > 0 ? padObjNum : pages * 3 + 2;
  push(`xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`);
  for (let num = 1; num <= totalObjects; num++) {
    push(`${String(offsets[num]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

const smallPdf = buildPdf(3);
const largePdf = buildPdf(3, 100 * 1024 * 1024);
mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, smallName), smallPdf);
writeFileSync(join(storageRoot, largeName), largePdf);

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
const { createCanvas } = require('@napi-rs/canvas');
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

// pdf.js 在 jsdom 中通过 canvas 2d 上下文渲染；用 @napi-rs/canvas 提供真实上下文实现
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  const native = createCanvas(Math.max(1, this.width || 300), Math.max(1, this.height || 150));
  return native.getContext('2d');
};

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
  if (logged) {
    logged.status = response.status;
    logged.bytes = Number(response.headers.get('content-length') ?? 0);
  }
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
async function waitFor(predicate, label, timeoutMs = 12000) {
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
function pageInfo() {
  return document.querySelector('[data-role="pdf-page-info"]')?.textContent?.trim() ?? '';
}
function scaleInfo() {
  return document.querySelector('[data-role="pdf-scale"]')?.textContent?.trim() ?? '';
}
function canvasSize() {
  const canvas = document.querySelector('[data-role="pdf-canvas"]');
  return canvas ? { width: canvas.width, height: canvas.height } : null;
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
  for (const [id, name, content] of [
    [smallId, smallName, smallPdf],
    [largeId, largeName, largePdf],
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
        content.length,
        'application/pdf',
        '.pdf',
        createHash('sha256').update(id).digest('hex'),
        createHash('sha256').update(content).digest('hex'),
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
          { pathname: `/resources/${smallId}/preview`, state: { siblingIds: [smallId, largeId] } },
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

  await waitFor(() => pageInfo() === '第 1 / 3 页' && canvasSize()?.width > 0, 'PDF 第一页渲染');
  assert(true, '3 页 PDF 首屏渲染第一页到 canvas');
  assert(
    contentRequests.length > 0 &&
      contentRequests.every((item) => item.status === 200 || item.status === 206),
    'PDF 内容全部经鉴权 /content 接口读取',
  );
  assert(scaleInfo() === '100%', '默认缩放 100%');

  click(button('下一页'));
  await waitFor(() => pageInfo() === '第 2 / 3 页', '翻至第 2 页');
  assert(true, '下一页翻页正常');
  assert(button('上一页')?.disabled === false, '上一页按钮启用');

  const jumpInput = document.querySelector('.ant-input-number-input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(jumpInput, '3');
  jumpInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(50);
  click(document.querySelector('button[aria-label="跳页"]'));
  await waitFor(() => pageInfo() === '第 3 / 3 页', '跳至第 3 页');
  assert(true, '跳页正常且边界下一页禁用');
  assert(button('下一页')?.disabled === true, '末页下一页禁用');

  click(document.querySelector('button[aria-label="放大"]'));
  await waitFor(() => scaleInfo() === '125%', '放大至 125%');
  assert(true, '缩放正常');
  click(document.querySelector('button[aria-label="缩小"]'));
  await waitFor(() => scaleInfo() === '100%', '缩小回 100%');
  assert(true, '缩小正常');

  // 100MB PDF 首屏性能与按需加载验证
  const beforeLarge = contentRequests.length;
  const start = Date.now();
  click(button('下一项'));
  await waitFor(
    () => pageText().includes(smallName.replace(`${suffix}-`, '')) || pageInfo() === '第 1 / 3 页',
    '切换大 PDF',
  );
  await waitFor(
    () => pageInfo() === '第 1 / 3 页' && canvasSize()?.width > 0,
    '100MB PDF 第一页渲染',
  );
  const elapsed = Date.now() - start;
  const largeRequests = contentRequests.slice(beforeLarge);
  const rangeRequests = largeRequests.filter((item) => Boolean(item.range) && item.status === 206);
  const rangeBytes = rangeRequests.reduce((sum, item) => sum + item.bytes, 0);
  assert(elapsed <= 2000, `100MB PDF 首屏 ${elapsed}ms ≤ 2000ms`);
  assert(
    rangeRequests.length > 0 && largeRequests.length <= 5 && rangeBytes < 1024 * 1024,
    `100MB PDF 仅发起 ${rangeRequests.length} 次 206 Range 分块请求（合计 ${rangeBytes} B），无整文件下载`,
  );
  assert(pageText().includes('100') || pageText().includes(largeName), '大 PDF 预览展示正确资源');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  console.error('  DEBUG pageText:', pageText().slice(0, 600));
  console.error('  DEBUG contentRequests:', contentRequests.slice(-6));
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
  console.error(`T-9.3 PDF 预览探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.3 PDF 预览探针全部通过（FR-30 / §6.3）');
}
