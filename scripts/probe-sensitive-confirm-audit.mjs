#!/usr/bin/env node
/**
 * T-13.5 敏感操作二次确认与日志完整性探针（§6.2）
 *
 * 启动真实后端（3179）+ jsdom/Vite SSR 渲染真实页面，覆盖：
 * 1. 删除资源（单条）：二次确认框含文件名与「删除后不可恢复」，取消不发请求且数据不变；
 *    确认后 DB 记录删除并写入 RESOURCE_DELETE 操作日志（六字段齐全、IP 为可信 socket 地址）
 * 2. 停用 / 启用账号：二次确认框含账号名与后果说明，取消不发请求且状态不变；
 *    确认后状态落库并写入 USER_STATUS_UPDATE 操作日志
 * 3. 重置密码：二次确认框说明旧密码与会话立即失效，取消不重置；
 *    确认后密码哈希变化、must_change_password=1、界面仅展示一次初始密码，写入 USER_PASSWORD_RESET 日志且不含明文密码
 * 4. 修改本人密码：CHANGE_PASSWORD 操作日志成功记录且不含明文密码
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-sensitive-confirm-audit.mjs`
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
const apiPrefix = rawConfig.server?.apiPrefix || 'api';
const sessionCookieName =
  process.env.SESSION_COOKIE_NAME || rawConfig.session?.cookieName || 'arkiv_session';
const csrfHeaderName = rawConfig.security?.csrfHeaderName || 'X-CSRF-Token';
const port = 3179;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const adminUser = `__probe_sens_admin_${suffix}`;
const subTarget = `__probe_sens_sub_${suffix}`;
const subPwdUser = `__probe_sens_pwd_${suffix}`;
const password = 'ProbeAudit#2026';
const newPassword = 'NewPwdEsnny#8610';
const isolatedRoot = resolve(ROOT, 'temp', `probe-sensitive-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const resourceId = `${adminUser}_r1`;
const resourceName = '审计删除目标.txt';
const storedName = `${suffix}-audit.txt`;
const fileContent = Buffer.from('SENSITIVE CONFIRM AUDIT CONTENT\n');
const contentHash = createHash('sha256').update(fileContent).digest('hex');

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
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const ipTrusted = (ip) => /^(::ffff:)?127\.0\.0\.1$/.test(String(ip ?? '')) || ip === '::1';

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
const childClosed = new Promise((resolveExit) => child.once('exit', resolveExit));

// ── jsdom 环境 ────────────────────────────────────────────────────────────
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
const uiRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  uiRequests.push({ method: (init.method ?? 'GET').toUpperCase(), url });
  const response = await realFetch(`${base}${url}`, { ...init, headers });
  if (url.includes('/api/auth/csrf')) {
    csrfCookieHeader = response.headers.get('set-cookie')?.split(';')[0] ?? csrfCookieHeader;
    dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  }
  return response;
};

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
function rowByText(text) {
  return rows().find((row) => (row.textContent ?? '').includes(text));
}
function findButton(label, container) {
  const normalize = (value) => (value ?? '').replace(/\s+/g, '');
  return [...container.querySelectorAll('button')].find(
    (b) => normalize(b.textContent) === normalize(label) && !b.disabled,
  );
}
function modalVisible() {
  const modal = document.querySelector('.ant-modal');
  if (!modal) return false;
  const wrap = modal.closest('.ant-modal-wrap');
  return !wrap || wrap.style.display !== 'none';
}
function modalText() {
  if (!modalVisible()) return '';
  return document.querySelector('.ant-modal')?.textContent ?? '';
}
function modalButton(label) {
  return [...document.querySelectorAll('.ant-modal button')].find(
    (b) => (b.textContent ?? '').trim().replace(/\s/g, '') === label,
  );
}
function appText() {
  return document.getElementById('root')?.textContent ?? '';
}

let connection;
let vite;
let root;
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
     VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [adminUser, adminUser, hash],
  );
  for (const name of [subTarget, subPwdUser]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [name, name, hash],
    );
  }
  await connection.execute(
    `INSERT INTO resources
      (id, original_name, stored_name, relative_path, size, mime, extension, file_key, content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'text/plain', '.txt', ?, ?, '', ?, NOW(3))`,
    [
      resourceId,
      resourceName,
      storedName,
      storedName,
      fileContent.length,
      createHash('sha256').update(`fk-${resourceId}`).digest('hex'),
      contentHash,
      adminUser,
    ],
  );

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
    await tick(250);
  }
  assert(healthy, '后端启动并健康检查通过');

  // 真实超管会话（供 UI 桥接与审计断言）
  const loginCsrf = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const adminCsrfToken = (await loginCsrf.json()).data?.csrfToken ?? '';
  csrfCookieHeader = loginCsrf.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: adminCsrfToken,
      Cookie: csrfCookieHeader,
      Origin: base,
    },
    body: JSON.stringify({ username: adminUser, password }),
  });
  sessionCookieHeader = `${sessionCookieName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionCookieName),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
  assert(loginRes.ok, '探针超管登录成功');

  /** 轮询操作日志直至满足条件 */
  async function waitAudit(action, predicate, label) {
    const deadline = Date.now() + 5000;
    let matched = [];
    while (Date.now() < deadline) {
      const [rowsDb] = await connection.execute(
        'SELECT * FROM audit_logs WHERE actor = ? AND action = ? ORDER BY created_at DESC, id DESC',
        [adminUser, action],
      );
      if (rowsDb.some(predicate)) {
        matched = rowsDb.filter(predicate);
        break;
      }
      await tick(80);
    }
    if (matched.length === 0) {
      const [rowsDb] = await connection.execute(
        'SELECT * FROM audit_logs WHERE actor = ? AND action = ?',
        [adminUser, action],
      );
      console.error(`     等待操作日志超时：${label}，已有 ${rowsDb.length} 条 ${action}`);
      return [];
    }
    return matched;
  }
  function auditFieldsOk(row) {
    return (
      Boolean(row) &&
      row.created_at instanceof Date &&
      row.actor === adminUser &&
      typeof row.action === 'string' &&
      row.result === 'SUCCESS' &&
      ipTrusted(row.ip)
    );
  }

  const { createServer } = await import('vite');
  vite = await createServer({
    root: resolve(ROOT, 'apps/web'),
    configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  });
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ConfigProvider } = await import('antd');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: ResourcesPage } = await vite.ssrLoadModule('/src/pages/ResourcesPage.tsx');
  const { default: AdminUsersPage } = await vite.ssrLoadModule('/src/pages/AdminUsersPage.tsx');

  // ── 1. 删除资源：二次确认 → 取消不生效 → 确认删除并写日志 ────────────────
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
  await waitFor(() => Boolean(rowByText(resourceName)), '资源列表渲染探针资源行');
  const deleteBtn = findButton('删除', rowByText(resourceName));
  click(deleteBtn);
  await waitFor(() => modalText().includes(resourceName), '单条删除确认框出现');
  assert(
    modalText().includes(resourceName) && modalText().includes('删除后不可恢复'),
    '删除资源二次确认框显示文件名与「删除后不可恢复」',
  );
  click(modalButton('取消'));
  await waitFor(() => !modalVisible(), '删除确认框取消关闭');
  const [stillThere] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    resourceId,
  ]);
  const deleteRequestsAfterCancel = uiRequests.filter(
    (r) => r.method === 'DELETE' && r.url === `/api/resources/${resourceId}`,
  );
  assert(
    stillThere.length === 1 && deleteRequestsAfterCancel.length === 0,
    '取消删除不发起 DELETE 请求且资源记录保持不变',
  );

  click(findButton('删除', rowByText(resourceName)));
  await waitFor(() => modalText().includes('删除后不可恢复'), '再次打开删除确认框');
  click(modalButton('确认删除'));
  await waitFor(
    () => uiRequests.some((r) => r.method === 'DELETE' && r.url === `/api/resources/${resourceId}`),
    '确认后发起 DELETE 请求',
  );
  await waitFor(() => !rowByText(resourceName), '删除后列表刷新移除该行');
  const [afterDelete] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    resourceId,
  ]);
  const deleteAudits = await waitAudit(
    'RESOURCE_DELETE',
    (row) => row.resource_name === resourceName && row.result === 'SUCCESS',
    'RESOURCE_DELETE',
  );
  assert(
    afterDelete.length === 0 && deleteAudits.length > 0 && auditFieldsOk(deleteAudits[0]),
    '确认删除后 DB 记录清理并写入完整 RESOURCE_DELETE 操作日志（资源名/IP/结果/时间）',
  );
  root.unmount();
  root = undefined;
  await tick(150);

  // ── 2. 账号管理：停用 / 启用 / 重置密码 二次确认与日志 ───────────────────
  const requestsBeforeAdmin = uiRequests.length;
  root = createRoot(document.getElementById('root'));
  root.render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/admin/users'] },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(
          ConfigProvider,
          { theme: { token: { motion: false } } },
          React.createElement(AdminUsersPage),
        ),
      ),
    ),
  );
  await waitFor(() => Boolean(rowByText(subTarget)), '账号管理列表渲染目标子管理员');

  // 停用：取消不生效
  click(findButton('停用', rowByText(subTarget)));
  await waitFor(() => modalText().includes('确认停用账号'), '停用确认框出现');
  assert(
    modalText().includes(subTarget) && /停用/.test(modalText()) && /无法登录/.test(modalText()),
    '停用账号二次确认框显示账号名与停用后果说明',
  );
  click(modalButton('取消'));
  await waitFor(() => !modalVisible(), '停用确认框取消关闭');
  const [statusAfterCancel] = await connection.execute('SELECT status FROM users WHERE id = ?', [
    subTarget,
  ]);
  assert(
    statusAfterCancel[0]?.status === 'ACTIVE' &&
      !uiRequests.slice(requestsBeforeAdmin).some((r) => r.method === 'PATCH'),
    '取消停用不发起 PATCH 请求且账号状态保持启用',
  );

  // 停用：确认生效
  click(findButton('停用', rowByText(subTarget)));
  await waitFor(() => modalText().includes('确认停用账号'), '再次打开停用确认框');
  click(modalButton('确认停用'));
  const deadlineDisable = Date.now() + 5000;
  let disabled = false;
  while (Date.now() < deadlineDisable) {
    const [r] = await connection.execute('SELECT status FROM users WHERE id = ?', [subTarget]);
    if (r[0]?.status === 'DISABLED') {
      disabled = true;
      break;
    }
    await tick(60);
  }
  const disableAudits = await waitAudit(
    'USER_STATUS_UPDATE',
    (row) =>
      row.result === 'SUCCESS' &&
      String(row.detail ?? '').includes(subTarget) &&
      String(row.detail ?? '').includes('DISABLED'),
    'USER_STATUS_UPDATE(DISABLED)',
  );
  assert(
    disabled &&
      disableAudits.some(
        (row) => auditFieldsOk(row) && String(row.detail ?? '').includes(subTarget),
      ),
    '确认停用后账号状态落库 DISABLED 并写入 USER_STATUS_UPDATE 操作日志',
  );

  // 启用：确认后恢复 ACTIVE 并再写一条日志
  await waitFor(
    () => Boolean(rowByText(subTarget) && findButton('启用', rowByText(subTarget))),
    '列表刷新出现启用按钮',
  );
  click(findButton('启用', rowByText(subTarget)));
  await waitFor(() => modalText().includes('确认启用账号'), '启用确认框出现');
  assert(
    modalText().includes(subTarget) && /启用/.test(modalText()) && /原密码/.test(modalText()),
    '启用账号二次确认框显示账号名与启用说明',
  );
  click(modalButton('确认启用'));
  const deadlineEnable = Date.now() + 5000;
  let enabled = false;
  while (Date.now() < deadlineEnable) {
    const [r] = await connection.execute('SELECT status FROM users WHERE id = ?', [subTarget]);
    if (r[0]?.status === 'ACTIVE') {
      enabled = true;
      break;
    }
    await tick(60);
  }
  const statusAuditsDeadline = Date.now() + 5000;
  let statusAuditCount = 0;
  while (Date.now() < statusAuditsDeadline) {
    const [r] = await connection.execute(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE actor = ? AND action = 'USER_STATUS_UPDATE' AND result = 'SUCCESS' AND detail LIKE ?",
      [adminUser, `%${subTarget}%`],
    );
    if (Number(r[0].c) >= 2) {
      statusAuditCount = Number(r[0].c);
      break;
    }
    await tick(80);
  }
  const enableAudits = await waitAudit(
    'USER_STATUS_UPDATE',
    (row) => String(row.detail ?? '').includes(subTarget),
    'USER_STATUS_UPDATE(含目标账号)',
  );
  assert(
    enabled &&
      statusAuditCount >= 2 &&
      enableAudits.every(auditFieldsOk) &&
      enableAudits.some((row) => String(row.detail ?? '').includes('ACTIVE')),
    '确认启用后状态恢复 ACTIVE，停用与启用各留一条完整 USER_STATUS_UPDATE 日志',
  );

  // 重置密码：取消不生效
  const [hashBeforeReset] = await connection.execute(
    'SELECT password_hash FROM users WHERE id = ?',
    [subTarget],
  );
  await waitFor(() => Boolean(findButton('重置密码', rowByText(subTarget))), '等待重置密码按钮');
  click(findButton('重置密码', rowByText(subTarget)));
  await waitFor(() => modalText().includes('确认重置'), '重置密码确认框出现');
  assert(
    modalText().includes(subTarget) &&
      /旧密码/.test(modalText()) &&
      /会话/.test(modalText()) &&
      /仅.*一次|仅显示一次/.test(modalText()),
    '重置密码二次确认框显示账号名、旧密码/会话失效与初始密码仅显示一次说明',
  );
  click(modalButton('取消'));
  await waitFor(() => !modalVisible(), '重置密码确认框取消关闭');
  const [hashAfterCancelReset] = await connection.execute(
    'SELECT password_hash, must_change_password FROM users WHERE id = ?',
    [subTarget],
  );
  assert(
    hashAfterCancelReset[0]?.password_hash === hashBeforeReset[0]?.password_hash &&
      Number(hashAfterCancelReset[0]?.must_change_password) === 0,
    '取消重置密码不改动密码哈希与改密标记',
  );

  // 重置密码：确认生效
  click(findButton('重置密码', rowByText(subTarget)));
  await waitFor(() => modalText().includes('确认重置'), '再次打开重置密码确认框');
  click(modalButton('确认重置'));
  const resetAudits = await waitAudit(
    'USER_PASSWORD_RESET',
    (row) => String(row.detail ?? '').includes(subTarget) && row.result === 'SUCCESS',
    'USER_PASSWORD_RESET',
  );
  await waitFor(
    () => appText().includes('重置密码成功') && appText().includes('初始密码'),
    '重置成功一次性展示初始密码',
  );
  const [hashAfterReset] = await connection.execute(
    'SELECT password_hash, must_change_password FROM users WHERE id = ?',
    [subTarget],
  );
  const passwordMatch = appText().match(/初始密码\s+(\S+?)（/);
  const newInitialPassword = passwordMatch?.[1] ?? '';
  assert(
    hashAfterReset[0]?.password_hash !== hashBeforeReset[0]?.password_hash &&
      Number(hashAfterReset[0]?.must_change_password) === 1 &&
      /仅显示一次/.test(appText()),
    '确认重置后密码哈希变化、must_change_password=1，界面一次性展示初始密码',
  );
  assert(
    resetAudits.length > 0 &&
      auditFieldsOk(resetAudits[0]) &&
      !String(resetAudits[0].detail ?? '').includes(newInitialPassword) &&
      !/初始密码\s+\S+#/.test(String(resetAudits[0].detail ?? '')),
    '重置密码写入 USER_PASSWORD_RESET 操作日志且不泄露新初始密码明文',
  );
  root.unmount();
  root = undefined;
  await tick(150);

  // ── 3. 修改本人密码：CHANGE_PASSWORD 操作日志且不含明文密码 ───────────────
  const pwdCsrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const pwdCsrfToken = (await pwdCsrfRes.json()).data?.csrfToken ?? '';
  const pwdCsrfCookie = pwdCsrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const pwdLogin = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: pwdCsrfToken,
      Cookie: pwdCsrfCookie,
      Origin: base,
    },
    body: JSON.stringify({ username: subPwdUser, password }),
  });
  const pwdCookie = `${pwdCsrfCookie}; ${sessionCookieName}=${encodeURIComponent(
    cookieValue(pwdLogin.headers.get('set-cookie'), sessionCookieName),
  )}`;
  const changeRes = await realFetch(`${base}/${apiPrefix}/auth/change-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: pwdCsrfToken,
      Cookie: pwdCookie,
      Origin: base,
    },
    body: JSON.stringify({
      oldPassword: password,
      newPassword,
      confirmPassword: newPassword,
    }),
  });
  const changeDeadline = Date.now() + 5000;
  let changeAudit = null;
  while (Date.now() < changeDeadline && !changeAudit) {
    const [r] = await connection.execute(
      "SELECT * FROM audit_logs WHERE actor = ? AND action = 'CHANGE_PASSWORD' AND result = 'SUCCESS' ORDER BY created_at DESC, id DESC LIMIT 1",
      [subPwdUser],
    );
    if (r[0]) changeAudit = r[0];
    else await tick(80);
  }
  assert(
    changeRes.status === 200 &&
      Boolean(changeAudit) &&
      changeAudit.actor === subPwdUser &&
      changeAudit.result === 'SUCCESS' &&
      ipTrusted(changeAudit.ip) &&
      !String(changeAudit.detail ?? '').includes(newPassword) &&
      !String(changeAudit.detail ?? '').includes(password),
    '修改本人密码成功并写入 CHANGE_PASSWORD 操作日志，日志不含新旧密码明文',
  );

  console.log(
    `T-13.5 敏感操作二次确认与日志完整性探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.2）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (root) {
    try {
      root.unmount();
    } catch {
      // 忽略卸载异常
    }
  }
  if (vite) {
    try {
      await vite.close();
    } catch {
      // 忽略关闭异常
    }
  }
  if (!child.killed) child.kill('SIGTERM');
  await Promise.race([childClosed, new Promise((r) => setTimeout(r, 3000))]);
  if (connection) {
    try {
      const probeUsers = [adminUser, subTarget, subPwdUser];
      for (const name of probeUsers) {
        await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [name]);
        await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
          name,
          name,
        ]);
        await connection.execute('DELETE FROM sessions WHERE user_id = ?', [name]);
        await connection.execute('DELETE FROM users WHERE id = ?', [name]);
      }
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  try {
    rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.error(`清理隔离存储目录失败：${err.message}`);
  }
}
