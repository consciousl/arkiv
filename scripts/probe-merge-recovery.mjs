#!/usr/bin/env node
/**
 * T-7.5 合并异常 / 进程重启可重新合并，合并幂等探针（§5.3 第 6 行 / FR-83）
 *
 * 覆盖：
 * - 场景 A（确定性崩溃残留）：任务处于 MERGING + lock_at 非空 + 半截最终文件 → kill -9 重启后
 *   恢复为 UPLOADING 并清理半截文件，重新合并成功，字节一致
 * - 场景 B（真实合并中途 kill -9）：300MB 大文件合并进行中强杀进程 → 重启后残留被收敛，
 *   重新合并成功；resources 仅一条、最终文件字节一致、临时分片清理
 * - 场景 C（合并幂等）：已完成任务重复合并返回同一资源、不新增 resources 与审计记录；
 *   携带不一致摘要的重复合并返回 1010
 *
 * 用法：`node scripts/probe-merge-recovery.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const port = 3135;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_mrec_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-mrec-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-mrec-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-mrec-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const LAST_MODIFIED = 1760000000000;
const SMALL_SIZE = 21 * MB;
const SMALL_CHUNKS = 5;
const BIG_SIZE = 300 * MB;
const BIG_CHUNKS = Math.ceil(BIG_SIZE / CHUNK_SIZE);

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
function makeContent(size, tag) {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset < size; offset += 4096) {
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
async function makeSession() {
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
  };
}
function partHeaders(session) {
  return {
    'Content-Type': 'application/octet-stream',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
}
async function callJson(path, options) {
  const res = await realFetch(`${base}${path}`, options);
  return res.json();
}

try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  spawnServer();
  await waitHealthy();
  let session = await makeSession();

  const initTask = async (sessionNow, name, content, chunkHashes) => {
    const size = content.length;
    const totalChunks = Math.ceil(size / CHUNK_SIZE);
    const contentHash = sha256Hex(content);
    const fileKey = sha256Hex(`${name.toLowerCase()}|${size}|${LAST_MODIFIED}|${contentHash}`);
    const initRes = await callJson(`/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: sessionNow.jsonHeaders,
      body: JSON.stringify({
        fileKey,
        name,
        size,
        mime: 'application/pdf',
        lastModified: LAST_MODIFIED,
        chunkSize: CHUNK_SIZE,
        totalChunks,
        chunkHashes,
      }),
    });
    if (initRes?.code !== 0) throw new Error(`初始化失败：${JSON.stringify(initRes)}`);
    const uploadId = initRes.data.uploadId;
    const [[row]] = await conn.query('SELECT relative_target_path FROM upload_tasks WHERE id = ?', [
      uploadId,
    ]);
    return {
      uploadId,
      totalChunks,
      contentHash,
      fileKey,
      relativeTargetPath: row.relative_target_path,
      finalPath: join(storageRoot, row.relative_target_path),
    };
  };
  const postChunk = (sessionNow, uploadId, index, chunkHash, body) =>
    callJson(`/${apiPrefix}/uploads/${uploadId}/chunks?index=${index}&hash=${chunkHash}`, {
      method: 'POST',
      headers: partHeaders(sessionNow),
      body,
    });
  const merge = (sessionNow, uploadId, fileHash) =>
    callJson(`/${apiPrefix}/uploads/${uploadId}/merge`, {
      method: 'POST',
      headers: sessionNow.jsonHeaders,
      body: JSON.stringify({ uploadId, fileHash }),
    });

  // ============ 场景 A：确定性崩溃残留（MERGING + lock + 半截最终文件） ============
  const smallContent = makeContent(SMALL_SIZE, 'mrec-small-');
  const smallHashes = Array.from({ length: SMALL_CHUNKS }, (_, index) =>
    sha256Hex(smallContent.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const smallTask = await initTask(session, 'T-7.5-A.pdf', smallContent, smallHashes);
  for (let index = 0; index < SMALL_CHUNKS; index += 1) {
    const res = await postChunk(
      session,
      smallTask.uploadId,
      index,
      smallHashes[index],
      smallContent.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    );
    if (res.code !== 0) throw new Error(`场景 A 分片 ${index} 上传失败：${JSON.stringify(res)}`);
  }
  // 构造崩溃残留：状态 MERGING、持有锁、最终路径有半截文件
  await conn.execute("UPDATE upload_tasks SET status = 'MERGING', lock_at = NOW(3) WHERE id = ?", [
    smallTask.uploadId,
  ]);
  writeFileSync(smallTask.finalPath, smallContent.subarray(0, 1 * MB));
  await killServer('SIGKILL');

  spawnServer();
  await waitHealthy();
  session = await makeSession();
  const [[smallRow]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    smallTask.uploadId,
  ]);
  assert(
    smallRow.status === 'UPLOADING' && smallRow.lock_at === null,
    `场景 A：重启后残留 MERGING 任务恢复为 UPLOADING 且释放锁（实际 ${smallRow.status}）`,
  );
  assert(!existsSync(smallTask.finalPath), '场景 A：重启恢复清理半截最终文件');
  const [[smallChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [smallTask.uploadId],
  );
  const [[smallResCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [username, smallTask.fileKey],
  );
  assert(
    Number(smallChunks.n) === SMALL_CHUNKS && Number(smallResCount.n) === 0,
    '场景 A：分片登记完整保留且无资源记录',
  );
  await tick(200);
  const logsA = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert(
    logsA.includes('"upload.merge_recovered"') &&
      logsA.includes('"mode":"rollback_uploading"') &&
      logsA.includes(smallTask.uploadId),
    '场景 A：结构化日志记录 merge_recovered（rollback_uploading）',
  );
  const smallMerged = await merge(session, smallTask.uploadId, smallTask.contentHash);
  assert(
    smallMerged.code === 0 &&
      smallMerged.data.sha256 === smallTask.contentHash &&
      sha256Hex(readFileSync(smallTask.finalPath)) === smallTask.contentHash,
    '场景 A：重启后重新合并成功且最终文件字节一致',
  );

  // ============ 场景 B：真实合并中途 kill -9（300MB） ============
  const bigContent = makeContent(BIG_SIZE, 'mrec-big-');
  const bigHashes = Array.from({ length: BIG_CHUNKS }, (_, index) =>
    sha256Hex(bigContent.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const bigTask = await initTask(session, 'T-7.5-B.pdf', bigContent, bigHashes);
  for (let index = 0; index < BIG_CHUNKS; index += 1) {
    const res = await postChunk(
      session,
      bigTask.uploadId,
      index,
      bigHashes[index],
      bigContent.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    );
    if (res.code !== 0) throw new Error(`场景 B 分片 ${index} 上传失败：${JSON.stringify(res)}`);
  }
  let mergeSettled = false;
  const inflightMerge = merge(session, bigTask.uploadId, bigTask.contentHash)
    .catch((err) => ({ networkError: err?.cause?.code ?? err?.message ?? String(err) }))
    .finally(() => {
      mergeSettled = true;
    });
  let caughtMerging = false;
  for (let attempt = 0; attempt < 600 && !mergeSettled; attempt += 1) {
    const [[row]] = await conn.query('SELECT status FROM upload_tasks WHERE id = ?', [
      bigTask.uploadId,
    ]);
    if (row.status === 'MERGING') {
      caughtMerging = true;
      child.kill('SIGKILL');
      break;
    }
    await tick(5);
  }
  await inflightMerge;
  await Promise.race([childExit, tick(5000)]);
  const [[killedRow]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    bigTask.uploadId,
  ]);
  assert(caughtMerging, '场景 B：合并进行中捕获到 MERGING 状态并 kill -9');
  assert(
    killedRow.status === 'MERGING' && killedRow.lock_at !== null,
    `场景 B：kill -9 后残留 MERGING 与锁（实际 ${killedRow.status}）`,
  );
  const [[bigResBefore]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [username, bigTask.fileKey],
  );
  assert(Number(bigResBefore.n) === 0, '场景 B：kill 时刻尚未生成资源记录');

  spawnServer();
  await waitHealthy();
  session = await makeSession();
  const [[recoveredRow]] = await conn.query(
    'SELECT status, lock_at FROM upload_tasks WHERE id = ?',
    [bigTask.uploadId],
  );
  assert(
    recoveredRow.status === 'UPLOADING' && recoveredRow.lock_at === null,
    '场景 B：重启后残留任务恢复为 UPLOADING 且释放锁',
  );
  assert(!existsSync(bigTask.finalPath), '场景 B：重启恢复清理半截最终文件');
  const [[bigChunksLeft]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [bigTask.uploadId],
  );
  assert(Number(bigChunksLeft.n) === BIG_CHUNKS, '场景 B：分片登记全部保留');

  const bigMerged = await merge(session, bigTask.uploadId, bigTask.contentHash);
  const [[bigResAfter]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [username, bigTask.fileKey],
  );
  assert(
    bigMerged.code === 0 &&
      Number(bigResAfter.n) === 1 &&
      sha256Hex(readFileSync(bigTask.finalPath)) === bigTask.contentHash,
    '场景 B：重启后重新合并成功，resources 仅一条且字节一致',
  );
  const [[bigChunksAfter]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [bigTask.uploadId],
  );
  assert(
    Number(bigChunksAfter.n) === 0 && !existsSync(join(tempRoot, bigTask.uploadId)),
    '场景 B：合并成功后分片登记与临时目录清空',
  );

  // ============ 场景 C：重复合并幂等 ============
  const bigResourceId = bigMerged.data?.resource?.id;
  const dup = await merge(session, bigTask.uploadId, bigTask.contentHash);
  const [[dupResCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [username, bigTask.fileKey],
  );
  const [[bigAudit]] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE' AND resource_name = ?",
    [username, 'T-7.5-B.pdf'],
  );
  assert(
    dup.code === 0 &&
      dup.data?.resource?.id === bigResourceId &&
      dup.data?.sha256 === bigTask.contentHash &&
      Number(dupResCount.n) === 1,
    '场景 C：重复合并幂等返回同一资源且不新增 resources',
  );
  assert(Number(bigAudit.n) === 1, '场景 C：重复合并不重复写 UPLOAD_COMPLETE 审计');
  await tick(200);
  const logsC = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert(
    logsC.includes('"upload.merge_idempotent_hit"') && logsC.includes(bigResourceId),
    '场景 C：结构化日志记录 merge_idempotent_hit 与资源 ID',
  );
  const dupWrong = await merge(
    session,
    bigTask.uploadId,
    bigTask.contentHash.replace(/^./, (c) => (c === '0' ? '1' : '0')),
  );
  assert(dupWrong.code === 1010, '场景 C：已完成任务携带不一致摘要重复合并返回 1010');

  // 收尾：确认已完成资源文件在后续重启后不被恢复逻辑误删
  await killServer('SIGKILL');
  spawnServer();
  await waitHealthy();
  assert(
    existsSync(bigTask.finalPath) &&
      sha256Hex(readFileSync(bigTask.finalPath)) === bigTask.contentHash,
    '已完成任务的最终文件在重启后保持不变',
  );
  const [[afterRestartRes]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(Number(afterRestartRes.n) === 2, '重启后资源记录数保持 2 条（A + B）');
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
        ['__probe_mrec_%'],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', ['__probe_mrec_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', ['__probe_mrec_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        '__probe_mrec_%',
        '__probe_mrec_%',
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', ['__probe_mrec_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', ['__probe_mrec_%'])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.5 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.5 合并异常恢复与幂等探针全部通过。');
