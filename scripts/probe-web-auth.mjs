#!/usr/bin/env node
/**
 * T-3.4 前端会话状态 / 路由守卫 / Layout 登出入口渲染探针（FR-02）
 *
 * 用 jsdom + Vite SSR 模块加载真实 React 组件，模拟 fetch 响应：
 * - 未登录访问 /resources、/resources/:id/preview、/admin/audit-logs 均跳登录页
 * - 已登录显示用户名、角色标签与登出按钮；点击登出调用 POST /api/auth/logout 并跳登录
 * - 已在登录页时 401 不重复触发整页跳转（防循环）
 *
 * 用法：`node scripts/probe-web-auth.mjs`
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPdfjsNodePolyfills } from './probe-dom-polyfills.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:5173/resources',
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: window.navigator,
});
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

let assignCalls = 0;
const fakeLocation = {
  pathname: '/resources',
  search: '',
  assign(target) {
    assignCalls += 1;
    const url = new URL(target, 'http://127.0.0.1:5173');
    this.pathname = url.pathname;
    this.search = url.search;
  },
};
globalThis.location = fakeLocation;

let loggedIn = false;
const calls = [];
globalThis.fetch = async (path) => {
  const url = typeof path === 'string' ? path : String(path);
  calls.push(url);
  if (url.includes('/api/auth/csrf')) {
    return new Response(
      JSON.stringify({ code: 0, message: 'ok', data: { csrfToken: 'a'.repeat(40) } }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  }
  if (url.includes('/api/auth/logout')) {
    return new Response(JSON.stringify({ code: 0, message: 'ok', data: { loggedOut: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.includes('/api/auth/me')) {
    if (loggedIn) {
      return new Response(
        JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            user: {
              id: 'probe-user',
              username: 'probe_admin',
              role: 'SUPER_ADMIN',
              mustChangePassword: false,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ code: 401, message: '未登录', data: null }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ code: 404, message: 'not found', data: null }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });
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
  const tick = () => new Promise((r) => setTimeout(r, 20));
  async function renderApp(initialEntry) {
    const container = document.getElementById('root');
    root = createRoot(container);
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

  // 1. 未登录访问受保护路由 -> 跳登录页并保留 redirect
  for (const path of ['/resources', '/resources/abc/preview', '/admin/audit-logs', '/unknown']) {
    loggedIn = false;
    assignCalls = 0;
    await renderApp(path);
    assert(
      currentPath.startsWith('/login?redirect=') && currentPath.includes(encodeURIComponent(path)),
      `未登录访问 ${path} 跳登录页并携带 redirect`,
    );
    root.unmount();
    root = undefined;
  }

  // 2. 已在登录页时 401 不重复整页跳转
  loggedIn = false;
  assignCalls = 0;
  fakeLocation.pathname = '/login';
  fakeLocation.search = '';
  await renderApp('/login');
  assert(assignCalls === 0, '登录页初始化 /auth/me 401 不触发重复跳转');
  root.unmount();
  root = undefined;

  // 3. 已登录渲染用户名、角色与登出按钮
  loggedIn = true;
  fakeLocation.pathname = '/resources';
  fakeLocation.search = '';
  await renderApp('/resources');
  const text = document.getElementById('root').textContent ?? '';
  const logoutButton = [...document.querySelectorAll('button')].find(
    (b) => (b.textContent ?? '').trim() === '登出',
  );
  assert(
    currentPath === '/resources' &&
      text.includes('probe_admin') &&
      text.includes('超级管理员') &&
      !!logoutButton,
    '已登录显示用户名、角色标签与登出按钮',
  );

  // 4. 点击登出 -> 调用 POST /api/auth/logout 并跳登录页
  calls.length = 0;
  await act(async () => {
    logoutButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
  });
  await flush();
  assert(
    calls.some((c) => c.includes('/api/auth/logout')) && currentPath === '/login',
    `点击登出调用 /api/auth/logout 并跳转登录页（calls=${JSON.stringify(calls)}, path=${currentPath}）`,
  );
  root.unmount();
  root = undefined;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  if (err?.errors) {
    for (const inner of err.errors) console.error(`  内部错误：${inner?.stack ?? inner}`);
  }
  failures.push('探针执行异常');
} finally {
  await server.close().catch(() => {});
  dom.window.close();
  if (failures.length) {
    console.error(`T-3.4 前端会话探针未通过：${failures.length} 项`);
    process.exit(1);
  }
  console.log('T-3.4 前端会话状态 / 路由守卫 / Layout 探针全部通过（FR-02）');
  process.exit(0);
}
