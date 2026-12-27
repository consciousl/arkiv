#!/usr/bin/env node
/**
 * T-7.8 越权操作他人上传任务探针（§3 权限实现要求 / §5.3 第 9 行）
 *
 * 覆盖：
 * - A（子管理员）创建并部分上传任务；B（子管理员）与 C（超管）携带 A 的 upload_id 调
 *   进度/分片/合并/取消 4 个接口全部返回 403；B 用相同 fileKey 初始化只拿到自己的新任务，
 *   无法接管 A 的任务（初始化接口也按上传者隔离）→ 5 个接口均不越权；
 * - 他人任务与不存在任务的响应体完全一致（code / message / data），不泄露任务是否存在；
 * - 越权请求不产生任何副作用：任务行、分片登记、临时目录文件、resources 均不变；
 * - A 自身流程不受影响：补传剩余分片后合并成功、文件字节一致、resources 仅一条。
 *
 * 用法：`node scripts/probe-task-ownership.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
  database: process.env.DB_NAME || dbDefaults.name,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3137;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_own_a_${probeId}`;
const userB = `__probe_own_b_${probeId}`;
const userC = `__probe_own_c_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-own-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-own-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-own-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
const MISSING_ID = 'nonexistent0000000000000001';

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}

let conn;
let child = null;
let childExit = Promise.resolve();
function spawnServer() {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      LOG_FILE: logFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  childExit = new Promise((resolveExit) => child.once('exit', resolveExit));
}
async function killServer(signal = 'SIGKILL') {
  if (!child || child.exitCode !== null) return;
  child.kill(signal);
  await Promise.race([childExit, tick(5000)]);
}
async function waitHealthy() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await tick(250);
  }
  throw new Error('服务端启动超时');
}
async function makeSession(name) {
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
    body: JSON.stringify({ username: name, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const cookie = `${csrfCookie}; ${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  return {
    cookie,
    csrfToken,
    jsonHeaders: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
    },
    partHeaders: {
      'Content-Type': 'application/octet-stream',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
    },
  };
}

try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  for (const [name, role] of [
    [userA, 'SUB_ADMIN'],
    [userB, 'SUB_ADMIN'],
    [userC, 'SUPER_ADMIN'],
  ]) {
    await conn.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [name, name, hash, role],
    );
  }

  spawnServer();
  await waitHealthy();
  const sessionA = await makeSession(userA);
  const sessionB = await makeSession(userB);
  const sessionC = await makeSession(userC);

  const content = makeContent('own-a---');
  const size = content.length;
  const overallHash = sha256Hex(content);
  const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
    sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const fileKey = sha256Hex(`T-7.8-A.pdf|${size}|${LAST_MODIFIED}|${overallHash}`.toLowerCase());
  const initBody = {
    fileKey,
    name: 'T-7.8-A.pdf',
    size,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  };
  const reqJson = async (path, init = {}) => {
    const res = await realFetch(`${base}${path}`, init);
    return { status: res.status, body: await res.json() };
  };
  const callChunk = (session, uploadId, index) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`, {
      method: 'POST',
      headers: session.partHeaders,
      body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    });
  const callMerge = (session, uploadId) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/merge`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify({ uploadId, fileHash: overallHash }),
    });
  const callProgress = (session, uploadId) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/progress`, { headers: session.jsonHeaders });
  const callCancel = (session, uploadId) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/cancel`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify({ uploadId }),
    });
  const callInit = (session, body) =>
    reqJson(`/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify(body),
    });

  // A 创建任务并上传第 0 片
  const initA = await callInit(sessionA, initBody);
  assert(initA.body.code === 0, 'A 初始化任务成功');
  const uploadIdA = initA.body.data.uploadId;
  const chunk0 = await callChunk(sessionA, uploadIdA, 0);
  assert(chunk0.body.code === 0, 'A 上传分片 0 成功');
  const [[taskBefore]] = await conn.query(
    'SELECT uploader_id, status, total_chunks, size FROM upload_tasks WHERE id = ?',
    [uploadIdA],
  );
  const taskDirA = join(tempRoot, uploadIdA);
  const dirBefore = readdirSync(taskDirA).sort();

  // 4 个带 upload_id 接口：B（子管理员）与 C（超管）越权一律 403
  const attackers = [
    ['B（子管理员）', sessionB],
    ['C（超管）', sessionC],
  ];
  const crossCases = [
    ['progress', (s, id) => callProgress(s, id)],
    ['chunks', (s, id) => callChunk(s, id, 1)],
    ['merge', (s, id) => callMerge(s, id)],
    ['cancel', (s, id) => callCancel(s, id)],
  ];
  for (const [who, session] of attackers) {
    for (const [name, call] of crossCases) {
      const res = await call(session, uploadIdA);
      assert(
        res.status === 403 && res.body.code === 403,
        `${who} 对 A 的任务调用 ${name} 返回 403`,
      );
      const missing = await call(session, MISSING_ID);
      assert(
        missing.status === 403 &&
          missing.body.code === 403 &&
          JSON.stringify(res.body) === JSON.stringify(missing.body),
        `${who} ${name}：他人任务与不存在任务响应一致，不泄露任务是否存在`,
      );
    }
  }

  // 第 5 个接口 init：B 用相同 fileKey 初始化只得到自己的新任务，不能接管 A 的任务
  const initB = await callInit(sessionB, initBody);
  assert(
    initB.body.code === 0 && initB.body.data.uploadId !== uploadIdA,
    'B 用相同 fileKey 初始化获得独立新任务（不接管 A 的 upload_id）',
  );
  const uploadIdB = initB.body.data.uploadId;
  const [[taskB]] = await conn.query('SELECT uploader_id FROM upload_tasks WHERE id = ?', [
    uploadIdB,
  ]);
  assert(taskB?.uploader_id === userB, 'B 的新任务归属于 B 自己');
  const progressB = await callProgress(sessionB, uploadIdB);
  const bUploaded =
    progressB.body.data?.uploadedChunkIndexes ?? progressB.body.data?.uploadedIndexes ?? [];
  assert(
    progressB.body.code === 0 && (!Array.isArray(bUploaded) || bUploaded.length === 0),
    'B 查看自己任务进度看不到 A 已上传的分片',
  );

  // 越权尝试后无任何副作用
  const [[taskAfter]] = await conn.query(
    'SELECT uploader_id, status, total_chunks, size FROM upload_tasks WHERE id = ?',
    [uploadIdA],
  );
  assert(
    JSON.stringify(taskAfter) === JSON.stringify(taskBefore),
    '越权请求不改变 A 的任务状态与归属',
  );
  const [chunksAfter] = await conn.query(
    'SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadIdA],
  );
  assert(
    chunksAfter.length === 1 && chunksAfter[0].chunk_index === 0,
    '越权请求不新增或覆盖 A 的分片登记',
  );
  assert(
    JSON.stringify(readdirSync(taskDirA).sort()) === JSON.stringify(dirBefore),
    '越权请求不在 A 的临时目录产生文件',
  );
  const [[resCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id IN (?, ?, ?) AND file_key = ?',
    [userA, userB, userC, fileKey],
  );
  assert(Number(resCount.n) === 0, '越权请求不产生资源记录');
  assert(existsSync(taskDirA), '越权取消未删除 A 的临时目录');

  // A 自身流程不受影响：补传剩余分片并合并成功
  for (let index = 1; index < TOTAL_CHUNKS; index += 1) {
    const res = await callChunk(sessionA, uploadIdA, index);
    if (res.body.code !== 0) throw new Error(`A 分片 ${index} 失败：${JSON.stringify(res.body)}`);
  }
  const merged = await callMerge(sessionA, uploadIdA);
  const [[resource]] = await conn.query(
    'SELECT id, relative_path, content_hash FROM resources WHERE uploader_id = ? AND file_key = ?',
    [userA, fileKey],
  );
  assert(
    merged.body.code === 0 &&
      merged.body.data?.sha256 === overallHash &&
      resource?.content_hash === overallHash &&
      sha256Hex(readFileSync(join(storageRoot, resource.relative_path))) === overallHash,
    'A 补传剩余分片后合并成功且最终文件字节一致',
  );
  const [[resA]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [userA, fileKey],
  );
  assert(Number(resA.n) === 1 && !existsSync(taskDirA), 'A 的资源记录仅一条且临时目录已清理');
  const [[taskDone]] = await conn.query(
    'SELECT status, uploader_id FROM upload_tasks WHERE id = ?',
    [uploadIdA],
  );
  assert(taskDone?.status === 'COMPLETED' && taskDone.uploader_id === userA, 'A 的任务已完成');
  const afterDone = await callCancel(sessionB, uploadIdA);
  assert(
    afterDone.status === 403 && afterDone.body.code === 403,
    'B 对 A 已完成任务取消仍返回 403',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  await killServer('SIGKILL');
  if (conn) await conn.end().catch(() => {});
  for (const target of [storageRoot, tempRoot, logRoot]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
  const cleanup = await mysql.createConnection(db).catch(() => null);
  if (cleanup) {
    await cleanup
      .query(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id LIKE ?)',
        ['__probe_own_%'],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', ['__probe_own_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', ['__probe_own_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        '__probe_own_%',
        '__probe_own_%',
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', ['__probe_own_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', ['__probe_own_%'])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.8 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.8 越权操作他人上传任务探针全部通过。');
