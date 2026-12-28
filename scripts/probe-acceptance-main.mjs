#!/usr/bin/env node
/**
 * T-15.2 主链路演示与账号验收探针（§8.2 / §8.3 / §8.4 / §8.5）
 *
 * 自包含验收脚本：使用独立临时 STORAGE_ROOT / STORAGE_TEMP_DIR 与唯一 __probe_accept_* 账号，
 * 启动真实后端（端口 3281）并配合 jsdom + Vite SSR 加载真实前端组件：
 * - §8.2 超管与子管理员 API 登录、/auth/me 角色、登出失效；未登录访问受保护接口 401；
 *         未登录访问受保护页面由前端路由守卫跳转登录页；
 * - §8.3 超管创建子管理员、初始密码登录、停用（会话立即失效且禁登）、启用、重置密码
 *         （旧会话失效、旧密码失效、新密码可登且需改密）、账号列表与操作日志；
 * - §8.4 PDF / Word / Excel / 图片 / MP4 直传成功且落盘、列表元信息正确、下载字节一致；
 *         非法格式 .exe、伪装 .pdf、MIME 不符、超阈值直传、超 2GB 上限初始化均被明确拒绝；
 * - §8.5 真实 UploadPanel 多文件队列：进度条/50%/上传中、网络失败提示与「重试」、
 *         重试不影响其他文件、非法格式前端拒绝、并发上传、资源列表页可见且元信息正确。
 *
 * 用法：`node scripts/probe-acceptance-main.mjs`（需先构建 @arkiv/server 与 @arkiv/shared，本机 MySQL 已启动且 .env 已配置）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';
import { installPdfjsNodePolyfills } from './probe-dom-polyfills.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch.bind(globalThis);
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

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
const sessionCookieName = rawConfig.session?.cookieName || 'arkiv_session';
const csrfCookieName = rawConfig.security?.csrfCookieName || 'arkiv_csrf';
const MAX_FILE_SIZE = Number(rawConfig.upload?.maxFileSizeBytes ?? 2147483648);
const CHUNK_THRESHOLD = Number(rawConfig.upload?.chunkThresholdBytes ?? 20971520);
const CHUNK_SIZE = Number(rawConfig.upload?.chunkSizeBytes ?? 5242880);

const PORT = 3281;
const base = `http://127.0.0.1:${PORT}`;
const probeId = `${Date.now()}_${process.pid}`;
const tag = `accept_${probeId}`;
const superUser = `__probe_accept_super_${probeId}`;
const subUser = `__probe_accept_sub_${probeId}`;
const createdUser = `__probe_accept_created_${probeId}`;
const password = 'ProbeAccept#2026';
const workDir = join(tmpdir(), `arkiv-accept-main-${probeId}`);
const storageRoot = join(workDir, 'storage');
const tempRoot = join(workDir, 'temp');
let child;

const failures = [];
let passed = 0;
function assert(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`OK  ${label}`);
  } else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 20) => new Promise((resolveTick) => setTimeout(resolveTick, ms));

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function spawnServer() {
  const proc = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(PORT),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      DB_HOST: db.host,
      DB_PORT: String(db.port),
      DB_NAME: db.name,
      DB_USER: db.user,
      DB_PASSWORD: db.password,
      UPLOAD_MAX_FILE_SIZE_BYTES: String(MAX_FILE_SIZE),
      UPLOAD_CHUNK_THRESHOLD_BYTES: String(CHUNK_THRESHOLD),
      UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
      RATE_LIMIT_LOGIN_MAX: '1000',
      RATE_LIMIT_UPLOAD_MAX: '1000',
      RATE_LIMIT_CHUNK_MAX: '1000',
      LOG_LEVEL: 'silent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${PORT}] ${text}`);
  });
  return proc;
}

async function waitHealthy(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return await res.json();
    } catch {
      // 启动中
    }
    await tick(200);
  }
  throw new Error(`服务端口 ${PORT} 在 ${timeoutMs}ms 内未就绪`);
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolveExit) => proc.once('exit', resolveExit));
  proc.kill('SIGTERM');
  const graceful = await Promise.race([exited.then(() => true), tick(4000).then(() => false)]);
  if (!graceful) {
    proc.kill('SIGKILL');
    await Promise.race([exited, tick(3000)]);
  }
}

function createApiClient(baseUrl, prefix) {
  const cookies = new Map();
  let csrfToken = '';

  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const storeCookies = (res) => {
    const list = res.headers.getSetCookie?.() ?? [];
    for (const raw of list) {
      const [pair, ...attributes] = raw.split(';');
      const separator = pair.indexOf('=');
      if (separator < 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = value === '' || attributes.some((attr) => /^\s*max-age=0\s*$/i.test(attr));
      if (expired) cookies.delete(name);
      else cookies.set(name, value);
    }
  };

  const doFetch = async (method, path, { json, form } = {}) => {
    const headers = {};
    if (method !== 'GET' && method !== 'HEAD') {
      if (!csrfToken) {
        const csrfRes = await doFetch('GET', '/auth/csrf');
        const csrfBody = await csrfRes.json().catch(() => null);
        csrfToken = csrfBody?.data?.csrfToken ?? '';
      }
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    }
    if (cookies.size > 0) headers.Cookie = cookieHeader();
    let body;
    if (form !== undefined) body = form;
    else if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await realFetch(`${baseUrl}/${prefix}${path}`, { method, headers, body });
    storeCookies(res);
    return res;
  };

  const jsonCall = async (method, path, body) => {
    const res = await doFetch(method, path, body === undefined ? {} : { json: body });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    return { status: res.status, body: payload };
  };

  return {
    get: (path) => jsonCall('GET', path),
    post: (path, body) => jsonCall('POST', path, body),
    patch: (path, body) => jsonCall('PATCH', path, body),
    delete: (path, body) => jsonCall('DELETE', path, body),
    rawGet: (path) => doFetch('GET', path),
    uploadDirect: async ({ filename, content, mime, remark }) => {
      const form = new FormData();
      form.append('file', new Blob([content], { type: mime }), filename);
      form.append('lastModified', '0');
      if (remark) form.append('remark', remark);
      const res = await doFetch('POST', '/uploads/direct', { form });
      const payload = await res.json().catch(() => null);
      return { status: res.status, body: payload };
    },
    login: async (username, pwd) => {
      const result = await jsonCall('POST', '/auth/login', { username, password: pwd });
      return { ...result, hasSessionCookie: cookies.has(sessionCookieName) };
    },
    getCookies: () => new Map(cookies),
  };
}

function listRootFiles() {
  if (!existsSync(storageRoot)) return [];
  return readdirSync(storageRoot)
    .filter((name) => name !== 'direct')
    .sort();
}

async function cleanupDb(conn, users) {
  const placeholders = users.map(() => '?').join(', ');
  await conn
    .execute(
      `DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id IN (${placeholders}))`,
      users,
    )
    .catch(() => {});
  await conn
    .execute(`DELETE FROM upload_tasks WHERE uploader_id IN (${placeholders})`, users)
    .catch(() => {});
  await conn
    .execute(`DELETE FROM resources WHERE uploader_id IN (${placeholders})`, users)
    .catch(() => {});
  await conn
    .execute(
      `DELETE FROM audit_logs WHERE user_id IN (${placeholders}) OR actor IN (${placeholders})`,
      [...users, ...users],
    )
    .catch(() => {});
  await conn
    .execute(`DELETE FROM sessions WHERE user_id IN (${placeholders})`, users)
    .catch(() => {});
  await conn.execute(`DELETE FROM users WHERE id IN (${placeholders})`, users).catch(() => {});
}

// ---- 样本：常见格式（含真实文件头 magic） ----
const pdfContent = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${tag}\n%%EOF\n`,
  'utf8',
);
const docxContent = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from(`docx accept probe ${tag}`, 'utf8'),
]);
const xlsxContent = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from(`xlsx accept probe ${tag}`, 'utf8'),
]);
const pngContent = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 0x41),
  Buffer.from(tag, 'utf8'),
]);
const mp4Content = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(32, 0x00),
  Buffer.from(tag, 'utf8'),
]);

const formatCases = [
  {
    key: 'pdf',
    name: `验收-合同-${probeId}.pdf`,
    mime: 'application/pdf',
    content: pdfContent,
    category: 'pdf',
    extension: '.pdf',
  },
  {
    key: 'word',
    name: `验收-方案-${probeId}.docx`,
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    content: docxContent,
    category: 'word',
    extension: '.docx',
  },
  {
    key: 'excel',
    name: `验收-台账-${probeId}.xlsx`,
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    content: xlsxContent,
    category: 'excel',
    extension: '.xlsx',
  },
  {
    key: 'image',
    name: `验收-图片-${probeId}.png`,
    mime: 'image/png',
    content: pngContent,
    category: 'image',
    extension: '.png',
  },
  {
    key: 'video',
    name: `验收-演示-${probeId}.mp4`,
    mime: 'video/mp4',
    content: mp4Content,
    category: 'video',
    extension: '.mp4',
  },
];

const apiRemark = `主链路验收 ${tag}`;
const panelRemark = `多文件备注 ${tag}`;

let connection;
let vite;
let dom;
let root;
let uploadedEvents = 0;
let releaseProgressGate = () => {};
let bridgeSessionPair = '';
let bridgeCsrfPair = '';

try {
  if (!existsSync(join(ROOT, 'apps', 'server', 'dist', 'main.js'))) {
    throw new Error('未找到 apps/server/dist/main.js，请先执行 npm run build -w @arkiv/server');
  }
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });

  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    allowPublicKeyRetrieval: true,
    connectTimeout: 5000,
  });

  const hash = await bcrypt.hash(password, 8);
  for (const [id, role] of [
    [superUser, 'SUPER_ADMIN'],
    [subUser, 'SUB_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [id, id, hash, role],
    );
  }

  child = spawnServer();
  const health = await waitHealthy();
  assert(
    health.app === 'ok' && health.db === 'up',
    `§8.1 真实后端就绪且 /health ${JSON.stringify(health)}`,
  );

  // ================= §8.2 登录与未登录拦截 =================
  const anonClient = createApiClient(base, apiPrefix);
  const anonDirect = await anonClient.uploadDirect({
    filename: `匿名-${probeId}.txt`,
    content: Buffer.from('anonymous', 'utf8'),
    mime: 'text/plain',
  });
  assert(
    anonDirect.status === 401 && anonDirect.body?.code === 401 && anonDirect.body?.data === null,
    '§8.2 未登录直传 POST /uploads/direct 被 401 拦截',
  );

  const protectedCalls = [
    ['GET', '/auth/me'],
    ['GET', '/resources?pageSize=10'],
    ['GET', '/resources/uploaders'],
    ['GET', '/resources/11111111-1111-4111-8111-111111111111/preview'],
    ['GET', '/resources/11111111-1111-4111-8111-111111111111/content'],
    ['GET', '/resources/11111111-1111-4111-8111-111111111111/download'],
    ['GET', '/uploads/config'],
    ['GET', '/uploads/11111111-1111-4111-8111-111111111111/progress'],
    ['POST', '/uploads/init', {}],
    ['POST', '/uploads/11111111-1111-4111-8111-111111111111/chunks/0', {}],
    ['POST', '/uploads/11111111-1111-4111-8111-111111111111/merge', { fileHash: 'a'.repeat(64) }],
    ['POST', '/uploads/11111111-1111-4111-8111-111111111111/cancel', {}],
    ['DELETE', '/resources/11111111-1111-4111-8111-111111111111', undefined],
    ['DELETE', '/resources/batch', { ids: [] }],
    ['GET', '/admin/users'],
    ['POST', '/admin/users', { username: 'probe_created' }],
    ['PATCH', '/admin/users/11111111-1111-4111-8111-111111111111/status', { status: 'DISABLED' }],
    ['POST', '/admin/users/11111111-1111-4111-8111-111111111111/reset-password', {}],
    ['GET', '/audit/logs'],
  ];
  let blockedCount = 0;
  for (const [method, path, body] of protectedCalls) {
    const res =
      method === 'DELETE'
        ? await anonClient.delete(path, body)
        : method === 'PATCH'
          ? await anonClient.patch(path, body)
          : method === 'POST'
            ? await anonClient.post(path, body)
            : await anonClient.get(path);
    if (res.status === 401 && res.body?.code === 401 && res.body?.data === null) blockedCount += 1;
    else console.error(`[anon] ${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  assert(
    blockedCount === protectedCalls.length,
    `§8.2 未登录访问 ${protectedCalls.length} 个受保护接口全部返回统一 401 错误体（实际 ${blockedCount}/${protectedCalls.length}）`,
  );

  const superClient = createApiClient(base, apiPrefix);
  const superLogin = await superClient.login(superUser, password);
  const superMeRes = await superClient.get('/auth/me');
  assert(
    superLogin.status === 200 &&
      superLogin.body?.code === 0 &&
      superLogin.body?.data?.user?.username === superUser &&
      superLogin.body?.data?.user?.role === 'SUPER_ADMIN' &&
      superLogin.hasSessionCookie,
    '§8.2 超管登录成功并返回会话 Cookie 与 SUPER_ADMIN 角色',
  );
  assert(
    superMeRes.status === 200 &&
      superMeRes.body?.data?.user?.username === superUser &&
      superMeRes.body?.data?.user?.role === 'SUPER_ADMIN',
    '§8.2 超管 GET /auth/me 返回当前账号与角色',
  );

  const subClient = createApiClient(base, apiPrefix);
  const subLogin = await subClient.login(subUser, password);
  const subMeRes = await subClient.get('/auth/me');
  assert(
    subLogin.status === 200 &&
      subLogin.body?.code === 0 &&
      subLogin.body?.data?.user?.role === 'SUB_ADMIN' &&
      subLogin.hasSessionCookie,
    '§8.2 子管理员登录成功并返回 SUB_ADMIN 角色',
  );
  assert(
    subMeRes.status === 200 &&
      subMeRes.body?.data?.user?.username === subUser &&
      subMeRes.body?.data?.user?.role === 'SUB_ADMIN',
    '§8.2 子管理员 GET /auth/me 返回当前账号与角色',
  );

  const logoutRes = await subClient.post('/auth/logout');
  const afterLogoutMe = await subClient.get('/auth/me');
  assert(
    logoutRes.status === 200 && logoutRes.body?.code === 0 && afterLogoutMe.status === 401,
    '§8.2 子管理员登出成功，登出后会话立即失效（/auth/me 401）',
  );
  const subRelogin = await subClient.login(subUser, password);
  assert(
    subRelogin.status === 200 &&
      subRelogin.hasSessionCookie &&
      (await subClient.get('/auth/me')).status === 200,
    '§8.2 子管理员登出后可重新登录并访问受保护接口',
  );

  // ================= §8.3 超管创建 / 停用 / 重置密码 =================
  const subAdminAccess = await subClient.get('/admin/users');
  assert(subAdminAccess.status === 403, '§8.3 子管理员访问账号管理接口被 403 拒绝');

  const created = await superClient.post('/admin/users', { username: createdUser });
  const initialPassword = created.body?.data?.initialPassword;
  assert(
    created.status === 201 &&
      created.body?.code === 0 &&
      created.body?.data?.user?.username === createdUser &&
      created.body?.data?.user?.role === 'SUB_ADMIN' &&
      created.body?.data?.user?.mustChangePassword === true &&
      typeof initialPassword === 'string' &&
      initialPassword.length >= 12,
    '§8.3 超管创建子管理员成功（返回一次性初始密码且 mustChangePassword=true）',
  );

  const createdClient = createApiClient(base, apiPrefix);
  const createdLogin = await createdClient.login(createdUser, initialPassword);
  const createdMe = await createdClient.get('/auth/me');
  assert(
    createdLogin.status === 200 &&
      createdLogin.hasSessionCookie &&
      createdLogin.body?.data?.user?.mustChangePassword === true &&
      createdMe.status === 200 &&
      createdMe.body?.data?.user?.username === createdUser,
    '§8.3 新建子管理员可用初始密码登录且被要求修改密码',
  );

  const disableRes = await superClient.patch(`/admin/users/${createdUser}/status`, {
    status: 'DISABLED',
  });
  assert(
    disableRes.status === 200 && disableRes.body?.data?.status === 'DISABLED',
    '§8.3 超管停用子管理员成功',
  );
  const disabledMe = await createdClient.get('/auth/me');
  const disabledLoginClient = createApiClient(base, apiPrefix);
  const disabledLogin = await disabledLoginClient.login(createdUser, initialPassword);
  assert(
    disabledMe.status === 401 && disabledLogin.status === 401,
    '§8.3 停用后该子管理员已有会话立即失效且无法再次登录',
  );

  const enableRes = await superClient.patch(`/admin/users/${createdUser}/status`, {
    status: 'ACTIVE',
  });
  assert(
    enableRes.status === 200 && enableRes.body?.data?.status === 'ACTIVE',
    '§8.3 超管重新启用子管理员成功',
  );

  const reloginClient = createApiClient(base, apiPrefix);
  const relogin = await reloginClient.login(createdUser, initialPassword);
  assert(
    relogin.status === 200 && relogin.hasSessionCookie,
    '§8.3 启用后子管理员可用原初始密码重新登录',
  );

  const resetRes = await superClient.post(`/admin/users/${createdUser}/reset-password`, {});
  const resetPassword = resetRes.body?.data?.initialPassword;
  assert(
    resetRes.status === 200 &&
      resetRes.body?.code === 0 &&
      resetRes.body?.data?.user?.mustChangePassword === true &&
      typeof resetPassword === 'string' &&
      resetPassword.length >= 12 &&
      resetPassword !== initialPassword,
    '§8.3 超管重置子管理员密码成功（生成新的合规初始密码并置改密标记）',
  );

  const oldSessionAfterReset = await reloginClient.get('/auth/me');
  const oldPwdClient = createApiClient(base, apiPrefix);
  const oldPwdLogin = await oldPwdClient.login(createdUser, initialPassword);
  const newPwdClient = createApiClient(base, apiPrefix);
  const newPwdLogin = await newPwdClient.login(createdUser, resetPassword);
  const newPwdMe = await newPwdClient.get('/auth/me');
  assert(
    oldSessionAfterReset.status === 401 && oldPwdLogin.status === 401 && newPwdLogin.status === 200,
    '§8.3 重置后旧会话失效、旧密码不可登录、新初始密码可登录',
  );
  assert(
    newPwdMe.status === 200 && newPwdMe.body?.data?.user?.mustChangePassword === true,
    '§8.3 重置后的新密码登录态要求继续修改密码',
  );

  const adminList = await superClient.get(
    `/admin/users?keyword=${encodeURIComponent(createdUser)}`,
  );
  assert(
    adminList.status === 200 &&
      adminList.body?.data?.total === 1 &&
      adminList.body?.data?.items?.[0]?.username === createdUser &&
      adminList.body?.data?.items?.[0]?.status === 'ACTIVE' &&
      adminList.body?.data?.items?.[0]?.mustChangePassword === true,
    '§8.3 超管账号列表可检索到该子管理员且状态/改密标记正确',
  );

  const [adminAuditRows] = await connection.query(
    `SELECT action, result FROM audit_logs
     WHERE actor = ? AND action IN ('USER_CREATE', 'USER_STATUS_UPDATE', 'USER_PASSWORD_RESET')`,
    [superUser],
  );
  const adminActions = new Set(
    adminAuditRows.filter((row) => row.result === 'SUCCESS').map((r) => r.action),
  );
  assert(
    ['USER_CREATE', 'USER_STATUS_UPDATE', 'USER_PASSWORD_RESET'].every((a) => adminActions.has(a)),
    `§8.3 创建/停用启用/重置密码均写入操作日志（${[...adminActions].sort().join(', ')}）`,
  );

  // ================= §8.4 常见格式上传、非法格式与超限拒绝 =================
  const uploadConfigRes = await subClient.get('/uploads/config');
  assert(
    uploadConfigRes.status === 200 &&
      uploadConfigRes.body?.data?.maxFileSizeBytes === MAX_FILE_SIZE &&
      uploadConfigRes.body?.data?.chunkThresholdBytes === CHUNK_THRESHOLD,
    '§8.4 GET /uploads/config 下发 2GB 上限与 20MB 分片阈值',
  );

  const uploadedFormats = [];
  for (const item of formatCases) {
    const res = await subClient.uploadDirect({
      filename: item.name,
      content: item.content,
      mime: item.mime,
      remark: apiRemark,
    });
    const data = res.body?.data;
    uploadedFormats.push({ ...item, data });
    assert(
      res.status === 200 &&
        res.body?.code === 0 &&
        data?.originalName === item.name &&
        data?.extension === item.extension &&
        data?.mime === item.mime &&
        data?.size === item.content.length &&
        data?.remark === apiRemark &&
        data?.uploaderId === subUser &&
        data?.instantUpload === false &&
        typeof data?.sha256 === 'string' &&
        data.sha256 === sha256Hex(item.content),
      `§8.4 直传 ${item.name} 成功（200 / ${item.content.length} B / ${item.mime} / 备注与摘要正确）`,
    );
    assert(
      Boolean(data?.storedName) && existsSync(join(storageRoot, data.storedName)),
      `§8.4 ${item.name} 已落盘到独立存储根（${data?.storedName ?? '无存储名'}）`,
    );
  }

  const listRes = await subClient.get(`/resources?keyword=${encodeURIComponent(tag)}&pageSize=20`);
  const listItems = listRes.body?.data?.items ?? [];
  assert(
    listRes.status === 200 && listRes.body?.code === 0 && listItems.length === formatCases.length,
    `§8.5 资源列表按关键字「${tag}」检索到 5 条上传记录（实际 ${listItems.length}）`,
  );
  const listByName = new Map(listItems.map((item) => [item.originalName, item]));
  for (const item of formatCases) {
    const row = listByName.get(item.name);
    assert(
      Boolean(row) &&
        row.category === item.category &&
        row.extension === item.extension &&
        row.mime === item.mime &&
        row.size === item.content.length &&
        row.uploaderId === subUser &&
        row.uploaderName === subUser &&
        row.remark === apiRemark &&
        typeof row.createdAt === 'string' &&
        !Number.isNaN(Date.parse(row.createdAt)) &&
        row.actions?.preview === true &&
        row.actions?.download === true &&
        row.actions?.delete === true &&
        !('storedName' in row) &&
        !('relativePath' in row),
      `§8.5 列表元信息正确：${item.name}（${row?.category}/${row?.extension}/${row?.mime}/${row?.size} B/上传者/备注/操作权限，不暴露存储路径）`,
    );
  }

  const pdfResult = uploadedFormats.find((item) => item.key === 'pdf');
  const downloadRes = await subClient.rawGet(`/resources/${pdfResult.data.id}/download`);
  const downloadedBytes = Buffer.from(await downloadRes.arrayBuffer());
  assert(
    downloadRes.status === 200 && downloadedBytes.equals(pdfContent),
    '§8.4 PDF 鉴权下载字节与上传源文件完全一致',
  );

  const filesBeforeRejects = listRootFiles();
  const rejectedDirect = await subClient.uploadDirect({
    filename: `恶意脚本-${probeId}.exe`,
    content: Buffer.from('MZ fake executable', 'utf8'),
    mime: 'application/octet-stream',
  });
  assert(
    rejectedDirect.status === 400 &&
      rejectedDirect.body?.code === 1002 &&
      String(rejectedDirect.body?.message).includes('文件格式不在允许范围内'),
    `§8.4 非法格式 .exe 被明确拒绝（400/1002：${rejectedDirect.body?.message?.slice(0, 24)}…）`,
  );

  const rejectedDisguise = await subClient.uploadDirect({
    filename: `伪装文件-${probeId}.pdf`,
    content: pngContent,
    mime: 'application/pdf',
    remark: 'disguise',
  });
  assert(
    rejectedDisguise.status === 400 &&
      rejectedDisguise.body?.code === 1002 &&
      String(rejectedDisguise.body?.message).includes('文件内容与扩展名「.pdf」不匹配'),
    '§8.4 扩展名伪装（PNG 头改名 .pdf）被文件头 magic 校验明确拒绝（400/1002）',
  );

  const rejectedMime = await subClient.uploadDirect({
    filename: `类型不符-${probeId}.pdf`,
    content: pdfContent,
    mime: 'image/png',
    remark: 'mime-mismatch',
  });
  assert(
    rejectedMime.status === 400 &&
      rejectedMime.body?.code === 1002 &&
      String(rejectedMime.body?.message).includes('不匹配'),
    '§8.4 声明 MIME 与扩展名不匹配被明确拒绝（400/1002）',
  );

  const overThresholdContent = Buffer.alloc(CHUNK_THRESHOLD + 1, 0x41);
  const rejectedThreshold = await subClient.uploadDirect({
    filename: `超阈值直传-${probeId}.txt`,
    content: overThresholdContent,
    mime: 'text/plain',
  });
  assert(
    rejectedThreshold.status === 400 &&
      String(rejectedThreshold.body?.message).includes('分片') &&
      String(rejectedThreshold.body?.message).includes('20 MB'),
    `§8.4 超过 20MB 阈值走分片（直传被拒并引导：${rejectedThreshold.body?.message}）`,
  );

  const overMaxSize = MAX_FILE_SIZE + 1;
  const overMaxChunks = Math.ceil(overMaxSize / CHUNK_SIZE);
  const rejectedOverMax = await subClient.post('/uploads/init', {
    fileKey: sha256Hex(`over-max-${probeId}`),
    name: `超上限-${probeId}.zip`,
    size: overMaxSize,
    mime: 'application/zip',
    lastModified: 0,
    chunkSize: CHUNK_SIZE,
    totalChunks: overMaxChunks,
    chunkHashes: Array.from({ length: overMaxChunks }, (_, index) =>
      sha256Hex(`over-max-chunk-${index}-${probeId}`),
    ),
  });
  assert(
    rejectedOverMax.status === 413 &&
      rejectedOverMax.body?.code === 1003 &&
      String(rejectedOverMax.body?.message).includes('超过单文件上限 2 GB'),
    `§8.4 超过 2GB 上限被明确拒绝（413/1003：${rejectedOverMax.body?.message?.slice(0, 28)}…）`,
  );

  const filesAfterRejects = listRootFiles();
  assert(
    JSON.stringify(filesAfterRejects) === JSON.stringify(filesBeforeRejects),
    '§8.4 各类拒绝场景不落盘、不新增最终文件',
  );
  assert(
    existsSync(join(storageRoot, 'direct')) &&
      readdirSync(join(storageRoot, 'direct')).length === 0,
    '§8.4 直传被拒后 direct/ 无残留 .part 临时文件',
  );
  const [taskCountRows] = await connection.execute(
    'SELECT COUNT(*) AS c FROM upload_tasks WHERE uploader_id = ?',
    [subUser],
  );
  assert(Number(taskCountRows[0].c) === 0, '§8.4 超限初始化未创建上传任务或临时目录');

  // ================= §8.5 真实 UploadPanel：多文件进度、失败重试、列表 =================
  const require = createRequire(import.meta.url);
  const { JSDOM } = require('jsdom');
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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
  globalThis.FormData = window.FormData;
  globalThis.XMLHttpRequest = window.XMLHttpRequest;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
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
  installPdfjsNodePolyfills(window);

  globalThis.fetch = async (input, init = {}) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith('/api/')) return realFetch(input, init);
    const headers = new Headers(init.headers ?? {});
    const cookie = [bridgeSessionPair, bridgeCsrfPair].filter(Boolean).join('; ');
    if (cookie) headers.set('Cookie', cookie);
    const response = await realFetch(`${base}${url}`, { ...init, headers });
    if (url.includes('/api/auth/csrf')) {
      const setCookie = response.headers.get('set-cookie') ?? '';
      const pair = setCookie.split(';')[0];
      const separator = pair.indexOf('=');
      if (separator > 0) {
        const name = pair.slice(0, separator).trim();
        if (name === csrfCookieName) bridgeCsrfPair = pair;
        if (name === sessionCookieName) bridgeSessionPair = pair;
        dom.cookieJar.setCookieSync(`${pair}; Path=/`, base);
      }
    }
    return response;
  };

  const { createServer } = await import('vite');
  vite = await createServer({
    root: resolve(ROOT, 'apps', 'web'),
    configFile: resolve(ROOT, 'apps', 'web', 'vite.config.ts'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  });

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { MemoryRouter, useLocation } = await import('react-router-dom');
  const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.tsx');
  const { UploadConfigProvider } = await vite.ssrLoadModule('/src/context/UploadConfigContext.tsx');
  const { default: UploadPanel } = await vite.ssrLoadModule(
    '/src/components/upload/UploadPanel.tsx',
  );
  const { default: App } = await vite.ssrLoadModule('/src/App.tsx');

  const rootText = () => document.getElementById('root')?.textContent ?? '';
  async function waitFor(predicate, label, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await tick(25);
    }
    throw new Error(`等待超时：${label}（页面文本：${rootText().slice(0, 300)}）`);
  }
  function unmountRoot() {
    if (root) {
      root.unmount();
      root = undefined;
    }
  }

  // ---- 未登录页面拦截：真实 App + 真实后端 401 ----
  let currentPath = '';
  function LocationProbe() {
    const location = useLocation();
    currentPath = `${location.pathname}${location.search}`;
    return null;
  }
  async function renderApp(entry) {
    currentPath = '';
    const container = document.getElementById('root');
    root = createRoot(container);
    root.render(
      React.createElement(
        MemoryRouter,
        { initialEntries: [entry] },
        React.createElement(LocationProbe),
        React.createElement(App),
      ),
    );
    await waitFor(() => Boolean(rootText()), `App 渲染 ${entry}`);
  }

  bridgeSessionPair = '';
  bridgeCsrfPair = '';
  const protectedPages = [
    '/resources',
    '/admin/users',
    '/admin/audit-logs',
    '/resources/11111111-1111-4111-8111-111111111111/preview',
    '/unknown',
  ];
  for (const pagePath of protectedPages) {
    await renderApp(pagePath);
    await waitFor(
      () =>
        currentPath.startsWith('/login?redirect=') &&
        currentPath.includes(encodeURIComponent(pagePath)) &&
        rootText().includes('登录 Arkiv 资源管理系统'),
      `未登录访问 ${pagePath} 应跳转登录页`,
    );
    assert(
      currentPath.startsWith('/login?redirect=') &&
        currentPath.includes(encodeURIComponent(pagePath)),
      `§8.2 未登录访问页面 ${pagePath} 被前端路由守卫拦截并携带 redirect 跳登录页`,
    );
    assert(
      rootText().includes('登录 Arkiv 资源管理系统'),
      `§8.2 未登录访问 ${pagePath} 展示中文登录页而非受保护内容`,
    );
    unmountRoot();
    await tick(40);
  }

  // ---- 已登录：同步真实子管理员会话到 jsdom，注入进度/失败行为 ----
  const sessionPair = `${sessionCookieName}=${subClient.getCookies().get(sessionCookieName)}`;
  const csrfPair = subClient.getCookies().has(csrfCookieName)
    ? `${csrfCookieName}=${subClient.getCookies().get(csrfCookieName)}`
    : '';
  bridgeSessionPair = sessionPair;
  bridgeCsrfPair = csrfPair;
  for (const pair of [sessionPair, csrfPair]) {
    if (pair) dom.cookieJar.setCookieSync(`${pair}; Path=/`, base);
  }

  let progressGateResolve;
  const progressGate = new Promise((resolveGate) => {
    progressGateResolve = resolveGate;
  });
  let progressGateReleased = false;
  releaseProgressGate = () => {
    if (!progressGateReleased) {
      progressGateReleased = true;
      progressGateResolve();
    }
  };
  let progressHeld = false;
  let retryAttempts = 0;
  let activeDirect = 0;
  let maxConcurrentDirect = 0;
  const nativeXhrSend = window.XMLHttpRequest.prototype.send;
  window.XMLHttpRequest.prototype.send = function patchedSend(body) {
    let fileName = '';
    try {
      if (body && typeof body.get === 'function') {
        const file = body.get('file');
        if (file && typeof file.name === 'string') fileName = file.name;
      }
    } catch {
      // 非 FormData 请求保持原名
    }
    activeDirect += 1;
    maxConcurrentDirect = Math.max(maxConcurrentDirect, activeDirect);
    let decremented = false;
    const decrementOnce = () => {
      if (!decremented) {
        decremented = true;
        activeDirect -= 1;
      }
    };
    this.addEventListener('loadend', decrementOnce, { once: true });

    if (fileName.includes('进度观察') && !progressHeld) {
      progressHeld = true;
      this.upload.dispatchEvent(
        new window.ProgressEvent('progress', { lengthComputable: true, loaded: 50, total: 100 }),
      );
      progressGate.then(() => {
        nativeXhrSend.apply(this, [body]);
      });
      return;
    }
    if (fileName.includes('失败重试') && retryAttempts === 0) {
      retryAttempts = 1;
      setTimeout(() => {
        decrementOnce();
        this.dispatchEvent(new window.ProgressEvent('error'));
      }, 30);
      return;
    }
    nativeXhrSend.apply(this, [body]);
  };

  const container = document.getElementById('root');
  root = createRoot(container);
  const uploadedNames = [];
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
          React.createElement(UploadPanel, {
            onUploaded: (result) => {
              uploadedEvents += 1;
              uploadedNames.push(result?.originalName ?? '');
            },
          }),
        ),
      ),
    ),
  );
  await waitFor(
    () => Boolean(document.querySelector('[data-testid="upload-dropzone"]')),
    'UploadPanel 配置加载完成',
  );

  const textarea = document.querySelector('textarea');
  const textareaSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  ).set;
  textareaSetter.call(textarea, panelRemark);
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));

  const progressFileName = `进度观察-${probeId}.pdf`;
  const retryFileName = `失败重试-${probeId}.txt`;
  const normalFileName = `多文件-${probeId}.png`;
  const illegalFileName = `非法-${probeId}.exe`;
  const makeFile = (name, bytes, mime) =>
    new window.File([bytes], name, { type: mime, lastModified: Date.now() });
  const panelFiles = [
    makeFile(progressFileName, pdfContent, 'application/pdf'),
    makeFile(retryFileName, Buffer.from(`重试样本 ${tag}`, 'utf8'), 'text/plain'),
    makeFile(normalFileName, pngContent, 'image/png'),
    makeFile(illegalFileName, Buffer.from('MZ illegal exe', 'utf8'), 'application/octet-stream'),
  ];
  const fileInput = document.querySelector('[data-testid="upload-input"]');
  Object.defineProperty(fileInput, 'files', { configurable: true, value: panelFiles });
  fileInput.dispatchEvent(new window.Event('change', { bubbles: true }));

  await waitFor(
    () =>
      rootText().includes(progressFileName) &&
      rootText().includes('50%') &&
      rootText().includes('上传中'),
    '多文件上传进度 50% 与上传中状态',
  );
  const progressText = rootText();
  assert(
    progressText.includes(progressFileName) &&
      progressText.includes('50%') &&
      progressText.includes('上传中') &&
      Boolean(document.querySelector('.ant-progress, [role="progressbar"]')),
    '§8.5 多文件队列实时展示进度条、50% 百分比与「上传中」状态',
  );
  assert(
    progressText.includes(`上传队列（4）`),
    '§8.5 多文件一次选择 4 个文件全部进入上传队列（队列计数 4）',
  );

  const findRetryButton = () =>
    [...document.querySelectorAll('button')].find(
      (button) => (button.textContent ?? '').trim() === '重试',
    );
  await waitFor(
    () =>
      rootText().includes('网络连接失败') &&
      rootText().includes('不支持的文件类型「.exe」') &&
      Boolean(findRetryButton()),
    '失败提示、非法格式提示与重试按钮可见',
  );
  assert(
    rootText().includes('网络连接失败') && Boolean(findRetryButton()),
    '§8.5 上传失败展示明确网络错误提示与可点击的「重试」按钮',
  );
  assert(
    rootText().includes('不支持的文件类型「.exe」'),
    '§8.4 前端点选非法格式 .exe 明确拒绝并提示允许格式',
  );

  findRetryButton().dispatchEvent(
    new window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
  await waitFor(
    () => rootText().includes('成功 2 · 失败 1'),
    '失败文件重试成功且其他文件不受影响（成功 2 · 失败 1）',
  );
  assert(
    rootText().includes('成功 2 · 失败 1'),
    '§8.5 点击「重试」后失败文件上传成功，进度中文件与非法格式项互不影响（成功 2 · 失败 1）',
  );

  releaseProgressGate();
  await waitFor(
    () => rootText().includes('成功 3 · 失败 1'),
    '全部有效文件上传成功（成功 3 · 失败 1）',
  );
  assert(
    rootText().includes('成功 3 · 失败 1'),
    '§8.5 多文件队列最终统计正确（3 个有效文件成功、1 个非法格式失败）',
  );
  assert(maxConcurrentDirect >= 2, `§8.5 多文件并发上传生效（峰值并发 ${maxConcurrentDirect}）`);
  assert(
    uploadedEvents === 3 && uploadedNames.length === 3,
    `§8.5 3 个成功文件均触发 onUploaded 回调（${uploadedNames.sort().join(', ')}）`,
  );

  unmountRoot();
  await tick(80);

  const [panelRows] = await connection.execute(
    `SELECT original_name, extension, remark, size, uploader_id
     FROM resources WHERE uploader_id = ? AND original_name IN (?, ?, ?)`,
    [subUser, progressFileName, retryFileName, normalFileName],
  );
  assert(
    panelRows.length === 3 &&
      panelRows.every((row) => row.remark === panelRemark && row.uploader_id === subUser),
    '§8.5 面板多文件上传结果落库 3 条且备注/上传者正确',
  );
  const [illegalRows] = await connection.execute(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ? AND original_name LIKE ?',
    [subUser, `非法-%`],
  );
  assert(Number(illegalRows[0].c) === 0, '§8.4 非法格式文件未写入资源表');
  const [totalRows] = await connection.execute(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
    [subUser],
  );
  assert(
    Number(totalRows[0].c) === 8,
    '§8.4/8.5 上传后资源总数 8 条（5 种常见格式 + 面板 3 个成功文件，拒绝项不落库）',
  );

  // ---- 列表页 UI：真实 App 登录态渲染 ResourcesPage ----
  await renderApp('/resources');
  const expectedListNames = [
    ...formatCases.map((item) => item.name),
    progressFileName,
    retryFileName,
    normalFileName,
  ];
  await waitFor(
    () => expectedListNames.every((name) => rootText().includes(name)),
    '资源列表页展示全部 8 个新上传资源',
  );
  assert(currentPath === '/resources', '§8.2 已登录会话可正常进入受保护资源页面');
  const tableRows = [...document.querySelectorAll('.ant-table-tbody tr.ant-table-row')];
  const findRow = (name) => tableRows.find((row) => (row.textContent ?? '').includes(name));
  const allRowsFound = expectedListNames.every((name) => Boolean(findRow(name)));
  assert(allRowsFound, '§8.5 上传完成后列表页可见全部 8 个新上传资源');
  const pdfRow = findRow(`验收-合同-${probeId}.pdf`);
  const wordRow = findRow(`验收-方案-${probeId}.docx`);
  const excelRow = findRow(`验收-台账-${probeId}.xlsx`);
  const imageRow = findRow(`验收-图片-${probeId}.png`);
  const videoRow = findRow(`验收-演示-${probeId}.mp4`);
  const panelRow = findRow(progressFileName);
  assert(
    Boolean(pdfRow) &&
      pdfRow.textContent.includes('PDF') &&
      pdfRow.textContent.includes(subUser) &&
      pdfRow.textContent.includes(apiRemark) &&
      pdfRow.textContent.includes(`${pdfContent.length} B`),
    '§8.5 列表行元信息正确（PDF：类型/大小/上传者/备注）',
  );
  assert(
    Boolean(wordRow) && wordRow.textContent.includes('Word'),
    '§8.5 列表行元信息正确（Word 分类标签）',
  );
  assert(
    Boolean(excelRow) && excelRow.textContent.includes('Excel'),
    '§8.5 列表行元信息正确（Excel 分类标签）',
  );
  assert(
    Boolean(imageRow) && imageRow.textContent.includes('图片'),
    '§8.5 列表行元信息正确（图片分类标签）',
  );
  assert(
    Boolean(videoRow) && videoRow.textContent.includes('视频'),
    '§8.5 列表行元信息正确（MP4 视频分类标签）',
  );
  assert(
    Boolean(panelRow) &&
      panelRow.textContent.includes('PDF') &&
      panelRow.textContent.includes(subUser) &&
      panelRow.textContent.includes(panelRemark),
    '§8.5 面板上传文件在列表页展示且备注/上传者正确',
  );
  assert(!rootText().includes(illegalFileName), '§8.5 非法格式文件未出现在资源列表中');

  if (failures.length) {
    console.error(`T-15.2 主链路演示与账号验收探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log(
      `T-15.2 主链路演示与账号验收探针全部通过（§8.2 / §8.3 / §8.4 / §8.5，${passed} 项断言）`,
    );
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  releaseProgressGate();
  if (root) {
    root.unmount();
    root = undefined;
  }
  if (vite) await vite.close().catch(() => {});
  if (dom) dom.window.close();
  await stopChild(child);
  if (connection) {
    await cleanupDb(connection, [superUser, subUser, createdUser]);
    await connection.end().catch(() => {});
  }
  await tick(100);
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // 忽略临时目录清理失败（位于系统临时目录，按唯一前缀隔离）
  }
  // jsdom / Vite SSR 可能仍持有句柄，清理完成后显式退出，避免探针挂起
  process.exit(process.exitCode ?? 0);
}
