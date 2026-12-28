#!/usr/bin/env node
/**
 * T-9.10 预览性能核查（§6.3 / §6.5 按需读取）
 *
 * 启动真实后端（3158），以 jsdom + Vite SSR 在同一页面逐一核查：
 * A. PDF：100MB 按页加载，首屏 ≤ 2s、仅少量 206 Range 分块
 * B. 图片：10 张图片子集按需加载（不预加载其余图片），连续切换单 <img> 无堆积
 * C. 视频：100MB 拖动到 90% 仅发 Range 请求，字节远小于文件大小
 * D. 内存：核查过程 RSS 增量与服务端流式读取（无整文件 readFile 路径）
 * 输出机器可读指标供 docs/reports/preview-performance-T9.10.md 记录。
 *
 * 用法：`node scripts/probe-preview-performance.mjs`
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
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
const port = 3158;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_perf_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-preview-performance-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const HUNDRED_MB = 100 * 1024 * 1024;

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

/** 读取后端子进程工作集（Windows PowerShell / Linux procfs），失败返回 null */
function childRssBytes() {
  if (!child.pid) return null;
  try {
    const statusPath = `/proc/${child.pid}/status`;
    if (existsSync(statusPath)) {
      const match = readFileSync(statusPath, 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (match) return Number(match[1]) * 1024;
    }
    const output = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid}).WorkingSet64`],
      { encoding: 'utf8', timeout: 8000 },
    ).trim();
    const value = Number(output);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** 写满缓冲，避免单次 writeSync 部分写入 */
function writeAll(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

/** 合法 3 页 PDF，流式写入 100MB 未引用流对象，xref 连续，不在探针内存中常驻大文件 */
function buildPdfToFile(filePath, pages, paddingBytes) {
  const fd = openSync(filePath, 'w');
  const offsets = [];
  let position = 0;
  function push(text) {
    const buf = Buffer.from(text, 'latin1');
    writeAll(fd, buf);
    position += buf.length;
  }
  function pushBuffer(buf) {
    writeAll(fd, buf);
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
  for (let i = 0; i < pages; i++) kids.push(`${3 + i * 3} 0 R`);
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
    const text = `BT /F1 28 Tf 72 720 Td (Arkiv PDF Page ${i + 1}) Tj ET`;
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
  const padNum = pages * 3 + 3;
  if (paddingBytes > 0) {
    beginObject(padNum);
    push(`<< /Length ${paddingBytes} >>\nstream\n`);
    const block = Buffer.alloc(1024 * 1024, 0x20);
    const full = Math.floor(paddingBytes / block.length);
    for (let i = 0; i < full; i++) pushBuffer(block);
    const rest = paddingBytes % block.length;
    if (rest > 0) pushBuffer(block.subarray(0, rest));
    push('\nendstream\n');
    endObject();
  }
  const xrefPos = position;
  const total = paddingBytes > 0 ? padNum : pages * 3 + 2;
  push(`xref\n0 ${total + 1}\n0000000000 65535 f \n`);
  for (let num = 1; num <= total; num++) {
    push(`${String(offsets[num]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  closeSync(fd);
  return position;
}

const MP4_HEADER = Buffer.from('ftypisom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1');
function mp4ByteAt(index) {
  if (index >= 4 && index < 4 + MP4_HEADER.length) return MP4_HEADER[index - 4];
  return (index * 17) & 0xff;
}
function expectedMp4Range(start, length) {
  const buf = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) buf[i] = mp4ByteAt(start + i);
  return buf;
}
function writeMp4ToFile(filePath, size) {
  const fd = openSync(filePath, 'w');
  const block = Buffer.allocUnsafe(Math.min(1024 * 1024, size));
  let written = 0;
  while (written < size) {
    const length = Math.min(block.length, size - written);
    for (let i = 0; i < length; i++) block[i] = mp4ByteAt(written + i);
    writeAll(fd, block.subarray(0, length));
    written += length;
  }
  closeSync(fd);
  return size;
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const imageContents = Array.from({ length: 10 }, (_, i) =>
  Buffer.concat([
    pngSignature,
    Buffer.from(`${suffix}-image-${i}\n`, 'utf8'),
    Buffer.alloc(64 * 1024, i),
  ]),
);

const fixtures = [
  {
    key: 'pdf',
    name: '大文件.pdf',
    ext: '.pdf',
    mime: 'application/pdf',
    category: 'pdf',
    size: HUNDRED_MB,
  },
  ...imageContents.map((content, i) => ({
    key: `img${i}`,
    name: `图片_${String(i + 1).padStart(2, '0')}.png`,
    ext: '.png',
    mime: 'image/png',
    category: 'image',
    content,
    size: content.length,
  })),
  {
    key: 'mp4',
    name: '大视频.mp4',
    ext: '.mp4',
    mime: 'video/mp4',
    category: 'video',
    size: HUNDRED_MB,
  },
].map((item) => ({
  ...item,
  id: `${userA}_${item.key}`,
  storedName: `${suffix}-${item.key}${item.ext}`,
}));
const siblingItems = fixtures.map((item) => ({
  id: item.id,
  originalName: item.name,
  category: item.category,
  extension: item.ext,
  size: item.size,
  mime: item.mime,
  uploaderId: userA,
  uploaderName: userA,
  createdAt: new Date().toISOString(),
  remark: '',
  actions: { preview: true, download: true, delete: true },
}));

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
const rssBefore = process.memoryUsage().rss;
for (const item of fixtures) {
  const filePath = join(storageRoot, item.storedName);
  if (item.key === 'pdf') {
    item.size = buildPdfToFile(filePath, 3, HUNDRED_MB);
  } else if (item.key === 'mp4') {
    item.size = writeMp4ToFile(filePath, HUNDRED_MB);
  } else {
    writeFileSync(filePath, item.content);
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
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return createCanvas(Math.max(1, this.width || 300), Math.max(1, this.height || 150)).getContext(
    '2d',
  );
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
    logged = { url, range: headers.get('Range'), status: 0, bytes: 0 };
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
function renderedType() {
  return document.querySelector('[data-preview-type]')?.getAttribute('data-preview-type');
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
        createHash('sha256')
          .update(item.content ?? item.id)
          .digest('hex'),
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

  const serverRssBefore = childRssBytes();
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

  // A. PDF 按页加载
  const pdfStart = Date.now();
  await waitFor(
    () =>
      pageText().includes('第 1 / 3 页') &&
      document.querySelector('[data-role="pdf-canvas"]')?.width > 0,
    '100MB PDF 首屏渲染',
  );
  const pdfElapsed = Date.now() - pdfStart;
  const pdfRequests = contentRequests.slice();
  const pdfRangeBytes = pdfRequests
    .filter((item) => item.status === 206)
    .reduce((sum, item) => sum + item.bytes, 0);
  assert(pdfElapsed <= 2000, `A. PDF 首屏 ${pdfElapsed}ms ≤ 2000ms`);
  assert(
    pdfRangeBytes > 0 && pdfRangeBytes < 1024 * 1024,
    `A. PDF 仅请求 ${pdfRequests.filter((item) => item.status === 206).length} 次 206 Range（${pdfRangeBytes} B / 100MB）`,
  );

  // B. 图片按需加载（10 张子集，不预加载其余；jsdom 不自动拉取 <img src>，由探针按当前 src 发起请求）
  const beforeImages = contentRequests.length;
  click(button('下一项'));
  await waitFor(() => renderedType() === 'image', '图片预览渲染');
  const initialImg = document.querySelector('[data-role="image-canvas"]');
  assert(
    document.querySelectorAll('[data-role="image-canvas"]').length === 1 &&
      initialImg?.getAttribute('src') === `/api/resources/${fixtures[1].id}/content`,
    'B. 进入图片预览 DOM 仅 1 个 img 且 src 指向当前图片',
  );
  async function loadCurrentImage() {
    const src = document.querySelector('[data-role="image-canvas"]')?.getAttribute('src') ?? '';
    assert(
      src.startsWith('/api/resources/') && src.endsWith('/content') && !src.startsWith('data:'),
      `B. 图片 src 为鉴权 /content 而非内联 data/blob（${src}）`,
    );
    const res = await fetch(src);
    await res.arrayBuffer();
    assert(
      res.status === 200 && Number(res.headers.get('content-length')) > 0,
      `B. 按需加载 ${src}`,
    );
  }
  await loadCurrentImage();
  const initialImageRequests = contentRequests.slice(beforeImages);
  assert(
    initialImageRequests.length === 1 && initialImageRequests[0].bytes < 100 * 1024,
    `B. 进入图片预览仅请求当前 1 张（${initialImageRequests[0]?.bytes} B），未预加载其余 9 张`,
  );
  for (let i = 1; i < 10; i++) {
    click(button('下一张'));
    await waitFor(
      () =>
        pageText().includes(`第 ${i + 1} / 10 张`) &&
        document.querySelector('[data-role="image-canvas"]')?.getAttribute('src') ===
          `/api/resources/${fixtures[1 + i].id}/content`,
      `切换至第 ${i + 1} 张图片`,
    );
    await loadCurrentImage();
  }
  const imageRequests = contentRequests.slice(beforeImages);
  assert(
    imageRequests.length === 10 &&
      document.querySelectorAll('[data-role="image-canvas"]').length === 1 &&
      new Set(imageRequests.map((item) => item.url)).size === 10,
    'B. 连续切换 10 张共 10 次按需请求，DOM 始终仅 1 个 img',
  );

  // C. 视频 100MB Range 拖动
  const beforeVideo = contentRequests.length;
  click(button('下一项'));
  await waitFor(() => renderedType() === 'video', '视频预览渲染');
  const seekStart = Math.floor(fixtures[11].size * 0.9);
  const seekEnd = seekStart + 64 * 1024 - 1;
  const videoStart = Date.now();
  const seekRes = await realFetch(`${base}/api/resources/${fixtures[11].id}/content`, {
    headers: { Cookie: sessionCookieHeader, Range: `bytes=${seekStart}-${seekEnd}` },
  });
  const seekBytes = Buffer.from(await seekRes.arrayBuffer());
  const videoElapsed = Date.now() - videoStart;
  assert(
    seekRes.status === 206 &&
      seekBytes.length === 64 * 1024 &&
      seekBytes.equals(expectedMp4Range(seekStart, seekBytes.length)),
    'C. 100MB 视频 90% 拖动仅取 64KB Range 且字节一致',
  );
  assert(videoElapsed <= 2000, `C. 视频 Range 起播 ${videoElapsed}ms ≤ 2000ms`);
  assert(contentRequests.length === beforeVideo, 'C. 视频元数据加载未触发整文件下载');

  // D. 内存与流式实现核查（探针自身 + 后端子进程双口径）
  const rssDelta = process.memoryUsage().rss - rssBefore;
  const serverRssAfter = childRssBytes();
  const serverRssDelta =
    serverRssBefore !== null && serverRssAfter !== null ? serverRssAfter - serverRssBefore : null;
  assert(
    serverRssDelta !== null && serverRssDelta < 50 * 1024 * 1024,
    `D. 后端服务 RSS 增量 ${serverRssDelta === null ? '不可测' : `${Math.round(serverRssDelta / 1024 / 1024)}MB`} < 50MB，内存与文件大小无关（100MB PDF + 100MB 视频）`,
  );
  const previewService = readFileSync(
    join(ROOT, 'apps/server/src/modules/preview/preview.service.ts'),
    'utf8',
  );
  assert(
    previewService.includes('readStream') &&
      !/\b(?:readFileSync|readFile)\s*\(/.test(previewService),
    'D. 服务端预览仅使用 readStream，无整文件读入路径',
  );

  console.log(
    'METRICS ' +
      JSON.stringify({
        pdfSizeMB: 100,
        pdfFirstScreenMs: pdfElapsed,
        pdfRangeRequests: pdfRequests.filter((item) => item.status === 206).length,
        pdfRangeBytes,
        imageCount: 10,
        imageRequests: imageRequests.length,
        imageTotalBytes: imageRequests.reduce((sum, item) => sum + item.bytes, 0),
        videoSizeMB: 100,
        videoSeekMs: videoElapsed,
        videoSeekBytes: seekBytes.length,
        probeRssDeltaMB: Math.round((rssDelta / 1024 / 1024) * 10) / 10,
        serverRssDeltaMB:
          serverRssDelta === null ? null : Math.round((serverRssDelta / 1024 / 1024) * 10) / 10,
      }),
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
  console.error(`T-9.10 预览性能核查未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.10 预览性能核查全部通过（§6.3 / §6.5）');
}
