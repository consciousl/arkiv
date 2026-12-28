#!/usr/bin/env node
/**
 * T-12.4 操作日志页面探针（FR-62 / §6.6）
 *
 * 启动真实后端（3173），以 jsdom + Vite SSR 渲染真实 AuditLogsPage：
 * 1. 超管可见标题、筛选栏、中文操作类型文案、六字段与只读无操作列
 * 2. 操作人筛选与空状态提示、分页翻页向服务端传参
 * 3. 子管理员视角显示无权限提示（服务端鉴权由 T-12.3 保证）
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-audit-page.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const apiPrefix = defaults.server?.apiPrefix || 'api';
const cookieName =
  process.env.SESSION_COOKIE_NAME || defaults.session?.cookieName || 'arkiv_session';
const port = 3173;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_apage_s_${suffix}`;
const subUser = `__probe_apage_u_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-audit-page-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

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
  url: `${base}/admin/audit-logs`,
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
const auditRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (url.includes('/api/audit/logs')) auditRequests.push(url);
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
function button(text) {
  return [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').replace(/\s/g, '').trim() === text,
  );
}
function rows() {
  return [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
}
function pageText() {
  return document.body.textContent ?? '';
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
    [superUser, 'SUPER_ADMIN'],
    [subUser, 'SUB_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
    );
  }

  const actions = [
    'LOGIN_SUCCESS',
    'LOGIN_FAIL',
    'LOGOUT',
    'CHANGE_PASSWORD',
    'USER_CREATE',
    'USER_STATUS_UPDATE',
    'USER_PASSWORD_RESET',
    'UPLOAD_COMPLETE',
    'DOWNLOAD_SUCCESS',
    'DOWNLOAD_FAIL',
    'RESOURCE_DELETE',
  ];
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < 25; i++) {
    const actor = i % 3 === 0 ? subUser : superUser;
    await connection.execute(
      `INSERT INTO audit_logs (id, created_at, user_id, actor, action, resource_name, ip, result, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${suffix}_log_${String(i).padStart(3, '0')}`,
        new Date(baseTime + i * 60_000),
        actor,
        actor,
        actions[i % actions.length],
        `资源_${i}.txt`,
        '127.0.0.1',
        i % 5 === 0 ? 'FAIL' : 'SUCCESS',
        `审计页面测试 ${i}`,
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
    sessionCookieHeader = `${cookieName}=${encodeURIComponent(
      cookieValue(loginRes.headers.get('set-cookie'), cookieName),
    )}`;
    csrfCookieHeader = csrfCookie;
    dom.cookieJar.setCookieSync(`${csrfCookie}; Path=/`, base);
    dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
    assert(loginRes.ok, `${username} 登录成功`);
  }

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ConfigProvider } = await import('antd');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: AuditLogsPage } = await vite.ssrLoadModule('/src/pages/AuditLogsPage.tsx');

  function renderPage() {
    root = createRoot(document.getElementById('root'));
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/admin/audit-logs'] },
        React.createElement(
          AuthProvider,
          null,
          React.createElement(
            UploadConfigProvider,
            null,
            React.createElement(
              ConfigProvider,
              { theme: { token: { motion: false } } },
              React.createElement(AuditLogsPage),
            ),
          ),
        ),
      ),
    );
  }

  await login(superUser);
  renderPage();
  await waitFor(() => rows().length === 20, '超管日志表格首页 20 行渲染');
  assert(pageText().includes('操作日志'), '页面标题与筛选栏可见');
  assert(
    pageText().includes('登录成功') &&
      pageText().includes('上传完成') &&
      pageText().includes('下载成功') &&
      pageText().includes('删除资源') &&
      pageText().includes('创建子管理员') &&
      pageText().includes('修改密码'),
    '中文操作类型文案覆盖阶段 3～11 各类日志',
  );
  const headers = [...document.querySelectorAll('.ant-table-thead th')].map((th) =>
    (th.textContent ?? '').trim(),
  );
  assert(
    headers.includes('时间') &&
      headers.includes('操作类型') &&
      headers.includes('操作人') &&
      headers.includes('资源名') &&
      headers.includes('IP') &&
      headers.includes('结果') &&
      !headers.includes('操作'),
    '展示六字段且只读无操作列',
  );
  assert(pageText().includes('127.0.0.1'), '展示可信来源 IP');

  const actorInput = document.querySelector('input[aria-label="操作人"]');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(actorInput, subUser);
  actorInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(40);
  click(button('查询'));
  await waitFor(
    () => auditRequests.some((url) => url.includes(`actor=${subUser}`)),
    '操作人筛选请求携带 actor 参数',
  );
  await waitFor(() => rows().length > 0 && rows().length < 20, '操作人筛选结果渲染');
  assert(
    rows().every((r) => r.textContent.includes(subUser)),
    '操作人筛选仅显示该操作人日志',
  );

  setter.call(actorInput, '不存在操作人_xyz');
  actorInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(40);
  click(button('查询'));
  await waitFor(() => pageText().includes('暂无操作日志'), '空结果中文提示');
  assert(true, '空状态提示具体可操作');

  click(button('重置'));
  await waitFor(() => rows().length === 20, '重置筛选恢复首页');
  const page2 = [...document.querySelectorAll('.ant-pagination-item')].find(
    (el) => el.textContent?.trim() === '2',
  );
  click(page2?.querySelector('a') ?? page2);
  await waitFor(() => auditRequests.some((url) => url.includes('page=2')), '翻页请求携带 page=2');
  assert(true, '分页向服务端传递页码参数');

  root.unmount();
  root = undefined;
  await login(subUser);
  renderPage();
  await waitFor(() => pageText().includes('无权查看操作日志'), '子管理员无权限提示');
  assert(!document.querySelector('.ant-table-tbody'), '子管理员视角不渲染日志表格');

  console.log(
    `T-12.4 操作日志页面探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-62 / §6.6）'}`,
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
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?) OR id LIKE ?',
        [superUser, subUser, superUser, subUser, `${suffix}_log_%`],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [
        superUser,
        subUser,
      ]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [superUser, subUser]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
