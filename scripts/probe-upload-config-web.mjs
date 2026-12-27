#!/usr/bin/env node
/**
 * T-4.1 前端 accept 与格式提示同源渲染探针（FR-10 / FR-70）
 *
 * 启动真实后端（3103 默认配置、3104 覆盖配置），读取其真实
 * GET /api/uploads/config 响应，再用 jsdom + Vite SSR 渲染真实
 * UploadConfigProvider / UploadFormatHint 组件：
 * - 已登录时按后端响应生成提示文案与 accept
 * - 配置收窄为 .pdf,.txt 后前端提示与 accept 同步变化
 * - 未登录时不请求上传配置接口
 *
 * 用法：`node scripts/probe-upload-config-web.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
const username = `__probe_upload_web_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';
const children = [];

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

function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: { ...process.env, SERVER_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  children.push(child);
}

async function waitHealthy(port) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务端口 ${port} 未就绪`);
}

async function fetchBackendConfig(port) {
  const base = `http://127.0.0.1:${port}`;
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionCookie = cookieValue(
    loginRes.headers.get('set-cookie'),
    process.env.SESSION_COOKIE_NAME || 'arkiv_session',
  );
  const configRes = await realFetch(`${base}/${apiPrefix}/uploads/config`, {
    headers: {
      Cookie: `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(sessionCookie)}`,
    },
  });
  return (await configRes.json()).data;
}

// ---- jsdom 环境与受控 fetch（返回真实后端配置响应） ----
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

let currentBackendConfig = null;
let loggedIn = false;
const calls = [];
const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

globalThis.fetch = async (path) => {
  const url = typeof path === 'string' ? path : String(path);
  calls.push(url);
  if (url.includes('/api/auth/csrf') || url.includes('/api/auth/me')) {
    if (!loggedIn && url.includes('/api/auth/me')) {
      return jsonResponse({ code: 401, message: '未登录', data: null }, 401);
    }
    return jsonResponse({
      code: 0,
      message: 'ok',
      data: url.includes('/api/auth/csrf')
        ? { csrfToken: 'a'.repeat(40) }
        : {
            user: {
              id: 'probe-user',
              username: 'probe_admin',
              role: 'SUPER_ADMIN',
              mustChangePassword: false,
            },
          },
    });
  }
  if (url.includes('/api/uploads/config')) {
    return jsonResponse({ code: 0, message: 'ok', data: currentBackendConfig });
  }
  return jsonResponse({ code: 404, message: 'not found', data: null }, 404);
};

const { createServer } = await import('vite');
const server = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let connection;
let root;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
  });
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );

  startServer(3103);
  startServer(3104, { UPLOAD_ALLOWED_EXTENSIONS: '.pdf,.txt' });
  await waitHealthy(3103);
  await waitHealthy(3104);
  const defaultConfig = await fetchBackendConfig(3103);
  const narrowedConfig = await fetchBackendConfig(3104);

  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await server.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider, useUploadConfig } = await server.ssrLoadModule(
    '/src/context/UploadConfigContext.tsx',
  );
  const { default: UploadFormatHint } = await server.ssrLoadModule(
    '/src/components/upload/UploadFormatHint.tsx',
  );

  let observed = null;
  function ConfigProbe() {
    observed = useUploadConfig();
    return null;
  }

  const tick = () => new Promise((r) => setTimeout(r, 20));
  async function render(config, isLoggedIn) {
    currentBackendConfig = config;
    loggedIn = isLoggedIn;
    calls.length = 0;
    const container = document.getElementById('root');
    root = createRoot(container);
    await act(async () => {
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
              React.createElement(ConfigProbe),
              React.createElement(UploadFormatHint),
            ),
          ),
        ),
      );
      await tick();
    });
  }

  // 1. 默认配置：前端渲染与后端真实响应同源
  await render(defaultConfig, true);
  const defaultText = document.getElementById('root').textContent ?? '';
  assert(
    calls.some((c) => c.includes('/api/uploads/config')),
    '已登录时前端主动拉取 /api/uploads/config',
  );
  assert(
    defaultText.includes(`支持格式：${defaultConfig.allowedExtensionsHint}`),
    '默认配置下提示文案与后端真实白名单逐字一致',
  );
  assert(
    observed?.config?.accept === defaultConfig.accept &&
      observed?.config?.allowedExtensionsHint === defaultConfig.allowedExtensionsHint,
    '默认配置下前端 accept 与提示来自同一份后端响应',
  );
  assert(
    defaultConfig.accept.includes('.pdf') && defaultConfig.accept.includes('.docx'),
    '默认 accept 包含 PDF 与 Word 常用格式',
  );
  root.unmount();

  // 2. 配置收窄：前后端同时生效
  await render(narrowedConfig, true);
  const narrowedText = document.getElementById('root').textContent ?? '';
  assert(
    narrowedText.includes('支持格式：PDF / TXT') && observed?.config?.accept === '.pdf,.txt',
    '配置收窄后前端提示与 accept 同步变为 PDF / TXT',
  );
  assert(
    !narrowedText.includes('DOCX') && !narrowedConfig.accept.includes('.docx'),
    '移除 .docx 后前端不再提示或接受该格式',
  );
  root.unmount();

  // 3. 未登录不请求上传配置
  await render(narrowedConfig, false);
  assert(!calls.some((c) => c.includes('/api/uploads/config')), '未登录时不请求上传配置接口');
  root.unmount();

  if (failures.length) {
    console.error(`T-4.1 前端白名单渲染探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.1 前端 accept 与格式提示同源渲染探针全部通过（FR-10）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  if (err?.errors)
    for (const inner of err.errors) console.error(`  内部错误：${inner?.stack ?? inner}`);
  process.exitCode = 1;
} finally {
  if (root) root.unmount();
  await server.close().catch(() => {});
  dom.window.close();
  for (const child of children) if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
}
