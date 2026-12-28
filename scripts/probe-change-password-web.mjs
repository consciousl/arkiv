#!/usr/bin/env node
/**
 * T-3.6 改密表单前端交互探针（FR-06 / §6.2 二次确认 / T-3.5 联动）
 *
 * 用 jsdom + Vite SSR 加载真实 React 组件：
 * - 填写原密码/新密码/确认新密码，点击「修改密码」触发二次确认弹窗
 * - 点击「确认修改」调用 POST /api/auth/change-password
 * - 成功后 refresh 清 mustChangePassword，改密引导提示消失
 *
 * 用法：`node scripts/probe-change-password-web.mjs`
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
  url: 'http://127.0.0.1:5173/change-password',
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
let changePayload = null;
globalThis.fetch = async (path, init = {}) => {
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
        username: 'admin',
        role: 'SUPER_ADMIN',
        mustChangePassword,
      },
    });
  }
  if (url.includes('/api/auth/change-password')) {
    changePayload = JSON.parse(String(init.body ?? '{}'));
    mustChangePassword = false;
    return json({ changed: true });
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

const tick = () => new Promise((r) => setTimeout(r, 30));
let root;
try {
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { default: App } = await server.ssrLoadModule('/src/App.tsx');

  root = createRoot(document.getElementById('root'));
  await act(async () => {
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/change-password'] },
        React.createElement(App),
      ),
    );
    await tick();
  });

  const page = document.getElementById('root');
  const initialText = page.textContent ?? '';
  assert(
    initialText.includes('当前账号仍在使用初始密码') && initialText.includes('修改密码'),
    '初始密码账号进入改密页，引导提示可见',
  );

  const inputs = [...page.querySelectorAll('input[type="password"]')];
  assert(inputs.length === 3, '表单包含原密码/新密码/确认新密码三个输入');
  const values = ['InitialPass#2026', 'RenewedPass#2026', 'RenewedPass#2026'];
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    inputs.forEach((input, index) => {
      setter.call(input, values[index]);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await tick();
  });

  const findButton = (label) =>
    [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === label);
  await act(async () => {
    findButton('修改密码').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
  });
  assert(
    (document.body.textContent ?? '').includes('确认修改密码？'),
    '点击「修改密码」弹出敏感操作二次确认',
  );

  await act(async () => {
    findButton('确认修改').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
  });
  await act(async () => {
    await tick();
  });
  const finalText = document.getElementById('root').textContent ?? '';
  assert(
    changePayload?.oldPassword === values[0] &&
      changePayload?.newPassword === values[1] &&
      changePayload?.confirmPassword === values[2],
    '确认后调用 /api/auth/change-password 并携带三个密码字段',
  );
  assert(
    finalText.includes('密码已修改，其他设备的登录会话已失效。') &&
      !finalText.includes('当前账号仍在使用初始密码'),
    '改密成功后 refresh 清标记，改密引导消失',
  );
  root.unmount();
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  if (err?.errors)
    for (const inner of err.errors) console.error(`  内部错误：${inner?.stack ?? inner}`);
  failures.push('探针执行异常');
} finally {
  await server.close().catch(() => {});
  dom.window.close();
  if (failures.length) {
    console.error(`T-3.6 前端改密表单探针未通过：${failures.length} 项`);
    process.exit(1);
  }
  console.log('T-3.6 前端改密表单探针全部通过（FR-06 / T-3.5 联动）');
  process.exit(0);
}
