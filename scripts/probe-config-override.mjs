#!/usr/bin/env node
/**
 * T-15.1 本地启动与配置改动生效探针（§8.1 / §8.14 / §6.5）
 *
 * 自包含验证「改配置 + 重启即生效」，不触碰仓库默认 storage/ 与 temp/：
 * 1. 覆盖端口 SERVER_PORT / WEB_PORT + 存储路径 STORAGE_ROOT / STORAGE_TEMP_DIR +
 *    MySQL 连接 DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD + 上传限制
 *    UPLOAD_MAX_FILE_SIZE_BYTES / UPLOAD_CHUNK_THRESHOLD_BYTES / UPLOAD_CHUNK_SIZE_BYTES /
 *    UPLOAD_CHUNK_CONCURRENCY / UPLOAD_TASK_TTL_HOURS 启动真实后端与 Vite 前端；
 * 2. 验证 /health 就绪且 db=up、/api/uploads/config 下发覆盖值、超限与阈值拒绝使用新值、
 *    分片任务过期时间按新 TTL 计算、直传文件与分片临时目录落在新路径、Vite 端口与代理指向新后端端口；
 * 3. 负向验证：DB_PORT 改为不可达端口时 /health 返回 db=down；非法配置启动直接失败并打印字段原因。
 *
 * 用法：`node scripts/probe-config-override.mjs`（需先构建 @arkiv/server，且本机 MySQL 已启动、.env 已配置）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const MB = 1024 * 1024;

const PORT = 3271;
const WEB_PORT = 3272;
const DB_DOWN_PORT = 3273;
const INVALID_CONFIG_PORT = 3274;
const SESSION_COOKIE = process.env.SESSION_COOKIE_NAME || 'arkiv_session';

const MAX_FILE_SIZE = 12 * MB;
const CHUNK_THRESHOLD = 4 * MB;
const CHUNK_SIZE = 2 * MB;
const CHUNK_CONCURRENCY = 3;
const TASK_TTL_HOURS = 2;

const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_cfg_${probeId}`;
const password = 'ProbePass#2026';
const workDir = join(tmpdir(), `arkiv-config-probe-${probeId}`);
const storageRoot = join(workDir, 'storage');
const tempRoot = join(workDir, 'temp');
const children = new Set();

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 20) => new Promise((resolveTick) => setTimeout(resolveTick, ms));

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function spawnServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      DB_HOST: db.host,
      DB_PORT: String(db.port),
      DB_NAME: db.name,
      DB_USER: db.user,
      DB_PASSWORD: db.password,
      LOG_LEVEL: 'silent',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.once('exit', () => children.delete(child));
  return { child, stderr: () => stderr };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.kill('SIGTERM');
  const graceful = await Promise.race([exited.then(() => true), tick(4000).then(() => false)]);
  if (!graceful) {
    child.kill('SIGKILL');
    await Promise.race([exited, tick(3000)]);
  }
}

async function fetchHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitHealthy(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await fetchHealth(port);
    if (body) return body;
    await tick(200);
  }
  throw new Error(`服务端口 ${port} 在 ${timeoutMs}ms 内未就绪`);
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

  const ensureCsrf = async () => {
    if (csrfToken) return;
    const res = await fetch(`${baseUrl}/${prefix}/auth/csrf`);
    storeCookies(res);
    const body = await res.json().catch(() => null);
    csrfToken = body?.data?.csrfToken ?? '';
  };

  const request = async (method, path, options = {}) => {
    const headers = { ...(options.headers ?? {}) };
    if (method !== 'GET' && method !== 'HEAD') {
      await ensureCsrf();
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    }
    if (cookies.size > 0) headers.Cookie = cookieHeader();
    let body = options.body;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}/${prefix}${path}`, { method, headers, body });
    storeCookies(res);
    return res;
  };

  const json = async (method, path, body) => {
    const res = await request(method, path, body === undefined ? {} : { body });
    return { status: res.status, body: await res.json() };
  };

  return {
    ensureCsrf,
    get: (path) => json('GET', path),
    post: (path, body) => json('POST', path, body),
    delete: (path) => json('DELETE', path),
    postForm: async (path, form) => {
      const res = await request('POST', path, { body: form });
      return { status: res.status, body: await res.json() };
    },
    getConfig: () => json('GET', '/uploads/config'),
    login: async (name, pwd) => {
      const result = await json('POST', '/auth/login', { username: name, password: pwd });
      return { ...result, hasSessionCookie: cookies.has(SESSION_COOKIE) };
    },
  };
}

const CHUNKED_CONTENT_SIZE = 4 * MB + 1024;
const chunkedContent = Buffer.alloc(CHUNKED_CONTENT_SIZE, 0x41);
const chunkHashes = [
  sha256Hex(chunkedContent.subarray(0, CHUNK_SIZE)),
  sha256Hex(chunkedContent.subarray(CHUNK_SIZE, CHUNK_SIZE * 2)),
  sha256Hex(chunkedContent.subarray(CHUNK_SIZE * 2)),
];
const chunkedName = `probe config ${probeId}.zip`;
const chunkedHash = sha256Hex(chunkedContent);
const chunkedFileKey = sha256Hex(
  `${chunkedName.toLowerCase()}|${CHUNKED_CONTENT_SIZE}|0|${chunkedHash}`,
);
const chunkedInitPayload = {
  fileKey: chunkedFileKey,
  name: chunkedName,
  size: CHUNKED_CONTENT_SIZE,
  mime: 'application/zip',
  lastModified: 0,
  chunkSize: CHUNK_SIZE,
  totalChunks: 3,
  chunkHashes,
};

async function uploadDirect(client, filename, content, mime = 'text/plain') {
  const form = new FormData();
  form.append('file', new Blob([content], { type: mime }), filename);
  return client.postForm('/uploads/direct', form);
}

let connection;
let mainServer;
let dbDownServer;
let invalidServer;
let viteServer;
let savedViteEnv;

try {
  if (!existsSync(join(ROOT, 'apps', 'server', 'dist', 'main.js'))) {
    throw new Error('未找到 apps/server/dist/main.js，请先执行 npm run build -w @arkiv/server');
  }
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });

  // ---- 正向：全量覆盖配置后启动，重启即生效 ----
  mainServer = spawnServer(PORT, {
    SERVER_PORT: String(PORT),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
    UPLOAD_MAX_FILE_SIZE_BYTES: String(MAX_FILE_SIZE),
    UPLOAD_CHUNK_THRESHOLD_BYTES: String(CHUNK_THRESHOLD),
    UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
    UPLOAD_CHUNK_CONCURRENCY: String(CHUNK_CONCURRENCY),
    UPLOAD_TASK_TTL_HOURS: String(TASK_TTL_HOURS),
  });
  const health = await waitHealthy(PORT);
  assert(health.app === 'ok' && health.db === 'up', `SERVER_PORT=${PORT} 启动就绪且 /health db=up`);
  assert(PORT !== dbDefaults.port, `端口配置覆盖默认 ${rawConfig.server.port} → ${PORT}`);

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

  const client = createApiClient(`http://127.0.0.1:${PORT}`, apiPrefix);
  const login = await client.login(username, password);
  assert(
    login.status === 200 && login.hasSessionCookie,
    `DB_* 显式连接配置下账号可登录（${db.name}）`,
  );

  const configRes = await client.getConfig();
  const cfg = configRes.body.data ?? {};
  assert(
    configRes.status === 200 &&
      cfg.maxFileSizeBytes === MAX_FILE_SIZE &&
      cfg.chunkThresholdBytes === CHUNK_THRESHOLD &&
      cfg.chunkSizeBytes === CHUNK_SIZE &&
      cfg.chunkConcurrency === CHUNK_CONCURRENCY,
    'GET /api/uploads/config 下发覆盖后的上限/阈值/分片大小/并发',
  );

  // 超上限拒绝（12MB + 1），提示使用覆盖后的具体上限
  const tooLarge = await client.post('/uploads/init', {
    ...chunkedInitPayload,
    fileKey: sha256Hex(`too-large-${probeId}`),
    name: `too large ${probeId}.zip`,
    size: MAX_FILE_SIZE + 1,
    chunkSize: CHUNK_SIZE,
    totalChunks: Math.ceil((MAX_FILE_SIZE + 1) / CHUNK_SIZE),
    chunkHashes: chunkHashes.slice(0, Math.ceil((MAX_FILE_SIZE + 1) / CHUNK_SIZE)),
  });
  assert(
    tooLarge.status === 413 &&
      tooLarge.body.code === 1003 &&
      String(tooLarge.body.message).includes('12 MB'),
    `超上限初始化返回 413/1003 且提示覆盖后的上限 12 MB（${tooLarge.body.message}）`,
  );

  // 旧分片大小（默认 5MB）被拒，确认分片大小覆盖生效
  const wrongChunkSize = await client.post('/uploads/init', {
    ...chunkedInitPayload,
    fileKey: sha256Hex(`wrong-chunk-${probeId}`),
    name: `wrong chunk ${probeId}.zip`,
    chunkSize: 5 * MB,
    totalChunks: Math.ceil(CHUNKED_CONTENT_SIZE / (5 * MB)),
    chunkHashes: chunkHashes.slice(0, 1),
  });
  assert(
    wrongChunkSize.status === 400 &&
      wrongChunkSize.body.code === 1008 &&
      String(wrongChunkSize.body.message).includes('分片大小'),
    `初始化使用 5MB 分片被拒（400/1008 分片大小），覆盖后的分片大小 2MB 生效`,
  );

  // 分片任务：TTL/CONCURRENCY/临时目录覆盖生效
  const initRes = await client.post('/uploads/init', chunkedInitPayload);
  const initTask = initRes.body.data ?? {};
  const ttlMs = new Date(initTask.expiresAt).getTime() - Date.now();
  assert(
    initRes.status === 200 &&
      initTask.status === 'INIT' &&
      ttlMs > 1.9 * 3600_000 &&
      ttlMs <= 2.01 * 3600_000,
    `UPLOAD_TASK_TTL_HOURS=${TASK_TTL_HOURS} 生效（expiresAt 约 ${(ttlMs / 3600_000).toFixed(2)} 小时后）`,
  );
  const taskDir = join(tempRoot, initTask.uploadId);
  assert(
    existsSync(taskDir) && !existsSync(join(ROOT, 'temp', initTask.uploadId)),
    '分片临时目录落在 STORAGE_TEMP_DIR 覆盖路径，而非仓库默认 temp/',
  );
  const cancelRes = await client.post(`/uploads/${initTask.uploadId}/cancel`, {
    uploadId: initTask.uploadId,
  });
  assert(cancelRes.status === 200 && !existsSync(taskDir), '取消任务后覆盖路径下的临时目录被清理');

  // 直传阈值覆盖：4MB + 1 直传被拒绝并引导走分片
  const overThreshold = await uploadDirect(
    client,
    `over-threshold-${probeId}.txt`,
    Buffer.alloc(CHUNK_THRESHOLD + 1, 0x42),
  );
  assert(
    overThreshold.status === 400 &&
      String(overThreshold.body.message).includes('分片') &&
      String(overThreshold.body.message).includes('4 MB'),
    `直传超过覆盖阈值 4MB 被拒并引导分片（${overThreshold.body.message}）`,
  );

  // 直传文件落在覆盖后的 STORAGE_ROOT
  const directContent = Buffer.from(`config override probe ${probeId}`, 'utf8');
  const directRes = await uploadDirect(client, `config ${probeId}.txt`, directContent);
  const resource = directRes.body.data ?? {};
  assert(
    directRes.status === 200 &&
      resource.originalName === `config ${probeId}.txt` &&
      resource.size === directContent.length,
    '覆盖配置下小文件直传成功且元信息正确',
  );
  assert(
    existsSync(join(storageRoot, resource.storedName)) &&
      !existsSync(join(ROOT, 'storage', resource.storedName)),
    '最终文件落在 STORAGE_ROOT 覆盖路径，而非仓库默认 storage/',
  );
  assert(
    existsSync(join(storageRoot, 'direct')) &&
      readdirSync(join(storageRoot, 'direct')).length === 0,
    '直传临时目录 direct/ 无残留 .part',
  );
  const deleteRes = await client.delete(`/resources/${resource.id}`);
  assert(
    deleteRes.status === 200 && !existsSync(join(storageRoot, resource.storedName)),
    '覆盖路径下资源删除后文件同步清理',
  );

  // 前端端口 WEB_PORT + Vite 代理指向覆盖后的后端端口 SERVER_PORT
  savedViteEnv = {
    WEB_PORT: process.env.WEB_PORT,
    SERVER_PORT: process.env.SERVER_PORT,
  };
  process.env.WEB_PORT = String(WEB_PORT);
  process.env.SERVER_PORT = String(PORT);
  const { createServer } = await import('vite');
  viteServer = await createServer({
    root: resolve(ROOT, 'apps/web'),
    configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
    logLevel: 'error',
  });
  await viteServer.listen();
  const webRoot = await fetch(`http://127.0.0.1:${WEB_PORT}/`, {
    signal: AbortSignal.timeout(5000),
  });
  const webHtml = await webRoot.text();
  assert(
    webRoot.status === 200 && webHtml.includes('id="root"'),
    `WEB_PORT=${WEB_PORT} 前端开发服务器启动并返回页面`,
  );
  const proxiedHealth = await fetch(`http://127.0.0.1:${WEB_PORT}/health`, {
    signal: AbortSignal.timeout(5000),
  });
  const proxiedBody = await proxiedHealth.json();
  assert(
    proxiedHealth.status === 200 && proxiedBody.app === 'ok' && proxiedBody.db === 'up',
    `Vite 代理按 SERVER_PORT=${PORT} 转发 /health 成功`,
  );
  await viteServer.close();
  viteServer = undefined;

  // ---- 负向 1：DB_PORT 不可达 → 启动成功但 /health db=down，证明连接配置被读取 ----
  dbDownServer = spawnServer(DB_DOWN_PORT, { DB_PORT: '1' });
  const downHealth = await waitHealthy(DB_DOWN_PORT);
  assert(
    downHealth.app === 'ok' && downHealth.db === 'down',
    'DB_PORT=1 不可达时 /health 返回 app=ok、db=down（MySQL 连接配置生效）',
  );

  // ---- 负向 2：非法配置启动即失败并输出字段原因（FR-70 / §6.4） ----
  invalidServer = spawnServer(INVALID_CONFIG_PORT, {
    UPLOAD_MAX_FILE_SIZE_BYTES: String(1 * MB),
  });
  const invalidExit = await new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit('timeout'), 10000);
    invalidServer.child.once('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
  assert(
    invalidExit !== 0 &&
      invalidExit !== 'timeout' &&
      invalidServer.stderr().includes('配置校验失败') &&
      invalidServer.stderr().includes('单文件上限必须大于分片触发阈值'),
    `非法配置启动失败并打印具体字段原因（exit=${String(invalidExit)}）`,
  );

  if (failures.length) {
    console.error(`T-15.1 本地启动与配置改动生效探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-15.1 本地启动与配置改动生效探针全部通过（§8.1 / §8.14 / §6.5）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (savedViteEnv) {
    for (const [key, value] of Object.entries(savedViteEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  if (viteServer) await viteServer.close().catch(() => {});
  await Promise.all(
    [mainServer, dbDownServer, invalidServer].map((server) => stopChild(server?.child)),
  );
  for (const child of children) await stopChild(child);
  if (connection) {
    await connection
      .execute(
        `DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)`,
        [username],
      )
      .catch(() => {});
    await connection
      .execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [username])
      .catch(() => {});
    await connection
      .execute('DELETE FROM resources WHERE uploader_id = ?', [username])
      .catch(() => {});
    await connection
      .execute('DELETE FROM audit_logs WHERE actor = ? OR actor LIKE ?', [username, `${username}%`])
      .catch(() => {});
    await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]).catch(() => {});
    await connection.execute('DELETE FROM users WHERE id = ?', [username]).catch(() => {});
    await connection.end().catch(() => {});
  }
  await tick(100);
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // 忽略临时目录清理失败（位于系统临时目录，按唯一前缀隔离）
  }
}
