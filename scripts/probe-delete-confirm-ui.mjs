#!/usr/bin/env node
/**
 * T-11.4 二次确认 UI 与「不可恢复」提示探针（FR-50 / §6.2）
 *
 * 启动真实后端（3167），以 jsdom + Vite SSR 渲染真实 ResourcesPage：
 * 1. 单条删除：点击弹出确认框，含文件名与「删除后不可恢复」；取消不发请求
 * 2. 确认后调用单条 DELETE，刷新列表并同步删库
 * 3. 批量删除：弹出确认框，含数量与「删除后不可恢复」；取消不发请求
 * 4. 确认后调用 /resources/batch，返回逐条结果并刷新列表
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-delete-confirm-ui.mjs`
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
const port = 3167;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_delui_a_${suffix}`;
const userB = `__probe_delui_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-delete-confirm-ui-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const fileContent = Buffer.from('DEL_CONFIRM_UI_CONTENT\n');
const contentHash = createHash('sha256').update(fileContent).digest('hex');
const storedName = `${suffix}-shared.txt`;
const fixtures = [
  { id: `${userA}_a1`, name: 'A1.txt', uploaderId: userA },
  { id: `${userA}_a2`, name: 'A2.txt', uploaderId: userA },
  { id: `${userA}_a3`, name: 'A3.txt', uploaderId: userA },
  { id: `${userB}_b1`, name: 'B1.txt', uploaderId: userB },
];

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
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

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

let sessionCookieHeader = '';
let csrfCookieHeader = '';
const deleteRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (init.method === 'DELETE') deleteRequests.push({ method: init.method, url });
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
function rows() {
  return [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
}
function rowByName(name) {
  return rows().find((row) => (row.textContent ?? '').includes(name));
}
function pageText() {
  return document.getElementById('root').textContent ?? '';
}
function modalText() {
  return document.querySelector('.ant-modal')?.textContent ?? '';
}
function modalButton(label) {
  return [...document.querySelectorAll('.ant-modal button')].find(
    (b) => (b.textContent ?? '').trim().replace(/\s/g, '') === label,
  );
}
function batchDeleteButton() {
  const bar = [...document.querySelectorAll('.ant-alert')].find((node) =>
    (node.textContent ?? '').includes('已选择'),
  );
  return [...(bar?.querySelectorAll('button') ?? [])].find(
    (b) => (b.textContent ?? '').trim() === '批量删除',
  );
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
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, hash],
    );
  }
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < fixtures.length; i++) {
    const item = fixtures[i];
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.id,
        item.name,
        storedName,
        storedName,
        fileContent.length,
        'text/plain',
        '.txt',
        createHash('sha256').update(item.id).digest('hex'),
        contentHash,
        '',
        item.uploaderId,
        new Date(baseTime + i * 1000),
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
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  csrfCookieHeader = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookieHeader,
      Origin: base,
    },
    body: JSON.stringify({ username: userA, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  sessionCookieHeader = `${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
  assert(loginRes.ok, '探针账号登录成功');

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ConfigProvider } = await import('antd');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: ResourcesPage } = await vite.ssrLoadModule('/src/pages/ResourcesPage.tsx');
  root = createRoot(document.getElementById('root'));
  root.render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/resources'] },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(
          UploadConfigProvider,
          null,
          React.createElement(
            ConfigProvider,
            { theme: { token: { motion: false } } },
            React.createElement(ResourcesPage),
          ),
        ),
      ),
    ),
  );
  await waitFor(() => rows().length === 4, '4 条表格行渲染');

  // 1. 单条删除弹确认，取消不发请求
  const delA1 = [...(rowByName('A1.txt')?.querySelectorAll('button') ?? [])].find(
    (b) => (b.textContent ?? '').trim() === '删除',
  );
  click(delA1);
  await tick(400);
  await waitFor(() => modalText().includes('A1.txt'), '单条删除确认框出现');
  assert(
    modalText().includes('删除后不可恢复') && modalText().includes('A1.txt'),
    '单条确认框显示文件名与「删除后不可恢复」',
  );
  click(modalButton('取消'));
  await tick(400);
  await waitFor(() => !document.querySelector('.ant-modal'), '确认框关闭');
  assert(deleteRequests.length === 0, '取消单条删除不发起 DELETE 请求');

  // 2. 确认后单条删除生效并刷新列表
  click(delA1);
  await waitFor(() => modalText().includes('A1.txt'), '再次打开单条确认框');
  click(modalButton('确认删除'));
  await waitFor(
    () => deleteRequests.some((r) => r.url === `/api/resources/${fixtures[0].id}`),
    '单条 DELETE 请求发出',
  );
  await waitFor(() => rows().length === 3 && !rowByName('A1.txt'), '删除后列表刷新');
  const [dbA1] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    fixtures[0].id,
  ]);
  assert(dbA1.length === 0, '单条确认删除后数据库记录同步清理');

  // 3. 批量删除弹确认，取消不发请求
  click(rowByName('A2.txt')?.querySelector('input[type="checkbox"]'));
  click(rowByName('A3.txt')?.querySelector('input[type="checkbox"]'));
  await waitFor(() => batchDeleteButton() && !batchDeleteButton().disabled, '批量删除按钮可用');
  click(batchDeleteButton());
  await waitFor(() => modalText().includes('选中的 2 项资源'), '批量删除确认框出现');
  assert(
    modalText().includes('删除后不可恢复') && modalText().includes('2 项资源'),
    '批量确认框显示数量与「删除后不可恢复」',
  );
  click(modalButton('取消'));
  await waitFor(() => !document.querySelector('.ant-modal'), '批量确认框关闭');
  assert(!deleteRequests.some((r) => r.url === '/api/resources/batch'), '取消批量删除不发请求');

  // 4. 确认后批量删除生效并刷新列表
  click(batchDeleteButton());
  await waitFor(() => modalText().includes('选中的 2 项资源'), '再次打开批量确认框');
  click(modalButton('确认删除'));
  await waitFor(
    () => deleteRequests.some((r) => r.url === '/api/resources/batch'),
    '批量 DELETE 发出',
  );
  await waitFor(() => rows().length === 1 && pageText().includes('B1.txt'), '批量删除后列表刷新');
  const [dbRest] = await connection.execute('SELECT id FROM resources WHERE id IN (?, ?)', [
    fixtures[1].id,
    fixtures[2].id,
  ]);
  assert(dbRest.length === 0 && pageText().includes('共 1 条'), '批量确认删除后仅留他人资源');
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
      await connection.execute('DELETE FROM resources WHERE uploader_id IN (?, ?)', [userA, userB]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?)',
        [userA, userB, userA, userB],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [userA, userB]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-11.4 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-11.4 探针全部通过（FR-50 / §6.2）');
}
