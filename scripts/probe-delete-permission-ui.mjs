#!/usr/bin/env node
/**
 * T-11.5 权限 UI 收敛与纯接口越权回归探针（FR-54 / §6.2 / §8.11）
 *
 * 启动真实后端（3168），一次覆盖 UI 与接口两侧：
 * 1. 纯接口：子管理员删他人单条/批量/伪造参数均被拒（403），他人文件与记录保留
 * 2. 纯接口：未登录 401、缺 CSRF 403；超管可删任意资源
 * 3. UI：子管理员视角他人行不展示删除按钮且复选框禁用；仅本人行可勾选与删除
 * 4. UI：超管视角所有行均可勾选与删除
 * 5. 隔离目录一致性巡检异常数 0
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-delete-permission-ui.mjs`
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
const port = 3168;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_perm_a_${suffix}`;
const userB = `__probe_perm_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-delete-permission-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const sharedContent = Buffer.from('PERM_UI_SHARED_CONTENT\n');
const otherContent = Buffer.from('PERM_UI_OTHER_CONTENT\n');
const sharedHash = createHash('sha256').update(sharedContent).digest('hex');
const otherHash = createHash('sha256').update(otherContent).digest('hex');
const sharedStored = `${suffix}-shared.txt`;
const otherStored = `${suffix}-other.txt`;
const fixtures = [
  { id: `${userA}_a1`, name: 'A1.txt', uploaderId: userA, stored: sharedStored, hash: sharedHash },
  { id: `${userA}_a2`, name: 'A2.txt', uploaderId: userA, stored: sharedStored, hash: sharedHash },
  { id: `${userA}_a3`, name: 'A3.txt', uploaderId: userA, stored: sharedStored, hash: sharedHash },
  { id: `${userB}_b1`, name: 'B1.txt', uploaderId: userB, stored: otherStored, hash: otherHash },
  { id: `${userB}_b2`, name: 'B2.txt', uploaderId: userB, stored: otherStored, hash: otherHash },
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
async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待超时：${label}`);
}

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, sharedStored), sharedContent);
writeFileSync(join(storageRoot, otherStored), otherContent);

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
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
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

function click(element) {
  element?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}
function rows() {
  return [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
}
function bulkBar() {
  return [...document.querySelectorAll('.ant-alert')].find((el) =>
    (el.textContent ?? '').includes('已选择'),
  );
}
function bulkDeleteButton() {
  return [...(bulkBar()?.querySelectorAll('button') ?? [])].find(
    (b) => (b.textContent ?? '').replace(/\s/g, '').trim() === '批量删除',
  );
}
function rowDeleteButton(row) {
  return [...row.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').replace(/\s/g, '').trim() === '删除',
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
  for (const [username, role] of [
    [userA, 'SUB_ADMIN'],
    [userB, 'SUPER_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
    );
  }
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < fixtures.length; i++) {
    const f = fixtures[i];
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        f.id,
        f.name,
        f.stored,
        f.stored,
        f.stored === sharedStored ? sharedContent.length : otherContent.length,
        'text/plain',
        '.txt',
        createHash('sha256').update(`${suffix}|${f.id}`).digest('hex'),
        f.hash,
        '',
        f.uploaderId,
        new Date(baseTime + i * 1000),
      ],
    );
  }

  let healthy = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(healthy, '后端启动并健康检查通过');

  async function login(username) {
    const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
    const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
    const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: csrfCookie,
        Origin: base,
      },
      body: JSON.stringify({ username, password }),
    });
    const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
    sessionCookieHeader = `${sessionName}=${encodeURIComponent(
      cookieValue(loginRes.headers.get('set-cookie'), sessionName),
    )}`;
    csrfCookieHeader = csrfCookie;
    dom.cookieJar.setCookieSync(`${csrfCookie}; Path=/`, base);
    dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
    assert(loginRes.ok, `${username} 登录成功`);
    return csrfToken;
  }

  async function rawDelete(path, options = {}) {
    const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
    const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
    const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    const headers = {
      Cookie: `${sessionCookieHeader}; ${csrfCookie}`,
      Origin: base,
      ...(options.csrf === false ? {} : { 'X-CSRF-Token': csrfToken }),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    };
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'DELETE',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ConfigProvider } = await import('antd');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: ResourcesPage } = await vite.ssrLoadModule('/src/pages/ResourcesPage.tsx');

  function renderPage() {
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
  }

  // --- 纯接口越权回归：子管理员 ---
  await login(userA);
  const forbiddenSingle = await rawDelete(`/resources/${userB}_b1`);
  assert(
    forbiddenSingle.status === 403 && forbiddenSingle.body.code === 403,
    '子管理员直接 DELETE 他人资源返回 403',
  );
  const [b1Row] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    `${userB}_b1`,
  ]);
  assert(
    b1Row.length === 1 && existsSync(join(storageRoot, otherStored)),
    '越权删除后记录与磁盘文件均保留',
  );

  const spoofed = await rawDelete(`/resources/${userB}_b1?uploaderId=${userA}`, {
    body: { uploaderId: userA },
  });
  assert(spoofed.status === 403, '伪造 uploaderId 查询/请求体无法绕过归属校验');

  const mixed = await rawDelete('/resources/batch', {
    body: { ids: [`${userA}_a1`, `${userB}_b1`, 'not-exist-id'] },
  });
  const statusById = Object.fromEntries(
    mixed.body.data?.items?.map((item) => [item.id, item.status]) ?? [],
  );
  assert(
    mixed.status === 200 &&
      statusById[`${userA}_a1`] === 'deleted' &&
      statusById[`${userB}_b1`] === 'forbidden' &&
      statusById['not-exist-id'] === 'not_found',
    '混合批量删除仅删本人，他人 forbidden 且不存在 not_found',
  );
  assert(
    existsSync(join(storageRoot, sharedStored)) && existsSync(join(storageRoot, otherStored)),
    '秒传共享引用与越权文件均未被误删',
  );

  sessionCookieHeader = '';
  const anonymous = await rawDelete(`/resources/${userA}_a2`);
  assert(anonymous.status === 401, '未登录直接调用删除接口返回 401');
  await login(userA);
  const noCsrf = await rawDelete(`/resources/${userA}_a2`, { csrf: false });
  assert(noCsrf.status === 403, '缺少 CSRF token 的删除请求返回 403');

  // --- UI 收敛：子管理员 ---
  renderPage();
  await waitFor(() => rows().length === 4, '子管理员列表 4 行渲染');
  const otherRows = rows().filter((r) => r.textContent.includes(userB));
  const ownRows = rows().filter((r) => r.textContent.includes(userA));
  assert(otherRows.length === 2 && ownRows.length === 2, '列表正确区分本人与他人资源行');
  assert(
    otherRows.every(
      (r) => !rowDeleteButton(r) && r.querySelector('input[type="checkbox"]')?.disabled,
    ),
    '他人资源行不展示删除按钮且复选框禁用',
  );
  assert(
    ownRows.every(
      (r) => Boolean(rowDeleteButton(r)) && !r.querySelector('input[type="checkbox"]')?.disabled,
    ),
    '本人资源行展示删除按钮且复选框可用',
  );
  click(otherRows[0].querySelector('input[type="checkbox"]'));
  await waitFor(() => !bulkBar(), '点击他人禁用复选框不产生选择');
  click(ownRows[0].querySelector('input[type="checkbox"]'));
  click(ownRows[1].querySelector('input[type="checkbox"]'));
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 2 项'), '批量栏仅统计本人 2 项');
  assert(bulkDeleteButton()?.disabled === false, '批量选择过滤无权项后批量删除可用');
  root.unmount();
  root = undefined;

  // --- 超管视角与纯接口 ---
  await login(userB);
  renderPage();
  await waitFor(() => rows().length === 4, '超管列表 4 行渲染');
  assert(
    rows().every(
      (r) => Boolean(rowDeleteButton(r)) && !r.querySelector('input[type="checkbox"]')?.disabled,
    ),
    '超管视角所有行均展示删除按钮且复选框可用',
  );
  click(rows()[0].querySelector('input[type="checkbox"]'));
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 1 项'), '超管可选中他人资源');
  assert(bulkDeleteButton()?.disabled === false, '超管选择他人资源时批量删除可用');
  root.unmount();
  root = undefined;

  const adminDelete = await rawDelete(`/resources/${userA}_a2`);
  assert(
    adminDelete.status === 200 && adminDelete.body.data?.deleted === true,
    '超管可删除任意用户资源',
  );
  assert(
    existsSync(join(storageRoot, sharedStored)) && existsSync(join(storageRoot, otherStored)),
    '共享引用仍在时物理文件保留',
  );

  const consistency = spawn(
    process.execPath,
    [join(ROOT, 'scripts', 'check-consistency.mjs'), '--json'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        STORAGE_ROOT: storageRoot,
        STORAGE_TEMP_DIR: tempDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let checkOut = '';
  consistency.stdout.on('data', (chunk) => {
    checkOut += String(chunk);
  });
  const checkCode = await new Promise((resolveCode) => consistency.on('close', resolveCode));
  const report = JSON.parse(checkOut);
  assert(checkCode === 0 && report.anomalies.length === 0, '隔离目录一致性巡检异常数 0');

  console.log(
    `T-11.5 权限 UI 收敛与越权回归探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-54 / §6.2 / §8.11）'}`,
  );
  if (failures.length) process.exitCode = 1;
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
