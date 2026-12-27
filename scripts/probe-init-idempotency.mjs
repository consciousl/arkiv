#!/usr/bin/env node
/**
 * T-7.2 重复初始化幂等探针（§5.3 第 3 行 / FR-80）
 *
 * 覆盖：
 * - 同一文件并发初始化 5 次（模拟多标签页同时点击上传）：全部返回同一 upload_id 与过期时间，
 *   DB 仅一条任务记录、临时目录仅一个
 * - 已上传 2 片后再次并发初始化 5 次：返回同一 upload_id 与已上传索引 [0,2]，
 *   不创建重复任务/目录，不延长过期时间
 *
 * 用法：`node scripts/probe-init-idempotency.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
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
const port = 3132;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_initidem_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-initidem-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-initidem-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
const CHUNK_SIZE = 5 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
const NAME = 'T-7.2-idem.pdf';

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
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function subdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((entry) => statSync(join(dir, entry)).isDirectory());
}

let conn;
let child;
try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await tick(250);
  }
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
  const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken };

  const content = makeContent('init-idem-');
  const contentHash = sha256Hex(content);
  const fileKey = sha256Hex(`${NAME.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${contentHash}`);
  const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
    sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const initBody = JSON.stringify({
    fileKey,
    name: NAME,
    size: FILE_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  });
  const init = () =>
    realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers,
      body: initBody,
    }).then((r) => r.json());

  // ---- 场景 1：并发 5 次初始化（多标签页同时点击上传） ----
  const firstRound = await Promise.all(Array.from({ length: 5 }, () => init()));
  const firstIds = firstRound.map((r) => r.data?.uploadId);
  const firstExpiries = firstRound.map((r) => r.data?.expiresAt);
  assert(
    firstRound.every((r) => r.code === 0) && new Set(firstIds).size === 1 && firstIds[0],
    `并发初始化 5 次全部返回同一 upload_id（${firstIds[0]}）`,
  );
  assert(new Set(firstExpiries).size === 1, '并发初始化 5 次返回同一过期时间');
  const [[taskCount1]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?',
    [username],
  );
  assert(Number(taskCount1.n) === 1, '并发初始化后 DB 仅一条任务记录');
  assert(
    subdirs(tempRoot).join(',') === firstIds[0],
    `并发初始化后临时目录仅一个（${subdirs(tempRoot).join(',')}）`,
  );

  // ---- 场景 2：上传 2 片后再次并发初始化 5 次 ----
  const uploadId = firstIds[0];
  for (const index of [0, 2]) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
        },
        body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
      },
    );
    if (!res.ok) throw new Error(`分片 ${index} 上传失败`);
  }
  const secondRound = await Promise.all(Array.from({ length: 5 }, () => init()));
  const secondIds = secondRound.map((r) => r.data?.uploadId);
  assert(
    secondRound.every((r) => r.code === 0) &&
      secondIds.every((id) => id === uploadId) &&
      secondRound.every((r) => r.data?.uploadedChunkIndexes?.join(',') === '0,2'),
    '已上传 2 片后并发初始化 5 次返回同一任务与已上传索引 [0,2]',
  );
  assert(
    secondRound.every((r) => r.data?.expiresAt === firstExpiries[0]),
    '重复初始化不延长任务过期时间',
  );
  const [[taskCount2]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?',
    [username],
  );
  assert(Number(taskCount2.n) === 1, '再次并发初始化后 DB 仍仅一条任务记录');
  assert(subdirs(tempRoot).length === 1, '再次并发初始化后临时目录仍仅一个');
  const [[chunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  assert(Number(chunkCount.n) === 2, '重复初始化不污染已上传分片登记');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  if (child && !child.killed) child.kill('SIGTERM');
  if (conn) await conn.end().catch(() => {});
  for (const target of [storageRoot, tempRoot]) {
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
        [`__probe_initidem_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_initidem_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_initidem_%`,
        `__probe_initidem_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_initidem_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_initidem_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.2 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.2 重复初始化幂等探针全部通过。');
