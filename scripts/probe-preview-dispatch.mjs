#!/usr/bin/env node
/**
 * T-9.2 预览框架与格式分发 UI 探针（FR-36 / §4.4）
 *
 * 启动真实后端（3150），以 jsdom + Vite SSR 渲染真实 PreviewPage：
 * 1. 五种 previewType（pdf/image/video/text/unsupported）分别落到对应组件，不白屏
 * 2. 上一项/下一项按当前列表 siblingIds 导航，边界按钮禁用
 * 3. 直接打开链接（无路由 state）时回退到列表首页构建兄弟集
 * 4. 不存在资源显示中文错误提示并提供重试
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-preview-dispatch.mjs`
 */
import { spawn } from 'node:child_process';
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
const port = 3150;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_pvui_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-preview-dispatch-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.bin`;
const fileContent = Buffer.from('preview dispatch probe payload\n', 'utf8');

const fixtures = [
  ['pdf', '报告.pdf', '.pdf', 'application/pdf', 'pdf'],
  ['png', '图片.png', '.png', 'image/png', 'image'],
  ['mp4', '片段.mp4', '.mp4', 'video/mp4', 'video'],
  ['txt', '说明.txt', '.txt', 'text/plain', 'text'],
  [
    'docx',
    '文档.docx',
    '.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'unsupported',
  ],
];
const ids = fixtures.map(([key]) => `${userA}_${key}`);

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
writeFileSync(join(storageRoot, storedName), fileContent);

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
const previewRequests = [];

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (url.includes('/preview')) previewRequests.push(url);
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
    const [key, originalName, extension, mime] = fixtures[i];
    const id = ids[i];
    const contentHash = `${key}${'0'.repeat(64 - key.length)}`;
    const fileKey = `${key}${'1'.repeat(128 - key.length)}`;
    const createdAt = new Date(baseTime + i * 1000).toISOString().slice(0, 23).replace('T', ' ');
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        originalName,
        storedName,
        storedName,
        fileContent.length,
        mime,
        extension,
        fileKey,
        contentHash,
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
      // 尚未启动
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
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  sessionCookieHeader = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(setCookie, process.env.SESSION_COOKIE_NAME || 'arkiv_session'),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, Route, Routes } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: PreviewPage } = await vite.ssrLoadModule('/src/pages/PreviewPage.tsx');

  function renderPreview(initialEntry) {
    if (root) root.unmount();
    root = createRoot(document.getElementById('root'));
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: [initialEntry] },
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
  }

  renderPreview({ pathname: `/resources/${ids[0]}/preview`, state: { siblingIds: ids } });

  await waitFor(() => renderedType() === 'pdf', 'PDF 分发渲染');
  assert(true, 'pdf 落至 PDF 预览组件');
  assert(
    pageText().includes('1 / 5') &&
      button('上一项')?.disabled === true &&
      button('下一项')?.disabled === false,
    '首项位置与上一项禁用态正确',
  );
  assert(pageText().includes('报告.pdf'), '预览元信息展示文件名');

  for (let i = 1; i < fixtures.length; i++) {
    click(button('下一项'));
    await waitFor(() => renderedType() === fixtures[i][4], `${fixtures[i][4]} 分发渲染`);
    assert(
      renderedType() === fixtures[i][4] && pageText().includes(`${i + 1} / 5`),
      `${fixtures[i][1]} 落至 ${fixtures[i][4]} 预览组件且位置更新`,
    );
  }
  assert(
    pageText().includes('暂无预览，可下载源文件') && button('下一项')?.disabled === true,
    '不支持格式显示提示且末项下一项禁用',
  );

  click(button('上一项'));
  await waitFor(() => renderedType() === 'text', '回退至文本预览');
  assert(true, '上一项导航正确');

  assert(
    previewRequests.length >= 6 && previewRequests.every((url) => url.includes('/preview')),
    '每次切换均调用鉴权预览元信息接口',
  );

  // 直接打开链接（无 siblingIds 路由 state）时回退到列表首页构建兄弟集
  renderPreview(`/resources/${ids[2]}/preview`);
  await waitFor(() => renderedType() === 'video', '直接链接回退构建兄弟集');
  assert(
    pageText().includes('片段.mp4') && !button('上一项')?.disabled && !button('下一项')?.disabled,
    '直接链接打开也能按列表顺序导航',
  );

  // 不存在资源显示中文错误提示
  renderPreview('/resources/not-exists-id/preview');
  await waitFor(() => pageText().includes('预览加载失败'), '不存在资源错误提示');
  assert(Boolean(document.querySelector('.ant-alert button')), '错误提示提供重试按钮');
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
  console.error(`T-9.2 预览框架与格式分发探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.2 预览框架与格式分发探针全部通过（FR-36）');
}
