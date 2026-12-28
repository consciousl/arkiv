#!/usr/bin/env node
/**
 * T-13.3 防伪装类型 / 路径穿越 / XSS / CSRF 组合回归探针（§6.2 / FR-14）
 *
 * 启动真实后端（3177），使用独立存储目录，覆盖：
 * 1. 伪装 MIME / magic number 不符 / 脚本内容 / 非白名单扩展名 / 声明 MIME 不匹配全部被拒
 * 2. 路径穿越文件名（../、..\\、绝对路径、子目录）被拒绝或安全规范化，不产生越界文件与脏记录
 * 3. 文件名与备注含 <script>/<img onerror>：上传后仅作纯文本元数据存储，列表 JSON 为数据；
 *    jsdom 真实渲染资源列表页无脚本执行、无注入元素、无事件属性，页面按字面文本展示；
 *    Markdown 渲染消毒与 escapeHtml 不残留脚本/事件属性/javascript: 链接
 * 4. 跨站伪造删除（跨 Origin / 跨 Referer / 缺 token / token 不匹配 / 批量删除 / 跨站直传）全部 403，
 *    DB 与磁盘零变更；同源同 token 的正常删除成功（链路自证）
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-attack-regression.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
const csrfCookieName = rawConfig.security?.csrfCookieName || 'arkiv_csrf';
const csrfHeaderName = rawConfig.security?.csrfHeaderName || 'X-CSRF-Token';
const port = 3177;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_attack_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-attack-regression-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const pngBytes = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('probe-png-body'),
]);
const pdfBytes = Buffer.from('%PDF-1.4\n% probe pdf\n', 'utf8');
const txtBytes = Buffer.from('hello arkiv plain text\n', 'utf8');
const xssRemark =
  '<script>window.__arkiv_xss__=1</script><img src=x onerror=window.__arkiv_xss__=2>';
const xssFilename = 'xss<img src=x onerror=window.__arkiv_xss__=1>.txt';
const uuidStoredName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;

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
function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}
function looksSensitive(text) {
  return (
    /E:\\workspace|E:\/workspace/i.test(text) ||
    /node_modules/.test(text) ||
    /PrismaClient|Invalid `prisma/i.test(text) ||
    /\n\s+at\s+\S+\(/.test(text) ||
    /SELECT\s+.+\s+FROM\s+/i.test(text)
  );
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
const childClosed = new Promise((resolve) => child.once('exit', resolve));

// jsdom 环境（供资源列表页真实渲染）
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
/** 将前端相对路径请求桥接到真实后端，附带真实会话与 CSRF cookie */
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : String(input);
  if (!url.startsWith('/api/')) return realFetch(input, init);
  const headers = new Headers(init.headers);
  if (sessionCookieHeader) headers.set('Cookie', `${sessionCookieHeader}; ${csrfCookieHeader}`);
  return realFetch(`${base}${url}`, { ...init, headers });
};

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
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, await bcrypt.hash(password, 8)],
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
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(healthy, '后端启动并健康检查通过');

  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfSetCookie = csrfRes.headers.get('set-cookie') ?? '';
  csrfCookieHeader = csrfSetCookie.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: csrfToken,
      Cookie: csrfCookieHeader,
      Origin: base,
    },
    body: JSON.stringify({ username, password }),
  });
  const loginSetCookie = loginRes.headers.get('set-cookie') ?? '';
  sessionCookieHeader = `${sessionCookieName}=${encodeURIComponent(
    cookieValue(loginSetCookie, sessionCookieName),
  )}`;
  dom.cookieJar.setCookieSync(`${csrfCookieHeader}; Path=/`, base);
  dom.cookieJar.setCookieSync(`${sessionCookieHeader}; Path=/`, base);
  assert(
    loginRes.ok &&
      /HttpOnly/i.test(loginSetCookie) &&
      /SameSite=(Strict|Lax)/i.test(loginSetCookie) &&
      csrfSetCookie.startsWith(`${csrfCookieName}=`),
    '探针账号登录成功，会话 cookie 为 HttpOnly + SameSite，CSRF cookie 已下发',
  );
  const cookie = `${csrfCookieHeader}; ${sessionCookieHeader}`;

  const upload = (content, filename, mime, remark) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: mime }), filename);
    if (remark !== undefined) form.append('remark', remark);
    return realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: cookie, [csrfHeaderName]: csrfToken, Origin: base },
      body: form,
    });
  };
  const countResources = async () => {
    const [rows] = await connection.execute(
      'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
      [username],
    );
    return Number(rows[0].c);
  };
  const responseLeakFree = (bodyText) =>
    !looksSensitive(bodyText) &&
    (() => {
      try {
        const parsed = bodyText ? JSON.parse(bodyText) : null;
        return !parsed || Object.keys(parsed).sort().join(',') === 'code,data,message';
      } catch {
        return false;
      }
    })();

  // ── 1. 伪装类型 / magic number / MIME 不符 / 脚本内容 ─────────────────────
  const rejectedCases = [
    ['扩展名 .png 但内容为纯文本（伪装图片）', 'fake.png', Buffer.from('not a png'), 'image/png'],
    [
      '扩展名 .pdf 但内容为 MZ 可执行头',
      'fake.pdf',
      Buffer.from('MZ\x90\x00\x03'),
      'application/pdf',
    ],
    ['扩展名 .jpg 但内容为 PDF（magic 不符）', 'fake.jpg', pdfBytes, 'image/jpeg'],
    [
      '扩展名 .docx 但内容非 zip 容器',
      'fake.docx',
      Buffer.from('not a zip container'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    ['.txt 含 NUL 二进制字节', 'binary.txt', Buffer.from('ab\x00cd'), 'text/plain'],
    ['.txt 为 shebang 脚本内容', 'script.txt', Buffer.from('#!/bin/sh\necho hi\n'), 'text/plain'],
    ['白名单外脚本扩展名 .exe', 'evil.exe', Buffer.from('MZ\x90\x00'), 'application/octet-stream'],
    ['白名单外脚本扩展名 .html', 'evil.html', Buffer.from('<script>1</script>'), 'text/html'],
    ['.png 声明 MIME 为 text/html', 'mime.png', pngBytes, 'text/html'],
    ['.txt 声明 MIME 为 image/png', 'mime.txt', txtBytes, 'image/png'],
  ];
  let allRejected = true;
  let allLeakFree = true;
  for (const [label, filename, content, mime] of rejectedCases) {
    const res = await upload(content, filename, mime);
    const text = await res.text();
    const body = (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })();
    const rejected = res.status >= 400 && body && body.code !== 0 && body.data === null;
    if (!rejected) {
      allRejected = false;
      console.error(`     未被拒绝：${label} → HTTP ${res.status}`);
    }
    if (!responseLeakFree(text)) {
      allLeakFree = false;
      console.error(`     错误响应泄露内部信息：${label}`);
    }
  }
  assert(allRejected, `${rejectedCases.length} 类伪装/畸形/非法格式上传全部被拒（统一错误体）`);
  assert(allLeakFree, '畸形上传的错误响应无堆栈/SQL/磁盘路径且仅含 code/message/data');
  assert(
    (await countResources()) === 0 &&
      walkFiles(storageRoot).length === 0 &&
      walkFiles(tempDir).length === 0,
    '被拒上传不产生资源记录、最终文件、临时分片或 .part 残留',
  );

  // ── 2. 路径穿越文件名 ───────────────────────────────────────────────────
  const traversalNames = [
    '../../evil.txt',
    '..\\..\\evil.txt',
    '/etc/passwd.txt',
    'sub/dir/evil.txt',
    '..%2f..%2fevil.txt',
    '....//....//evil.txt',
  ];
  const traversalOutcomes = [];
  for (const name of traversalNames) {
    const res = await upload(txtBytes, name, 'text/plain');
    const text = await res.text();
    const body = (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })();
    const okResponse = res.status === 200 && body?.code === 0;
    const safeOnOk =
      okResponse &&
      uuidStoredName.test(body.data?.storedName ?? '') &&
      !/[\\/<>:"|?*]/.test(body.data?.originalName ?? '') &&
      body.data?.originalName !== '..' &&
      body.data?.originalName !== '.';
    const rejectResponse = res.status >= 400 && body && body.code !== 0;
    traversalOutcomes.push({
      name,
      safe: safeOnOk || rejectResponse,
      okResponse,
      status: res.status,
      originalName: body?.data?.originalName,
    });
  }
  assert(
    traversalOutcomes.every((o) => o.safe),
    `6 类路径穿越文件名被拒绝或安全规范化（${traversalOutcomes
      .map((o) => `${o.status}:${o.originalName ?? 'rejected'}`)
      .join(' | ')}）`,
  );
  const strayFiles = [
    join(isolatedRoot, 'evil.txt'),
    join(isolatedRoot, 'passwd.txt'),
    join(storageRoot, 'evil.txt'),
    join(storageRoot, 'passwd.txt'),
    join(tempDir, 'evil.txt'),
    join(ROOT, 'evil.txt'),
    join(ROOT, 'passwd.txt'),
    resolve(tempDir, '..', 'evil.txt'),
  ].filter((p) => existsSync(p));
  const [dbRows] = await connection.execute(
    'SELECT original_name, stored_name, relative_path FROM resources WHERE uploader_id = ?',
    [username],
  );
  const dbSafe = dbRows.every(
    (row) =>
      uuidStoredName.test(row.stored_name) &&
      row.relative_path === row.stored_name &&
      !/[\\/]/.test(row.original_name) &&
      !/^\.+$/.test(row.original_name) &&
      !row.relative_path.includes('..'),
  );
  const storageFiles = walkFiles(storageRoot);
  const storageSafe = storageFiles.every((file) => {
    const rel = file.slice(storageRoot.length + 1).replaceAll('\\', '/');
    return rel.startsWith('direct/') ? /\.part$/.test(rel) === false : uuidStoredName.test(rel);
  });
  assert(
    strayFiles.length === 0 && dbSafe && storageSafe,
    '路径穿越文件名未在存储根之外落盘，DB 仅存 UUID 存储名与无分隔符原始名',
  );
  if (failures.length && !(strayFiles.length === 0 && dbSafe && storageSafe)) {
    console.error({
      strayFiles,
      dbSafe,
      storageSafe,
      dbRows,
      storageFiles: storageFiles.map((f) => f.slice(storageRoot.length + 1)),
    });
  }

  // ── 3. XSS：文件名与备注含脚本，仅作纯文本数据 ───────────────────────────
  const xssRes = await upload(txtBytes, xssFilename, 'text/plain', xssRemark);
  const xssBody = await xssRes.json();
  const xssUploaded = xssRes.status === 200 && xssBody.code === 0;
  assert(
    xssUploaded &&
      uuidStoredName.test(xssBody.data.storedName) &&
      !/[<>]/.test(xssBody.data.originalName) &&
      xssBody.data.remark === xssRemark,
    '含 <script>/<img onerror> 的文件名按安全字符清洗，备注按原文字符串入库（不执行、不丢数据）',
  );

  // 文件名带闭合 script 标签（含斜杠）：被拒或按 basename + 清洗安全落库
  const xssCloseRes = await upload(
    txtBytes,
    '<script>window.__arkiv_xss__=1</script>.txt',
    'text/plain',
  );
  const xssCloseText = await xssCloseRes.text();
  const xssCloseBody = (() => {
    try {
      return JSON.parse(xssCloseText);
    } catch {
      return null;
    }
  })();
  const xssCloseSafe =
    (xssCloseRes.status === 200 &&
      !/[\\/<>:"|?*]/.test(xssCloseBody?.data?.originalName ?? '') &&
      uuidStoredName.test(xssCloseBody?.data?.storedName ?? '')) ||
    (xssCloseRes.status >= 400 && xssCloseBody?.code !== 0);
  assert(xssCloseSafe, '带闭合 </script> 的文件名被拒或规范化为无分隔符/无尖括号的安全名');

  // 列表 JSON 接口仅作为数据返回
  const listRes = await realFetch(`${base}/${apiPrefix}/resources?pageSize=50`, {
    headers: { Cookie: cookie },
  });
  const listText = await listRes.text();
  const listType = listRes.headers.get('content-type') ?? '';
  const listBody = JSON.parse(listText);
  const items = listBody.data?.items ?? [];
  assert(
    listRes.status === 200 &&
      listType.startsWith('application/json') &&
      items.some((item) => item.remark === xssRemark),
    '列表接口以 application/json 返回含脚本备注的原始数据（不反射为 HTML）',
  );

  // jsdom + Vite SSR 真实渲染资源列表页
  const { createServer } = await import('vite');
  vite = await createServer({
    root: resolve(ROOT, 'apps/web'),
    configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  });
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(predicate, label, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await tick();
    }
    throw new Error(`等待超时：${label}`);
  }
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: ResourcesPage } = await vite.ssrLoadModule('/src/pages/ResourcesPage.tsx');
  const { renderMarkdownSafe, escapeHtml } = await vite.ssrLoadModule('/src/utils/sanitize.ts');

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
  await waitFor(
    () => document.querySelectorAll('.ant-table-tbody tr.ant-table-row').length > 0,
    '资源列表渲染',
  );
  const renderedRows = [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
  const rowTexts = renderedRows.map((r) => r.textContent ?? '');
  const injectedNodes = [
    ...document.querySelectorAll('#root script, #root iframe, #root object, #root embed'),
  ];
  const eventAttrNodes = [...document.querySelectorAll('#root *')].filter((el) =>
    [...el.attributes].some((attr) => /^on/i.test(attr.name)),
  );
  const scriptNodes = [...document.querySelectorAll('#root script')];
  const renderClean =
    typeof window.__arkiv_xss__ === 'undefined' &&
    injectedNodes.length === 0 &&
    eventAttrNodes.length === 0 &&
    scriptNodes.length === 0;
  assert(renderClean, '列表页真实渲染：无脚本执行、无 <script>/事件属性节点注入（页面无脚本执行）');
  if (!renderClean) {
    console.error({
      xssFlag: window.__arkiv_xss__,
      injected: injectedNodes.map((n) => n.tagName),
      eventAttrs: eventAttrNodes.map(
        (n) => `${n.tagName}:${[...n.attributes].map((a) => a.name).join(',')}`,
      ),
      scripts: scriptNodes.length,
    });
  }
  assert(
    rowTexts.some((text) => text.includes(xssRemark)) &&
      renderedRows.some((row) => row.innerHTML.includes('&lt;script&gt;')),
    '含脚本的文件名/备注按字面文本转义展示（innerHTML 中为 &lt;script&gt;）',
  );

  const dirtyMarkdown =
    '# 标题\n<script>window.__arkiv_xss__=3</script>\n<img src=x onerror="window.__arkiv_xss__=3">\n<a href="javascript:alert(1)">点击</a>\n';
  const safeHtml = renderMarkdownSafe(dirtyMarkdown);
  assert(
    !/<script/i.test(safeHtml) &&
      !/\sonerror\s*=/i.test(safeHtml) &&
      !/href\s*=\s*["']?\s*javascript:/i.test(safeHtml) &&
      escapeHtml('<script>"x"&\'</script>') ===
        '&lt;script&gt;&quot;x&quot;&amp;&#39;&lt;/script&gt;',
    'Markdown 消毒剔除脚本/事件属性/javascript: 链接，escapeHtml 完整转义',
  );
  if (!(
    !/<script/i.test(safeHtml) &&
    !/\sonerror\s*=/i.test(safeHtml) &&
    !/href\s*=\s*["']?\s*javascript:/i.test(safeHtml)
  )) {
    console.error({ safeHtml });
  }

  // ── 4. CSRF：跨站伪造删除被拒且零变更 ───────────────────────────────────
  const targetRes = await upload(
    Buffer.from('csrf target content\n', 'utf8'),
    'csrf-target.txt',
    'text/plain',
  );
  const targetBody = await targetRes.json();
  const targetId = targetBody.data?.id;
  const targetStored = targetBody.data?.storedName;
  const targetPath = join(storageRoot, String(targetStored ?? ''));
  assert(
    targetRes.status === 200 && !!targetId && existsSync(targetPath),
    'CSRF 用例目标资源上传成功（DB 记录 + 磁盘文件就绪）',
  );
  const countBefore = await countResources();
  const forgedAttempts = [
    [
      '跨 Origin 伪造单条删除',
      'DELETE',
      `/resources/${targetId}`,
      { Cookie: cookie, [csrfHeaderName]: csrfToken, Origin: 'http://evil.example' },
      undefined,
    ],
    [
      '跨 Referer 伪造单条删除',
      'DELETE',
      `/resources/${targetId}`,
      {
        Cookie: cookie,
        [csrfHeaderName]: csrfToken,
        Referer: 'http://evil.example/attack.html',
      },
      undefined,
    ],
    [
      '同源但缺失 CSRF 头伪造删除',
      'DELETE',
      `/resources/${targetId}`,
      { Cookie: cookie, Origin: base },
      undefined,
    ],
    [
      '同源但 CSRF token 不匹配伪造删除',
      'DELETE',
      `/resources/${targetId}`,
      { Cookie: cookie, [csrfHeaderName]: 'x'.repeat(43), Origin: base },
      undefined,
    ],
    [
      '跨 Origin 伪造批量删除',
      'DELETE',
      '/resources/batch',
      {
        Cookie: cookie,
        [csrfHeaderName]: csrfToken,
        Origin: 'http://evil.example',
        'Content-Type': 'application/json',
      },
      JSON.stringify({ ids: [targetId] }),
    ],
    [
      '跨 Origin 伪造直传上传',
      'POST',
      '/uploads/direct',
      { Cookie: cookie, [csrfHeaderName]: csrfToken, Origin: 'http://evil.example' },
      'formdata',
    ],
  ];
  let forgedAllBlocked = true;
  let forgedLeakFree = true;
  for (const [label, method, path, headers, body] of forgedAttempts) {
    let res;
    if (body === 'formdata') {
      const form = new FormData();
      form.append('file', new Blob([txtBytes], { type: 'text/plain' }), 'csrf-evil.txt');
      res = await realFetch(`${base}/${apiPrefix}${path}`, { method, headers, body: form });
    } else {
      res = await realFetch(`${base}/${apiPrefix}${path}`, { method, headers, body });
    }
    const text = await res.text();
    const parsed = (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })();
    const blocked = res.status === 403 && parsed && parsed.code !== 0 && parsed.data === null;
    if (!blocked) {
      forgedAllBlocked = false;
      console.error(`     未被拦截：${label} → HTTP ${res.status}`);
    }
    if (!responseLeakFree(text)) forgedLeakFree = false;
  }
  const [afterRows] = await connection.execute('SELECT id FROM resources WHERE id = ?', [targetId]);
  assert(
    forgedAllBlocked && forgedLeakFree,
    '6 类跨站伪造请求（单条/批量删除、直传上传；跨 Origin/Referer、缺/错 token）全部 403 且响应不泄露',
  );
  assert(
    afterRows.length === 1 && existsSync(targetPath) && (await countResources()) === countBefore,
    '伪造请求后目标资源 DB 记录、磁盘文件与资源总数零变更',
  );

  const legitDel = await realFetch(`${base}/${apiPrefix}/resources/${targetId}`, {
    method: 'DELETE',
    headers: { Cookie: cookie, [csrfHeaderName]: csrfToken, Origin: base },
  });
  const [deletedRows] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    targetId,
  ]);
  assert(
    legitDel.status === 200 && deletedRows.length === 0 && !existsSync(targetPath),
    '同源 + 正确 CSRF token 的正常删除成功（链路自证：被拒仅因跨站/缺 token）',
  );

  console.log(
    `T-13.3 防伪装/路径穿越/XSS/CSRF 组合回归探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.2 / FR-14）'}`,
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
  try {
    rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.error(`清理隔离存储目录失败：${err.message}`);
  }
}
