#!/usr/bin/env node
/**
 * T-3.8 登录页与账号管理页前端交互探针（FR-01/05/06 / §6.6）
 *
 * 用 jsdom + Vite SSR 加载真实 React 组件，mock fetch 模拟后端：
 * - 登录成功写入会话并按改密标记跳转；登录失败显示统一中文提示
 * - 超管列表/创建/停用/启用/重置密码全流程（含二次确认与初始密码仅显示一次）
 * - 删除子管理员：二次确认；目标有资源/上传任务时提示数量并要求再次确认强制删除
 * - 子管理员访问账号管理页显示无权限提示
 *
 * 用法：`node scripts/probe-web-account-management.mjs`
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
  url: 'http://127.0.0.1:5173/login',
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

const now = new Date().toISOString();
let currentUser = null;
const users = [
  {
    id: 'admin',
    username: 'admin',
    role: 'SUPER_ADMIN',
    status: 'ACTIVE',
    mustChangePassword: false,
    lastLoginAt: now,
    createdAt: now,
  },
  {
    id: 'sub_a',
    username: 'sub_a',
    role: 'SUB_ADMIN',
    status: 'ACTIVE',
    mustChangePassword: true,
    lastLoginAt: null,
    createdAt: now,
  },
  {
    id: 'sub_rich',
    username: 'sub_rich',
    role: 'SUB_ADMIN',
    status: 'ACTIVE',
    mustChangePassword: false,
    lastLoginAt: now,
    createdAt: now,
  },
];
const calls = [];

const ok = (data) =>
  new Response(JSON.stringify({ code: 0, message: 'ok', data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
const fail = (status, message) =>
  new Response(JSON.stringify({ code: status, message, data: null }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

globalThis.fetch = async (path, init = {}) => {
  const url = typeof path === 'string' ? path : String(path);
  const method = init.method ?? 'GET';
  calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
  if (url.includes('/api/auth/csrf')) return ok({ csrfToken: 'a'.repeat(40) });
  if (url.includes('/api/auth/login')) {
    const body = JSON.parse(String(init.body ?? '{}'));
    if (body.password !== 'AdminPass#2026') return fail(401, '账号或密码错误');
    currentUser = {
      id: 'admin',
      username: body.username,
      role: 'SUPER_ADMIN',
      mustChangePassword: true,
    };
    return ok({ user: currentUser });
  }
  if (url.includes('/api/auth/me')) {
    return currentUser ? ok({ user: currentUser }) : fail(401, '未登录');
  }
  if (url.includes('/api/admin/users')) {
    if (currentUser?.role !== 'SUPER_ADMIN') return fail(403, '无权访问');
    if (method === 'GET') {
      const params = new URL(url, 'http://127.0.0.1:5173').searchParams;
      const keyword = params.get('keyword') ?? '';
      const status = params.get('status') ?? '';
      const filtered = users.filter(
        (u) => u.username.includes(keyword) && (!status || u.status === status),
      );
      return ok({ items: filtered, total: filtered.length, page: 1, pageSize: 20 });
    }
    if (method === 'POST' && url.endsWith('/api/admin/users')) {
      const body = JSON.parse(String(init.body ?? '{}'));
      const created = {
        id: body.username,
        username: body.username,
        role: 'SUB_ADMIN',
        status: 'ACTIVE',
        mustChangePassword: true,
        lastLoginAt: null,
        createdAt: now,
      };
      users.push(created);
      return ok({ user: created, initialPassword: 'GenPass#2026' });
    }
    if (url.includes('/status')) {
      const id = decodeURIComponent(url.split('/api/admin/users/')[1].split('/status')[0]);
      const body = JSON.parse(String(init.body ?? '{}'));
      const target = users.find((u) => u.id === id);
      if (target) target.status = body.status;
      return ok(target);
    }
    if (url.includes('/reset-password')) {
      const id = decodeURIComponent(url.split('/api/admin/users/')[1].split('/reset-password')[0]);
      const target = users.find((u) => u.id === id);
      if (target) target.mustChangePassword = true;
      return ok({ user: target, initialPassword: 'ResetPass#2026' });
    }
    if (method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/admin/users/')[1].split('?')[0]);
      const target = users.find((u) => u.id === id);
      if (!target) return fail(404, '账号不存在');
      if (target.role === 'SUPER_ADMIN') return fail(403, '不能删除超级管理员账号');
      const force = new URL(url, 'http://127.0.0.1:5173').searchParams.get('force') === 'true';
      const hasData = target.id === 'sub_rich';
      if (hasData && !force) {
        return new Response(
          JSON.stringify({
            code: 409,
            message: '该子管理员名下有 1 个资源、1 个未完成上传任务，确认后可强制删除',
            data: { requiresForce: true, resourceCount: 1, uploadTaskCount: 1 },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      users.splice(users.indexOf(target), 1);
      return ok({
        deleted: true,
        user: { id: target.id, username: target.username },
        resourceCount: hasData ? 1 : 0,
        uploadTaskCount: hasData ? 1 : 0,
        forced: hasData && force,
      });
    }
  }
  return fail(404, '未找到');
};

const { createServer } = await import('vite');
const server = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

const tick = () => new Promise((r) => setTimeout(r, 30));
const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;

function fillInput(container, placeholder, value) {
  const input = [...container.querySelectorAll('input')].find(
    (el) => el.getAttribute('placeholder') === placeholder,
  );
  if (!input) throw new Error(`未找到输入框：${placeholder}`);
  setter.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function findButton(label, container = document) {
  const normalize = (value) => (value ?? '').replace(/\s+/g, '');
  const found = [...container.querySelectorAll('button')].find(
    (b) => normalize(b.textContent) === normalize(label) && !b.disabled,
  );
  if (!found) {
    const all = [...container.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim());
    throw new Error(`未找到可用按钮「${label}」，当前按钮：${JSON.stringify(all)}`);
  }
  return found;
}

let root;
let currentPath = '';
try {
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, useLocation } = await import('react-router-dom');
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');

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
  const click = async (button) => {
    await act(async () => {
      button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await tick();
    });
    await flush();
  };

  // 1. 登录失败提示
  await renderApp('/login');
  await act(async () => {
    fillInput(document.getElementById('root'), '请输入账号', 'admin');
    fillInput(document.getElementById('root'), '请输入密码', 'WrongPass#2026');
    await tick();
  });
  await click(findButton('登录'));
  assert(
    (document.getElementById('root').textContent ?? '').includes('账号或密码错误'),
    `登录失败显示统一中文错误提示（path=${currentPath}, text=${(document.getElementById('root').textContent ?? '').slice(0, 160)}, calls=${JSON.stringify(calls)}）`,
  );
  root.unmount();
  root = undefined;

  // 2. 登录成功 + 改密标记跳转
  await renderApp('/login');
  await act(async () => {
    fillInput(document.getElementById('root'), '请输入账号', 'admin');
    fillInput(document.getElementById('root'), '请输入密码', 'AdminPass#2026');
    await tick();
  });
  await click(findButton('登录'));
  assert(
    currentPath === '/change-password' && calls.some((c) => c.url.includes('/api/auth/login')),
    `登录成功写入会话并跳转改密引导页（path=${currentPath}, calls=${JSON.stringify(calls)}）`,
  );
  root.unmount();
  root = undefined;

  // 3. 超管账号管理：列表
  await renderApp('/admin/users');
  let text = document.getElementById('root').textContent ?? '';
  assert(
    currentPath === '/admin/users' &&
      text.includes('子管理员管理') &&
      text.includes('admin') &&
      text.includes('sub_a'),
    '超管账号管理页渲染列表',
  );
  await act(async () => {
    fillInput(document.getElementById('root'), '搜索账号', 'not_exist_user');
    await tick();
  });
  await flush();
  assert(
    (document.getElementById('root').textContent ?? '').includes(
      '暂无符合条件的账号，可调整筛选条件或新建子管理员',
    ),
    '筛选无结果时显示可操作的空状态提示',
  );
  await act(async () => {
    fillInput(document.getElementById('root'), '搜索账号', '');
    await tick();
  });
  await flush();

  // 4. 新建子管理员
  await click(findButton('新建子管理员'));
  await act(async () => {
    fillInput(document.body, '3～64 位字母、数字、下划线、点或连字符', 'sub_b');
    await tick();
  });
  await click(findButton('创建'));
  text = document.getElementById('root').textContent ?? '';
  assert(
    calls.some(
      (c) =>
        c.method === 'POST' && c.url.endsWith('/api/admin/users') && c.body?.username === 'sub_b',
    ) &&
      text.includes('GenPass#2026') &&
      text.includes('sub_b'),
    '界面创建子管理员并显示仅一次初始密码',
  );

  // 5. 停用二次确认
  await click(findButton('停用'));
  assert((document.body.textContent ?? '').includes('确认停用账号'), '停用弹出二次确认');
  await click(findButton('确认停用'));
  assert(
    calls.some(
      (c) =>
        c.method === 'PATCH' &&
        c.url.includes('/api/admin/users/sub_a/status') &&
        c.body?.status === 'DISABLED',
    ),
    '停用确认后调用状态接口',
  );

  // 6. 重置密码二次确认
  await click(findButton('重置密码'));
  assert((document.body.textContent ?? '').includes('确认重置'), '重置密码弹出二次确认');
  await click(findButton('确认重置'));
  text = document.getElementById('root').textContent ?? '';
  assert(
    calls.some(
      (c) => c.method === 'POST' && c.url.includes('/api/admin/users/sub_a/reset-password'),
    ) && text.includes('ResetPass#2026'),
    '重置密码确认后调用重置接口并显示新初始密码',
  );
  // 7. 删除子管理员：空账号一次确认；有资源/任务时二次确认强制删除
  const findDeleteButton = (username) => {
    const row = [...document.querySelectorAll('tr')].find((tr) =>
      (tr.textContent ?? '').includes(username),
    );
    if (!row) throw new Error(`未找到账号行：${username}`);
    const button = [...row.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').replace(/\s+/g, '') === '删除',
    );
    if (!button) throw new Error(`未找到「删除」按钮：${username}`);
    return button;
  };
  await click(findDeleteButton('sub_b'));
  assert(
    (document.body.textContent ?? '').includes('确认删除账号') &&
      (document.body.textContent ?? '').includes('sub_b'),
    '删除空账号弹出二次确认并展示目标账号',
  );
  const hasAccountCell = (username) =>
    [...document.querySelectorAll('td')].some((td) => (td.textContent ?? '').trim() === username);
  await click(findButton('确认删除'));
  assert(
    calls.some(
      (c) =>
        c.method === 'DELETE' &&
        c.url.endsWith('/api/admin/users/sub_b') &&
        !c.url.includes('force=true'),
    ) &&
      !hasAccountCell('sub_b') &&
      (document.getElementById('root').textContent ?? '').includes('已删除子管理员'),
    '确认删除空账号后调用 DELETE 接口并刷新列表',
  );
  await click(findDeleteButton('sub_rich'));
  await click(findButton('确认删除'));
  text = document.body.textContent ?? '';
  assert(
    text.includes('强制删除账号') &&
      text.includes('1 个资源') &&
      text.includes('1 个未完成上传任务') &&
      text.includes('强制删除'),
    '目标有资源/上传任务时弹出强制删除确认并展示数量明细',
  );
  await click(findButton('强制删除'));
  text = document.getElementById('root').textContent ?? '';
  assert(
    calls.some(
      (c) => c.method === 'DELETE' && c.url.includes('/api/admin/users/sub_rich?force=true'),
    ) &&
      text.includes('已强制删除子管理员') &&
      !hasAccountCell('sub_rich'),
    '确认强制删除后调用 force=true 接口并刷新列表与成功提示',
  );
  root.unmount();
  root = undefined;

  // 8. 子管理员访问账号管理页显示无权限
  currentUser = { id: 'sub_a', username: 'sub_a', role: 'SUB_ADMIN', mustChangePassword: true };
  await renderApp('/admin/users');
  assert(
    (document.getElementById('root').textContent ?? '').includes('无权限访问账号管理'),
    '子管理员访问账号管理页显示无权限提示',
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
    console.error(`T-3.8 前端账号管理探针未通过：${failures.length} 项`);
    process.exit(1);
  }
  console.log('T-3.8 登录页与账号管理页探针全部通过（FR-01/05/06）');
  process.exit(0);
}
