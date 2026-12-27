#!/usr/bin/env node
/**
 * T-5.10 分片接口统一接入横切能力端到端探针（§5.4 统一鉴权、限流、结构化日志）
 *
 * 启动真实后端（3121）与独立日志/临时目录（`LOG_FILE` + `LOG_SLOW_REQUEST_MS=1`），覆盖：
 * - 5 个分片接口（init / progress / chunks / merge / cancel）未登录全部 401
 * - 除 init 外 4 个接口他人操作统一 403；init 归属隔离（B 创建任务 A 不可见）
 * - 上传桶与分片桶限流 429
 * - 应用日志可按 upload_id 还原完整生命周期：
 *   upload.init → upload.chunk_received → http.request → upload.merge_completed
 *   → upload.task_slow；取消链路 upload.cancelled + upload.task_exception
 * - 所有带 uploadId 的日志均含 requestId；日志不泄露磁盘路径、密码或 cookie
 *
 * 用法：`node scripts/probe-upload-crosscutting.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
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
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
  database: process.env.DB_NAME || dbDefaults.name,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3121;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_xcut_a_${probeId}`;
const userB = `__probe_xcut_b_${probeId}`;
const userC = `__probe_xcut_c_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-xcut-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-xcut-temp-${probeId}`);
const logFile = join(tempRoot, 'app.log');
const MB = 1024 * 1024;
const chunkSize = 20 * MB;
const smallSize = 21 * MB;
const totalChunks = 2;
const lastModified = 1760000000000;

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
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
    LOG_FILE: logFile,
    LOG_SLOW_REQUEST_MS: '1',
    UPLOAD_CHUNK_SIZE_BYTES: String(chunkSize),
    UPLOAD_MAX_CHUNK_SIZE_BYTES: String(chunkSize),
    RATE_LIMIT_CHUNK_MAX: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

let conn;
try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  for (const username of [userA, userB, userC]) {
    await conn.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, hash],
    );
  }
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  async function login(username) {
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
    const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
    const sessionCookie = `${sessionName}=${encodeURIComponent(
      cookieValue(loginRes.headers.get('set-cookie'), sessionName),
    )}`;
    return { csrfToken, cookie: `${csrfCookie}; ${sessionCookie}` };
  }
  const authA = await login(userA);
  const authB = await login(userB);
  const authC = await login(userC);
  const anonWithCsrf = { cookie: authA.cookie.split(';')[0], csrfToken: authA.csrfToken };

  async function postJson(path, body, auth = authA) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: auth?.cookie ?? '',
        'X-CSRF-Token': auth?.csrfToken ?? '',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  async function getJson(path, auth = authA) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      headers: { Cookie: auth?.cookie ?? '', 'X-CSRF-Token': auth?.csrfToken ?? '' },
    });
    return { status: res.status, body: await res.json() };
  }
  async function uploadChunk(uploadId, index, data, auth = authA) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=${index}&hash=${sha256Hex(data)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: auth?.cookie ?? '',
          'X-CSRF-Token': auth?.csrfToken ?? '',
        },
        body: data,
      },
    );
    return { status: res.status, body: await res.json() };
  }

  const data0 = Buffer.alloc(chunkSize, 0x41);
  const data1 = Buffer.alloc(MB, 0x42);
  const overallHash = sha256Hex(Buffer.concat([data0, data1]));
  const fileKey = sha256Hex(`probe-xcut.pdf|${smallSize}|${lastModified}|${overallHash}`);
  const chunkHashes = Array.from({ length: totalChunks }, () => sha256Hex(Buffer.from('dummy')));
  const initBody = {
    fileKey,
    name: 'probe-xcut.pdf',
    size: smallSize,
    mime: 'application/pdf',
    lastModified,
    chunkSize,
    totalChunks,
    chunkHashes,
  };
  const fileKeyB = sha256Hex(`probe-xcut-b.pdf|${smallSize}|${lastModified}|${overallHash}`);
  const initBodyB = {
    ...initBody,
    name: 'probe-xcut-b.pdf',
    fileKey: fileKeyB,
  };

  const initA = await postJson('/uploads/init', initBody);
  assert(initA.body.code === 0, 'A 初始化任务成功');
  const uploadId = initA.body.data.uploadId;
  const initB = await postJson('/uploads/init', initBodyB, authB);
  assert(initB.body.code === 0, 'B 初始化任务成功');
  const uploadIdB = initB.body.data.uploadId;

  // 1. 5 个接口未登录全部 401
  const unauthCases = [
    ['init', () => postJson('/uploads/init', initBody, anonWithCsrf)],
    ['progress', () => getJson(`/uploads/${uploadId}/progress`, anonWithCsrf)],
    ['chunks', () => uploadChunk(uploadId, 0, data0, anonWithCsrf)],
    [
      'merge',
      () => postJson(`/uploads/${uploadId}/merge`, { fileHash: overallHash }, anonWithCsrf),
    ],
    ['cancel', () => postJson(`/uploads/${uploadId}/cancel`, {}, anonWithCsrf)],
  ];
  for (const [name, call] of unauthCases) {
    const res = await call();
    assert(res.status === 401 && res.body.code === 401, `未登录调用 ${name} 返回 401`);
  }

  // 2. 越权：4 个带 upload_id 接口统一 403；init 按上传者隔离
  const crossCases = [
    ['progress', () => getJson(`/uploads/${uploadId}/progress`, authB)],
    ['chunks', () => uploadChunk(uploadId, 0, data0, authB)],
    ['merge', () => postJson(`/uploads/${uploadId}/merge`, { fileHash: overallHash }, authB)],
    ['cancel', () => postJson(`/uploads/${uploadId}/cancel`, {}, authB)],
  ];
  for (const [name, call] of crossCases) {
    const res = await call();
    assert(res.status === 403 && res.body.code === 403, `B 越权操作 A 的 ${name} 返回 403`);
  }
  const [[ownerRow]] = await conn.query('SELECT uploader_id FROM upload_tasks WHERE id = ?', [
    uploadIdB,
  ]);
  assert(ownerRow.uploader_id === userB, 'init 按会话上传者归属隔离');
  assert(
    (await postJson('/uploads/init', initBody, authB)).body.data.uploadId !== uploadId,
    'B 用相同 fileKey 初始化不会复用 A 的任务',
  );

  // 3. 限流：分片桶与上传桶 429
  assert((await uploadChunk(uploadId, 0, data0)).body.code === 0, 'A 上传分片 0 成功');
  assert((await uploadChunk(uploadId, 1, data1)).body.code === 0, 'A 上传分片 1 成功');
  const chunkLimited = await uploadChunk(uploadId, 0, data0);
  assert(chunkLimited.status === 429 && chunkLimited.body.code === 429, '分片桶超过阈值返回 429');
  let uploadLimited = false;
  for (let i = 0; i < 35; i += 1) {
    const res = await getJson('/uploads/config', authC);
    if (res.status === 429 && res.body.code === 429) {
      uploadLimited = true;
      break;
    }
  }
  assert(uploadLimited, '上传桶超过阈值返回 429');

  // 4. 完整生命周期日志（含慢任务与异常任务）
  const merged = await postJson(`/uploads/${uploadId}/merge`, { fileHash: overallHash });
  assert(merged.body.code === 0 && merged.body.data.resource?.sha256 === overallHash, 'A 合并成功');
  assert(
    (await postJson(`/uploads/${uploadId}/cancel`, {}, authB)).body.code === 403,
    'B 对已完成任务取消返回 403（触发异常任务日志）',
  );

  const cancelId = uploadIdB;
  assert((await uploadChunk(cancelId, 0, data0, authB)).body.code === 0, 'B 上传分片 0 成功');
  assert(
    (await postJson(`/uploads/${cancelId}/cancel`, {}, authB)).body.code === 0,
    'B 取消任务成功',
  );
  assert(
    (await postJson(`/uploads/${cancelId}/merge`, { fileHash: overallHash }, authB)).body.code ===
      403,
    '取消后合并返回 403（触发异常任务日志）',
  );

  // 等待 pino 异步落盘
  await new Promise((r) => setTimeout(r, 500));
  const logLines = readFileSync(logFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const linesFor = (id) => logLines.filter((line) => line.uploadId === id);
  const eventsFor = (id) => new Set(linesFor(id).map((line) => line.event));
  const lifecycleEvents = eventsFor(uploadId);
  for (const event of [
    'upload.init',
    'upload.chunk_received',
    'http.request',
    'upload.merge_completed',
    'upload.task_slow',
  ]) {
    assert(lifecycleEvents.has(event), `生命周期日志含 ${event}（可按 upload_id 检索）`);
  }
  const cancelEvents = eventsFor(cancelId);
  for (const event of [
    'upload.init',
    'upload.chunk_received',
    'upload.cancelled',
    'upload.task_exception',
  ]) {
    assert(cancelEvents.has(event), `取消链路日志含 ${event}`);
  }
  assert(
    linesFor(uploadId).every(
      (line) => typeof line.requestId === 'string' && line.requestId.length > 0,
    ),
    '所有 uploadId 日志均关联 requestId',
  );
  const exceptionLine = linesFor(cancelId).find((line) => line.event === 'upload.task_exception');
  assert(
    exceptionLine?.status === 403 && typeof exceptionLine.durationMs === 'number',
    '异常任务日志含 status 与 durationMs',
  );
  // 堆栈仅写服务端应用日志（T-2.1/T-2.2 约定），绝不进入 HTTP 响应；
  // 应用日志本身不得泄露绝对磁盘路径或密码/会话凭据。
  const sensitiveLeak = logLines.some(
    (line) =>
      String(line.msg ?? '').includes(storageRoot) ||
      String(line.msg ?? '').includes(tempRoot) ||
      String(line.url ?? '').includes(password) ||
      Boolean(line.cookie) ||
      Boolean(line.password),
  );
  assert(!sensitiveLeak, '应用日志不泄露绝对磁盘路径、密码或会话凭据');

  // 5. 清理探针资源
  await postJson(`/uploads/${uploadId}/cancel`, {}, authA);
  await postJson(`/uploads/${cancelId}/cancel`, {}, authB);
} finally {
  if (conn) {
    for (const username of [userA, userB, userC]) {
      const [[u]] = await conn.query('SELECT id FROM users WHERE username = ?', [username]);
      if (!u) continue;
      await conn.execute('DELETE FROM resources WHERE uploader_id = ?', [u.id]);
      await conn.execute('DELETE FROM audit_logs WHERE user_id = ?', [u.id]);
      await conn.execute('DELETE FROM sessions WHERE user_id = ?', [u.id]);
      await conn.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [u.id]);
      await conn.execute('DELETE FROM users WHERE id = ?', [u.id]);
    }
    await conn.end().catch(() => {});
  }
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  rmSync(storageRoot, { recursive: true, force: true });
  rmSync(tempRoot, { recursive: true, force: true });
}

if (failures.length) {
  console.error(
    `\nT-5.10 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.10 分片接口横切能力探针全部通过。');
