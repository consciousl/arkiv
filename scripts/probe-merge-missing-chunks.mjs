#!/usr/bin/env node
/**
 * T-7.3 分片缺失时请求合并探针（§5.3 第 4 行 / FR-83）
 *
 * 覆盖：
 * - 故意删除磁盘分片（DB 登记仍在）后请求合并：后端返回 1005 CHUNK_MISSING 与精确缺失索引，
 *   不写 resources、不留半截最终文件，任务保持 UPLOADING 可重试，失效登记被清理
 * - 故意删除 DB 分片登记（磁盘文件仍在）后请求合并：同样返回精确缺失索引
 * - 同时缺失多片时按升序返回全部索引
 * - 仅补传缺失分片后再次合并成功，最终文件与源文件逐字节一致，临时目录与分片登记清空
 *
 * 用法：`node scripts/probe-merge-missing-chunks.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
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
const port = 3133;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_mergegap_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-mergegap-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-mergegap-temp-${probeId}`);
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
const CHUNK_SIZE = 5 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
const NAME = 'T-7.3-missing.pdf';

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
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) result.push(...listFiles(full));
    else result.push(full);
  }
  return result;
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
  const jsonHeaders = {
    'Content-Type': 'application/json',
    Cookie: cookie,
    'X-CSRF-Token': csrfToken,
  };

  const content = makeContent('merge-gap-');
  const contentHash = sha256Hex(content);
  const fileKey = sha256Hex(`${NAME.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${contentHash}`);
  const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
    sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      fileKey,
      name: NAME,
      size: FILE_SIZE,
      mime: 'application/pdf',
      lastModified: LAST_MODIFIED,
      chunkSize: CHUNK_SIZE,
      totalChunks: TOTAL_CHUNKS,
      chunkHashes,
    }),
  }).then((r) => r.json());
  if (initRes?.code !== 0) throw new Error(`初始化失败：${JSON.stringify(initRes)}`);
  const uploadId = initRes.data.uploadId;
  const uploadChunk = async (index) => {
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
  };
  const requestMerge = () =>
    realFetch(`${base}/${apiPrefix}/uploads/${uploadId}/merge`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ uploadId, fileHash: contentHash }),
    }).then((r) => r.json());

  for (let index = 0; index < TOTAL_CHUNKS; index += 1) await uploadChunk(index);

  // ---- 场景 1：磁盘分片 2 丢失（DB 登记仍在） ----
  unlinkSync(join(tempRoot, uploadId, '2'));
  const gap1 = await requestMerge();
  assert(
    gap1.code === 1005 && gap1.data?.missingChunkIndexes?.join(',') === '2',
    `场景 1：磁盘分片丢失返回 1005 与精确索引 [2]（实际 ${gap1.data?.missingChunkIndexes}）`,
  );
  assert(
    gap1.message?.includes('2') && !gap1.message.includes(tempRoot),
    '场景 1：中文错误提示含缺失索引且不泄露磁盘路径',
  );
  const [[s1]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    uploadId,
  ]);
  const [[r1]] = await conn.query('SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?', [
    username,
  ]);
  assert(
    s1?.status === 'UPLOADING' && s1.lock_at === null && Number(r1.n) === 0,
    '场景 1：拒绝合并后任务保持 UPLOADING、锁释放、无 resources 落库',
  );
  assert(listFiles(storageRoot).length === 0, '场景 1：无半截最终文件');
  const [[c1]] = await conn.query('SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?', [
    uploadId,
  ]);
  assert(Number(c1.n) === 4, '场景 1：失效分片登记被清理，其余 4 片保留');

  // ---- 场景 2：再删除磁盘分片 1 与分片 3（磁盘 + DB 登记） ----
  unlinkSync(join(tempRoot, uploadId, '1'));
  unlinkSync(join(tempRoot, uploadId, '3'));
  await conn.execute('DELETE FROM upload_chunks WHERE upload_id = ? AND chunk_index = 3', [
    uploadId,
  ]);
  const gap2 = await requestMerge();
  assert(
    gap2.code === 1005 && gap2.data?.missingChunkIndexes?.join(',') === '1,2,3',
    `场景 2：磁盘与 DB 同时缺失返回升序索引 [1,2,3]（含场景 1 已清理的登记，实际 ${gap2.data?.missingChunkIndexes}）`,
  );

  // ---- 场景 3：仅补传缺失的 1、2、3 片后合并成功 ----
  for (const index of [1, 2, 3]) await uploadChunk(index);
  const merged = await requestMerge();
  assert(
    merged.code === 0 &&
      merged.data?.uploadId === uploadId &&
      merged.data?.sha256 === contentHash &&
      merged.data?.resource?.id,
    '场景 3：补传 3 个缺失分片后合并成功并返回资源信息',
  );
  const [[finalResource]] = await conn.query(
    'SELECT content_hash, relative_path FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(
    finalResource?.content_hash === contentHash &&
      sha256Hex(readFileSync(join(storageRoot, finalResource.relative_path))) === contentHash,
    '场景 3：最终文件与源文件逐字节一致',
  );
  const [[c3]] = await conn.query('SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?', [
    uploadId,
  ]);
  assert(Number(c3.n) === 0, '场景 3：合并后分片登记清空');
  assert(listFiles(join(tempRoot, uploadId)).length === 0, '场景 3：临时分片目录无残留');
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
        [`__probe_mergegap_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_mergegap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_mergegap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_mergegap_%`,
        `__probe_mergegap_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_mergegap_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_mergegap_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.3 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.3 分片缺失时请求合并探针全部通过。');
