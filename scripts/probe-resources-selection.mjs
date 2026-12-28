#!/usr/bin/env node
/**
 * T-8.7 多选与批量选择状态探针（FR-24 / FR-55）
 *
 * 启动真实后端（3147），以 jsdom + Vite SSR 渲染真实 ResourcesPage：
 * 1. 他人资源行复选框禁用，批量选择过滤无权项（T-11.5 收敛）
 * 2. 仅选本人资源时批量删除可用，清空选择可重置
 * 3. 跨页保留选择，筛选/排序变化清空选择
 * 4. 超管视角选择他人资源时批量删除可用
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-selection.mjs`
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
const port = 3147;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_sel_a_${suffix}`;
const userB = `__probe_sel_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-selection-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% selection probe\n', 'utf8');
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
  element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
}
function rows() {
  return [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
}
function pageText() {
  return document.body.textContent ?? '';
}
function button(text) {
  return [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').replace(/\s/g, '').trim() === text,
  );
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
function clickRowCheckbox(rowIndex) {
  const row = rows()[rowIndex];
  const checkbox = row.querySelector('input[type="checkbox"]');
  click(checkbox);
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
  for (let i = 0; i < 25; i++) {
    const uploader = i % 2 === 0 ? userA : userB;
    const fileKey = createHash('sha256').update(`${suffix}|${i}`).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${userA}_r${String(i).padStart(3, '0')}`,
        `选择测试_${i}.pdf`,
        storedName,
        storedName,
        100 + i,
        'application/pdf',
        '.pdf',
        fileKey,
        contentHash,
        '',
        uploader,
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

  await login(userA);
  renderPage();
  await waitFor(() => rows().length === 20, '子管理员首页 20 行渲染');

  clickRowCheckbox(0);
  clickRowCheckbox(1);
  clickRowCheckbox(2);
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 2 项'), '批量栏仅统计本人 2 项');
  assert(
    rows()[1].querySelector('input[type="checkbox"]')?.disabled === true &&
      bulkDeleteButton()?.disabled === false,
    '他人资源行复选框禁用，批量选择过滤无权项',
  );

  click(button('清空选择'));
  await waitFor(() => !bulkBar(), '清空选择后批量栏隐藏');
  assert(true, '清空选择可重置多选状态');

  clickRowCheckbox(0);
  clickRowCheckbox(2);
  clickRowCheckbox(4);
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 3 项'), '仅选本人 3 项');
  assert(bulkDeleteButton()?.disabled === false, '仅选本人资源时批量删除可用');
  click(bulkDeleteButton());
  await waitFor(() => pageText().includes('删除后不可恢复'), '批量删除二次确认弹窗');
  assert(
    pageText().includes('选中的 3 项资源') && pageText().includes('删除后不可恢复'),
    '批量删除确认框显示数量与不可恢复提示',
  );
  const cancelDelete = [...document.querySelectorAll('.ant-modal button')].find(
    (b) => (b.textContent ?? '').trim().replace(/\s/g, '') === '取消',
  );
  click(cancelDelete);
  await waitFor(() => !document.querySelector('.ant-modal'), '取消批量删除关闭确认框');

  click(button('清空选择'));
  await waitFor(() => !bulkBar(), '重置跨页测试选择');
  clickRowCheckbox(0);
  const page2 = [...document.querySelectorAll('.ant-pagination-item')].find(
    (el) => el.textContent?.trim() === '2',
  );
  click(page2?.querySelector('a') ?? page2);
  await waitFor(() => rows().length === 5, '翻到第 2 页');
  clickRowCheckbox(0);
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 2 项'), '跨页保留 2 项选择');
  assert(true, '跨页选择保留策略生效');

  const input = document.querySelector('input[aria-label="搜索文件名或备注"]');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, '选择测试');
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(50);
  input.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
  );
  await waitFor(() => !bulkBar(), '筛选变化清空选择');
  assert(true, '筛选变化后清空旧选择，避免跨结果集误操作');

  root.unmount();
  root = undefined;
  await login(userB);
  renderPage();
  await waitFor(() => rows().length === 20, '超管首页 20 行渲染');
  clickRowCheckbox(0);
  clickRowCheckbox(1);
  clickRowCheckbox(2);
  await waitFor(() => bulkBar()?.textContent?.includes('已选择 3 项'), '超管选中 3 项');
  assert(bulkDeleteButton()?.disabled === false, '超管选择含他人资源时批量删除可用');

  console.log(
    `T-8.7 多选与批量选择状态探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-24 / FR-55）'}`,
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
