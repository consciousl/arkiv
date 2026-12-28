#!/usr/bin/env node
/**
 * T-3.5 初始密码改密引导探针（FR-04 / §10 🔶 取舍）
 *
 * 覆盖：
 * - seed 账号 must_change_password=1（只读查库）
 * - mustChangePassword=true 时持续可见提示与引导按钮，且不阻断其他页面
 * - 点击「立即修改」跳转 /change-password
 * - mustChangePassword=false（改密成功后清标记）时提示消失
 *
 * 用法：`node scripts/probe-change-notice.mjs`
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPdfjsNodePolyfills } from './probe-dom-polyfills.mjs';
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });
const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}

// 1. 只读验证 seed 账号的初始改密标记
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const seedUsername = process.env.ADMIN_INITIAL_USERNAME || defaults.admin.initialUsername;
let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    allowPublicKeyRetrieval: true,
  });
  const [rows] = await connection.query(
    'SELECT username, role, status, must_change_password FROM users WHERE username = ?',
    [seedUsername],
  );
  assert(
    rows.length === 1 &&
      rows[0].role === 'SUPER_ADMIN' &&
      rows[0].status === 'ACTIVE' &&
      rows[0].must_change_password === 1,
    `seed 账号 ${seedUsername} 的 must_change_password=1`,
  );
} catch (err) {
  console.error(`只读查库异常：${err.message}`);
  failures.push('只读查库异常');
} finally {
  await connection?.end().catch(() => {});
}

// 2. 前端真实组件渲染探针
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:5173/resources',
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
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
installPdfjsNodePolyfills(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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

let mustChangePassword = true;
globalThis.fetch = async (path) => {
  const url = typeof path === 'string' ? path : String(path);
  const json = (data, status = 200) =>
    new Response(JSON.stringify({ code: status === 200 ? 0 : status, message: 'ok', data }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  if (url.includes('/api/auth/csrf')) return json({ csrfToken: 'a'.repeat(40) });
  if (url.includes('/api/auth/me')) {
    return json({
      user: {
        id: 'probe-seed',
        username: seedUsername,
        role: 'SUPER_ADMIN',
        mustChangePassword,
      },
    });
  }
  return json(null, 404);
};

const { createServer } = await import('vite');
const server = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let root;
const tick = () => new Promise((r) => setTimeout(r, 20));
try {
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, useLocation } = await import('react-router-dom');
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');

  let currentPath = '';
  function LocationProbe() {
    currentPath = useLocation().pathname + useLocation().search;
    return null;
  }
  async function renderApp(initialEntry) {
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          MemoryRouter,
          { initialEntries: [initialEntry] },
          React.createElement(LocationProbe),
          React.createElement(App),
        ),
      );
      await tick();
    });
  }
  const flush = () =>
    act(async () => {
      await tick();
    });

  mustChangePassword = true;
  await renderApp('/resources');
  let text = document.getElementById('root').textContent ?? '';
  const noticeButton = [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').trim() === '立即修改',
  );
  assert(
    currentPath === '/resources' &&
      text.includes('当前账号仍在使用初始密码') &&
      !!noticeButton &&
      text.includes('资源列表'),
    '初始密码账号显示持续可见改密提示与引导按钮，且不阻断资源列表页',
  );

  await act(async () => {
    noticeButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
  });
  await flush();
  text = document.getElementById('root').textContent ?? '';
  assert(
    currentPath === '/change-password' && text.includes('修改密码'),
    '点击「立即修改」跳转改密页',
  );
  root.unmount();
  root = undefined;

  // 模拟改密成功后 refresh 清标记：mustChangePassword=false
  mustChangePassword = false;
  await renderApp('/resources');
  text = document.getElementById('root').textContent ?? '';
  assert(
    currentPath === '/resources' && !text.includes('当前账号仍在使用初始密码'),
    '改密成功清标记后不再显示改密引导',
  );
  root.unmount();
  root = undefined;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  if (err?.errors)
    for (const inner of err.errors) console.error(`  内部错误：${inner?.stack ?? inner}`);
  failures.push('探针执行异常');
} finally {
  await server.close().catch(() => {});
  dom.window.close();
  if (failures.length) {
    console.error(`T-3.5 改密引导探针未通过：${failures.length} 项`);
    process.exit(1);
  }
  console.log('T-3.5 初始密码改密引导探针全部通过（FR-04）');
  process.exit(0);
}
