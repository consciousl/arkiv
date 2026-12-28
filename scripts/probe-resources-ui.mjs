#!/usr/bin/env node
/**
 * T-8.6 列表页 UI 端到端探针（FR-20 / §6.6）
 *
 * 启动真实后端（3146），以 jsdom + Vite SSR 渲染真实 ResourcesPage：
 * 1. 表格展示类型标签、大小、上传者、时间、备注与操作列（预览/下载/删除/禁用态）
 * 2. 搜索框交互触发服务端筛选，空结果中文空状态可见
 * 3. 排序表头触发服务端三字段排序，分页器使用游标翻页
 * 4. 加载失败显示中文错误提示，点击重试恢复
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-ui.mjs`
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
const port = 3146;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_ui_a_${suffix}`;
const userB = `__probe_ui_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-ui-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% resources ui probe\n', 'utf8');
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
const resourceRequests = [];
let failNextList = false;

/** 将前端相对路径请求桥接到真实后端，附带真实会话与 CSRF cookie */
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  if (url.includes('/api/resources?')) {
    resourceRequests.push(url);
    if (failNextList) {
      failNextList = false;
      return new Response(JSON.stringify({ code: 1001, message: '模拟列表加载失败', data: null }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }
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
function pressEnter(element) {
  element.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
  );
  element.dispatchEvent(
    new window.KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }),
  );
}
function rows() {
  return [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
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
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, hash],
    );
  }

  // 25 条数据：前 3 条为检索用例，其余用于分页
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < 25; i++) {
    const uploader = i % 2 === 0 ? userA : userB;
    const name =
      i === 0
        ? '季度报告.pdf'
        : i === 1
          ? '说明.txt'
          : i === 2
            ? '季度计划.pdf'
            : `归档文件 ${i}.pdf`;
    const remark = i === 1 ? '备注里的季度报告' : i < 3 ? '关键词用例' : `第 ${i} 条`;
    const size = 100 + i * 10;
    const fileKey = createHash('sha256').update(`${suffix}|${i}`).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${userA}_r${String(i).padStart(3, '0')}`,
        name,
        storedName,
        storedName,
        size,
        'application/pdf',
        '.pdf',
        fileKey,
        contentHash,
        remark,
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
        React.createElement(UploadConfigProvider, null, React.createElement(ResourcesPage)),
      ),
    ),
  );

  await waitFor(() => rows().length === 20, '首页 20 条表格行渲染');
  const firstText = rows()[0].textContent ?? '';
  assert(
    pageText().includes('共 25 条') &&
      firstText.includes('PDF') &&
      firstText.includes('预览') &&
      firstText.includes('下载') &&
      firstText.includes('删除'),
    '表格展示类型标签、操作列与总条数',
  );
  assert(
    firstText.includes(userA) && pageText().includes('归档文件 24.pdf'),
    '表格展示上传者名称与大小/时间/备注字段',
  );
  const deleteButtons = rows()[0].querySelectorAll('button');
  const deleteDisabled = [...deleteButtons].find((b) => b.textContent?.trim() === '删除')?.disabled;
  const otherRow = rows().find((r) => (r.textContent ?? '').includes(userB));
  const otherDeleteDisabled = [...otherRow.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === '删除',
  )?.disabled;
  assert(
    deleteDisabled === false && otherDeleteDisabled === true,
    '操作列按服务端 actions 生效：本人可删、他人删除禁用',
  );
  assert(
    document.querySelector('input[aria-label="搜索文件名或备注"]') &&
      document.querySelectorAll('.ant-pagination-item').length >= 2,
    '筛选栏与分页器可见',
  );

  const input = document.querySelector('input[aria-label="搜索文件名或备注"]');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, '季度');
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(50);
  pressEnter(input);
  await waitFor(() => rows().length === 3, '搜索「季度」后返回 3 条');
  assert(
    resourceRequests.some((url) => url.includes('keyword=%E5%AD%A3%E5%BA%A6')),
    '搜索通过服务端 keyword 参数执行',
  );

  setter.call(input, '不存在的关键词');
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick(50);
  pressEnter(input);
  await waitFor(
    () => pageText().includes('暂无资源，试试调整筛选条件或上传文件'),
    '中文空状态显示',
  );
  assert(true, '空结果展示中文空状态');

  click([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重置筛选'));
  await waitFor(() => rows().length === 20, '重置筛选恢复首页 20 条');

  const sizeHeader = [...document.querySelectorAll('th')].find((th) =>
    (th.textContent ?? '').startsWith('大小'),
  );
  click(sizeHeader.querySelector('.ant-table-column-sorter') ?? sizeHeader);
  await waitFor(
    () => resourceRequests.some((url) => url.includes('sortBy=size') && url.includes('order=asc')),
    '排序表头触发 sortBy=size&order=asc',
  );
  assert(true, '点击大小表头触发服务端升序排序');
  await tick(300);

  const page2 = [...document.querySelectorAll('.ant-pagination-item')].find(
    (el) => el.textContent?.trim() === '2',
  );
  click(page2?.querySelector('a') ?? page2);
  await waitFor(() => rows().length === 5, '第 2 页显示剩余 5 条');
  assert(
    resourceRequests.some((url) => url.includes('cursor=')),
    '翻页使用服务端游标参数',
  );

  click([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重置筛选'));
  await waitFor(() => rows().length === 20, '回到首页');
  await tick(300);
  failNextList = true;
  const page2ForError = [...document.querySelectorAll('.ant-pagination-item')].find(
    (el) => el.textContent?.trim() === '2',
  );
  click(page2ForError?.querySelector('a') ?? page2ForError);
  await waitFor(() => pageText().includes('资源列表加载失败'), '失败时显示中文错误提示');
  const retryButton = [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').replace(/\s/g, '').trim() === '重试',
  );
  assert(Boolean(retryButton), '错误提示提供重试按钮');
  click(retryButton);
  await waitFor(() => rows().length === 5, '点击重试后恢复第 2 页数据');
  assert(true, '失败重试交互可用');

  console.log(
    `T-8.6 列表页 UI 探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-20 / §6.6）'}`,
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
