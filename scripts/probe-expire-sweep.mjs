#!/usr/bin/env node
/**
 * T-7.7 任务长期未完成：过期清理探针（§5.3 第 8 行 / FR-70）
 *
 * 覆盖：
 * - 场景 A（启动清理）：调小 UPLOAD_TASK_TTL_HOURS=0.001h（3.6s），创建任务后停服等待过期，
 *   重启后启动清理回收过期任务、分片登记与临时目录；孤儿临时目录一并回收，写结构化应用日志
 * - 场景 B（定时回收）：重启后新任务到期由定时巡检回收（记录 + 分片登记 + 临时目录），不提前误删
 * - 场景 C（未过期不受影响）：延长过期时间的任务跨多个巡检周期保持任务、分片登记与临时分片完好；
 *   进行中的 MERGING 任务不被定时巡检误删
 *
 * 用法：`node scripts/probe-expire-sweep.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const port = 3136;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_exp_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-exp-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-exp-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-exp-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const orphanDir = 'orphanprobedir0001';
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
/** 3.6 秒过期，便于真实走配置化 TTL */
const TTL_HOURS = '0.001';
const TTL_MS = 3_600;
/** 1.2 秒一轮定时巡检 */
const SWEEP_MINUTES = '0.02';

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
async function waitFor(check, label, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return Date.now() - start;
    await tick(100);
  }
  throw new Error(`等待超时：${label}`);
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
      UPLOAD_TASK_TTL_HOURS: TTL_HOURS,
      UPLOAD_EXPIRE_SWEEP_INTERVAL_MINUTES: SWEEP_MINUTES,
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

try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );

  const contentA = makeContent('exp-s1--');
  const contentB = makeContent('exp-s2--');
  const contentU = makeContent('exp-u---');
  const contentP = makeContent('exp-p---');
  const contentM = makeContent('exp-m---');
  const initTask = async (sessionNow, name, content) => {
    const size = content.length;
    const contentHash = sha256Hex(content);
    const fileKey = sha256Hex(`${name.toLowerCase()}|${size}|${LAST_MODIFIED}|${contentHash}`);
    const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
      sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
    );
    const res = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: sessionNow.jsonHeaders,
      body: JSON.stringify({
        fileKey,
        name,
        size,
        mime: 'application/pdf',
        lastModified: LAST_MODIFIED,
        chunkSize: CHUNK_SIZE,
        totalChunks: TOTAL_CHUNKS,
        chunkHashes,
      }),
    }).then((r) => r.json());
    if (res?.code !== 0) throw new Error(`初始化失败：${JSON.stringify(res)}`);
    return {
      uploadId: res.data.uploadId,
      contentHash,
      chunkHashes,
      content,
    };
  };
  const postChunk = (sessionNow, task, index) =>
    realFetch(
      `${base}/${apiPrefix}/uploads/${task.uploadId}/chunks?index=${index}&hash=${task.chunkHashes[index]}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: sessionNow.cookie,
          'X-CSRF-Token': sessionNow.csrfToken,
        },
        body: task.content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
      },
    ).then((r) => r.json());
  const taskExists = async (uploadId) => {
    const [[row]] = await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?', [
      uploadId,
    ]);
    return Number(row.n) > 0;
  };

  // ============ 场景 A：启动清理（过期任务 + 孤儿临时目录） ============
  spawnServer();
  await waitHealthy();
  let session = await makeSession();
  const s1 = await initTask(session, 'T-7.7-S1.pdf', contentA);
  const s2 = await initTask(session, 'T-7.7-S2.pdf', contentB);
  await postChunk(session, s1, 0);
  await postChunk(session, s2, 0);
  await postChunk(session, s2, 1);
  assert(
    existsSync(join(tempRoot, s1.uploadId)) && existsSync(join(tempRoot, s2.uploadId)),
    '场景 A：过期前任务临时目录存在',
  );
  // 孤儿临时目录（无对应任务记录，模拟合并清理失败/崩溃残留）
  mkdirSync(join(tempRoot, orphanDir), { recursive: true });
  writeFileSync(join(tempRoot, orphanDir, '0.marker'), 'orphan');

  await killServer('SIGKILL');
  await tick(TTL_MS + 800);
  spawnServer();
  await waitHealthy();
  await tick(200);
  const s1Alive = await taskExists(s1.uploadId);
  const s2Alive = await taskExists(s2.uploadId);
  const [[sChunkLeft]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id IN (?, ?)',
    [s1.uploadId, s2.uploadId],
  );
  assert(!s1Alive && !s2Alive, '场景 A：启动清理回收过期任务记录');
  assert(Number(sChunkLeft.n) === 0, '场景 A：过期任务分片登记一并清理');
  assert(
    !existsSync(join(tempRoot, s1.uploadId)) && !existsSync(join(tempRoot, s2.uploadId)),
    '场景 A：过期任务临时目录与分片无残留',
  );
  assert(!existsSync(join(tempRoot, orphanDir)), '场景 A：启动清理回收孤儿临时目录');
  const logsA = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert(
    logsA.includes('"event":"upload.task_expired"') &&
      logsA.includes(s1.uploadId) &&
      logsA.includes(s2.uploadId),
    '场景 A：应用日志记录每个过期任务的 task_expired',
  );
  assert(
    logsA.includes('"event":"upload.orphan_temp_cleaned"') && logsA.includes(orphanDir),
    '场景 A：应用日志记录孤儿目录清理',
  );

  // ============ 场景 B：定时回收（新任务到期后由巡检清理） ============
  session = await makeSession();
  const u = await initTask(session, 'T-7.7-U.pdf', contentU);
  await postChunk(session, u, 0);
  assert(await taskExists(u.uploadId), '场景 B：任务刚创建时未被提前清理');
  const uElapsed = await waitFor(
    async () => !(await taskExists(u.uploadId)),
    '定时回收过期任务',
    10_000,
  );
  assert(uElapsed >= 2_400, `场景 B：定时回收在过期前后触发（耗时 ${uElapsed}ms）`);
  const [[uChunkLeft]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [u.uploadId],
  );
  assert(
    Number(uChunkLeft.n) === 0 && !existsSync(join(tempRoot, u.uploadId)),
    '场景 B：定时回收清理分片登记与临时目录',
  );
  await tick(300);
  const logsB = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert(
    logsB.includes('"event":"upload.task_expired"') && logsB.includes(u.uploadId),
    '场景 B：应用日志记录定时回收的过期任务',
  );

  // ============ 场景 C：未过期任务与进行中 MERGING 不受影响 ============
  const p = await initTask(session, 'T-7.7-P.pdf', contentP);
  await postChunk(session, p, 0);
  await conn.execute(
    'UPDATE upload_tasks SET expires_at = DATE_ADD(NOW(3), INTERVAL 1 HOUR) WHERE id = ?',
    [p.uploadId],
  );
  const m = await initTask(session, 'T-7.7-M.pdf', contentM);
  await postChunk(session, m, 0);
  await conn.execute(
    "UPDATE upload_tasks SET status = 'MERGING', lock_at = NOW(3), expires_at = DATE_SUB(NOW(3), INTERVAL 1 HOUR) WHERE id = ?",
    [m.uploadId],
  );
  await tick(2_800); // 跨过至少两个巡检周期
  const pAlive = await taskExists(p.uploadId);
  const [[pChunk]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [p.uploadId],
  );
  assert(
    pAlive && Number(pChunk.n) === 1 && existsSync(join(tempRoot, p.uploadId, '0')),
    '场景 C：未过期任务跨巡检周期保持任务、分片登记与临时分片完好',
  );
  const [[mRow]] = await conn.query('SELECT status FROM upload_tasks WHERE id = ?', [m.uploadId]);
  assert(mRow?.status === 'MERGING', '场景 C：进行中的 MERGING 任务不被定时巡检误删');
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
        ['__probe_exp_%'],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', ['__probe_exp_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', ['__probe_exp_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        '__probe_exp_%',
        '__probe_exp_%',
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', ['__probe_exp_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', ['__probe_exp_%'])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.7 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.7 过期任务清理探针全部通过。');
