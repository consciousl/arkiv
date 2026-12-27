#!/usr/bin/env node
/**
 * T-4.2 上传路径判定（直传 / 分片）前后端同源探针（FR-12 / §5.1）
 *
 * 覆盖：
 * - 默认配置：19MB/20MB 直传、21MB 分片（5 片 × 5MB）、2GB 分片、2GB+1 拒绝并提示具体上限
 * - 覆盖配置（50MB 上限 / 10MB 阈值 / 2MB 分片）：前后端同步变化
 * - 前端 useUploadConfig().decide 与服务端 UploadConfigService.resolveStrategy 决策逐项一致
 * - 前端 UploadStrategyHint 展示后端下发的阈值与上限
 *
 * 用法：`node scripts/probe-upload-strategy.mjs`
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
const MB = 1024 * 1024;
const GB = 1024 * MB;
const username = `__probe_strategy_${Date.now()}_${process.pid}`;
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

// ---- jsdom 环境与受控 fetch（注入真实后端配置响应） ----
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
const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
globalThis.fetch = async (path) => {
  const url = typeof path === 'string' ? path : String(path);
  if (url.includes('/api/auth/csrf')) {
    return jsonResponse({ code: 0, message: 'ok', data: { csrfToken: 'a'.repeat(40) } });
  }
  if (url.includes('/api/auth/me')) {
    return jsonResponse({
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
let savedEnv = null;
try {
  const { AppConfigService } = await import('../apps/server/dist/config/config.service.js');
  const { loadAppConfig } = await import('../apps/server/dist/config/config-loader.js');
  const { FileSafetyService } = await import('../apps/server/dist/common/security/file-safety.js');
  const { UploadConfigService } =
    await import('../apps/server/dist/modules/uploads/upload-config.service.js');
  const { resolveUploadStrategy, formatBytes } = await import('../packages/shared/dist/index.js');

  const serviceOf = () =>
    new UploadConfigService(
      AppConfigService.fromConfig(loadAppConfig()),
      new FileSafetyService(AppConfigService.fromConfig(loadAppConfig())),
    );

  // 1. 默认配置服务端判定
  const defaultService = serviceOf();
  const d19 = defaultService.resolveStrategy(19 * MB);
  const d20 = defaultService.resolveStrategy(20 * MB);
  const d21 = defaultService.resolveStrategy(21 * MB);
  const d2g = defaultService.resolveStrategy(2 * GB);
  const dOver = defaultService.resolveStrategy(2 * GB + 1);
  const dEmpty = defaultService.resolveStrategy(0);

  assert(d19.strategy === 'direct', '19 MB → 直传');
  assert(d20.strategy === 'direct', '20 MB 边界（≤ 阈值）→ 直传');
  assert(
    d21.strategy === 'chunked' && d21.chunkSizeBytes === 5 * MB && d21.totalChunks === 5,
    '21 MB → 分片（5 片 × 5 MB）',
  );
  assert(d2g.strategy === 'chunked' && d2g.totalChunks === 410, '2 GB → 分片（410 片）');
  assert(
    dOver.strategy === 'rejected' &&
      dOver.reason === 'FILE_TOO_LARGE' &&
      dOver.message.includes('2 GB') &&
      dOver.message.includes('2147483648 字节'),
    `2 GB + 1 → 拒绝且提示具体上限（${dOver.message}）`,
  );
  assert(dEmpty.strategy === 'rejected' && dEmpty.reason === 'INVALID_SIZE', '空文件 → 明确拒绝');

  // 2. 覆盖配置 + 真实服务下发 + 前端同源判定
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

  startServer(3105, {
    UPLOAD_MAX_FILE_SIZE_BYTES: String(50 * MB),
    UPLOAD_CHUNK_THRESHOLD_BYTES: String(10 * MB),
    UPLOAD_CHUNK_SIZE_BYTES: String(2 * MB),
  });
  await waitHealthy(3105);
  const backendConfig = await fetchBackendConfig(3105);
  assert(
    backendConfig.maxFileSizeBytes === 50 * MB &&
      backendConfig.chunkThresholdBytes === 10 * MB &&
      backendConfig.chunkSizeBytes === 2 * MB,
    'GET /api/uploads/config 下发覆盖后的上限/阈值/分片大小',
  );

  savedEnv = {
    UPLOAD_MAX_FILE_SIZE_BYTES: process.env.UPLOAD_MAX_FILE_SIZE_BYTES,
    UPLOAD_CHUNK_THRESHOLD_BYTES: process.env.UPLOAD_CHUNK_THRESHOLD_BYTES,
    UPLOAD_CHUNK_SIZE_BYTES: process.env.UPLOAD_CHUNK_SIZE_BYTES,
  };
  process.env.UPLOAD_MAX_FILE_SIZE_BYTES = String(50 * MB);
  process.env.UPLOAD_CHUNK_THRESHOLD_BYTES = String(10 * MB);
  process.env.UPLOAD_CHUNK_SIZE_BYTES = String(2 * MB);
  const overriddenService = serviceOf();
  const policyFromBackend = {
    maxFileSizeBytes: backendConfig.maxFileSizeBytes,
    chunkThresholdBytes: backendConfig.chunkThresholdBytes,
    chunkSizeBytes: backendConfig.chunkSizeBytes,
  };

  const cases = [
    [9 * MB, 'direct'],
    [10 * MB, 'direct'],
    [12 * MB, 'chunked'],
    [50 * MB, 'chunked'],
    [50 * MB + 1, 'rejected'],
  ];
  for (const [size, expected] of cases) {
    const serverDecision = overriddenService.resolveStrategy(size);
    const frontDecision = resolveUploadStrategy(size, policyFromBackend);
    assert(
      serverDecision.strategy === expected &&
        frontDecision.strategy === expected &&
        serverDecision.totalChunks === frontDecision.totalChunks &&
        serverDecision.message === frontDecision.message,
      `${formatBytes(size)} 前后端判定一致且为 ${expected}`,
    );
  }
  const rejected50 = overriddenService.resolveStrategy(50 * MB + 1);
  assert(
    rejected50.message.includes('50 MB'),
    `超限提示包含覆盖后的具体上限 50 MB（${rejected50.message}）`,
  );

  // 3. 前端真实组件渲染：策略提示与 decide 均来自后端配置
  const React = await import('react');
  const { act } = React;
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await server.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider, useUploadConfig } = await server.ssrLoadModule(
    '/src/context/UploadConfigContext.tsx',
  );
  const { default: UploadStrategyHint } = await server.ssrLoadModule(
    '/src/components/upload/UploadStrategyHint.tsx',
  );

  let observed = null;
  function StrategyProbe() {
    observed = useUploadConfig();
    return null;
  }
  currentBackendConfig = backendConfig;
  root = createRoot(document.getElementById('root'));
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
            React.createElement(StrategyProbe),
            React.createElement(UploadStrategyHint),
          ),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const text = document.getElementById('root').textContent ?? '';
  assert(
    text.includes('单文件 ≤ 10 MB 直传') &&
      text.includes('每片 2 MB') &&
      text.includes('单文件上限 50 MB'),
    `前端策略提示展示覆盖后的阈值与上限（${text}）`,
  );
  assert(
    observed.decide(12 * MB).strategy === 'chunked' &&
      observed.decide(12 * MB).totalChunks === 6 &&
      observed.decide(50 * MB + 1).message.includes('50 MB'),
    '前端 useUploadConfig().decide 与后端判定逐项一致',
  );
  root.unmount();
  root = undefined;

  if (failures.length) {
    console.error(`T-4.2 上传路径判定探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.2 上传路径判定前后端同源探针全部通过（FR-12 / §5.1）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  if (err?.errors)
    for (const inner of err.errors) console.error(`  内部错误：${inner?.stack ?? inner}`);
  process.exitCode = 1;
} finally {
  if (savedEnv) {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
