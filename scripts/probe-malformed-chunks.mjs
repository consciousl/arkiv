#!/usr/bin/env node
/**
 * T-7.4 摘要不符 / 索引越界 / 大小异常探针（§5.3 第 5 行 / FR-81）
 *
 * 覆盖：
 * - 摘要不符：新索引错误摘要、已上传索引错误摘要（不得覆盖或删除已有分片）
 * - 索引越界：index=5（≥totalChunks）、负数索引、非数字索引
 * - 大小异常：超长分片（>5MB）、过短分片（<预期且摘要匹配发送内容）
 * - 所有畸形请求均返回明确错误码，写结构化日志，不写 DB 记录、不留 .part 临时文件，
 *   已上传索引集合与文件内容前后不变；补传合法分片后可合并成功
 *
 * 用法：`node scripts/probe-malformed-chunks.mjs`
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
const port = 3134;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_malformed_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-malformed-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-malformed-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-malformed-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const MB = 1024 * 1024;
const FILE_SIZE = 21 * MB;
const CHUNK_SIZE = 5 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;
const NAME = 'T-7.4-malformed.pdf';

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
      LOG_FILE: logFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text && (text.includes('error') || text.includes('ERROR') || text.includes('FATAL'))) {
      console.error(`[server-out:${port}] ${text.slice(0, 400)}`);
    }
  });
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

  const content = makeContent('malformed-');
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
  const postChunk = (index, hash, body) =>
    realFetch(
      `${base}/${apiPrefix}/uploads/${uploadId}/chunks?index=${encodeURIComponent(index)}&hash=${encodeURIComponent(hash)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
        },
        body,
      },
    ).then((r) => r.json());

  // 先上传 0、1、2、4 四片（末片 1MB）
  for (const index of [0, 1, 2, 4]) {
    const res = await postChunk(
      index,
      chunkHashes[index],
      content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    );
    if (res.code !== 0) throw new Error(`预置分片 ${index} 失败：${JSON.stringify(res)}`);
  }
  const baselineRows = await conn.query(
    'SELECT chunk_index, hash FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  const baselineIndexes = baselineRows[0].map((r) => r.chunk_index).join(',');
  const baselineFiles = listFiles(join(tempRoot, uploadId)).sort().join(',');
  const baselineChunk0Hash = sha256Hex(readFileSync(join(tempRoot, uploadId, '0')));
  assert(baselineIndexes === '0,1,2,4', '基线：已上传索引集合为 [0,1,2,4]');

  // ---- 1. 摘要不符（新索引 3） ----
  const wrongHash = sha256Hex(Buffer.from('wrong-chunk-content'));
  const badHashRes = await postChunk(
    3,
    wrongHash,
    content.subarray(3 * CHUNK_SIZE, 4 * CHUNK_SIZE),
  );
  assert(
    badHashRes.code === 1006 && badHashRes.message.includes('校验失败'),
    `摘要不符：新索引返回 1006 与明确提示（实际 code=${badHashRes.code}）`,
  );

  // ---- 2. 摘要不符（已上传索引 0，不得覆盖或删除） ----
  const overwriteRes = await postChunk(0, wrongHash, content.subarray(0, CHUNK_SIZE));
  assert(
    overwriteRes.code === 1006 && overwriteRes.message.includes('校验失败'),
    `摘要不符：已上传索引返回 1006 拒绝覆盖（实际 code=${overwriteRes.code}）`,
  );

  // ---- 3. 索引越界（5 / -1 / abc） ----
  const upperRes = await postChunk(5, chunkHashes[0], content.subarray(0, CHUNK_SIZE));
  const negativeRes = await postChunk(-1, chunkHashes[0], content.subarray(0, CHUNK_SIZE));
  const nonNumericRes = await postChunk('abc', chunkHashes[0], content.subarray(0, CHUNK_SIZE));
  assert(
    upperRes.code >= 1001 &&
      upperRes.code !== 0 &&
      negativeRes.code >= 1001 &&
      nonNumericRes.code >= 1001,
    `索引越界：5 / -1 / abc 均被拒（code=${upperRes.code}/${negativeRes.code}/${nonNumericRes.code}）`,
  );

  // ---- 4. 大小异常（超长 6MB、过短 3MB 且摘要自洽） ----
  const oversize = Buffer.concat([
    content.subarray(3 * CHUNK_SIZE, 4 * CHUNK_SIZE),
    Buffer.alloc(MB, 0x41),
  ]);
  const oversizeRes = await postChunk(3, sha256Hex(oversize), oversize);
  const shortBody = content.subarray(3 * CHUNK_SIZE, 3 * CHUNK_SIZE + 3 * MB);
  const shortRes = await postChunk(3, sha256Hex(shortBody), shortBody);
  assert(
    oversizeRes.code === 1008 && shortRes.code === 1008,
    `大小异常：超长与过短分片均返回 1008（code=${oversizeRes.code}/${shortRes.code}）`,
  );

  // ---- 5. 已收数据不变 + 结构化日志 ----
  const afterRows = await conn.query(
    'SELECT chunk_index, hash FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  const afterIndexes = afterRows[0].map((r) => r.chunk_index).join(',');
  const afterFiles = listFiles(join(tempRoot, uploadId)).sort().join(',');
  assert(
    afterIndexes === baselineIndexes && afterIndexes === '0,1,2,4',
    `不污染已收数据：DB 索引集合前后不变（${afterIndexes}）`,
  );
  assert(
    afterFiles === baselineFiles && !afterFiles.includes('.part-'),
    '不污染已收数据：磁盘文件集合不变且无 .part 临时文件残留',
  );
  assert(
    sha256Hex(readFileSync(join(tempRoot, uploadId, '0'))) === baselineChunk0Hash,
    '不污染已收数据：已上传分片 0 内容未被覆盖',
  );
  await tick(200);
  const logs = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  assert(
    logs.includes('"upload.chunk_rejected"') && logs.includes('"http.exception"'),
    '结构化日志：记录 upload.chunk_rejected 与 http.exception',
  );
  const exceptionLines = logs
    .split('\n')
    .filter((line) => line.includes('"http.exception"') && line.includes(uploadId));
  assert(
    exceptionLines.some((line) => line.includes('"code":1006')) &&
      exceptionLines.some((line) => line.includes('"code":1008')),
    '结构化日志：异常记录绑定 uploadId 且含 1006/1008 错误码',
  );
  assert(
    logs.includes(uploadId) && !logs.includes(cookie),
    '结构化日志：绑定 uploadId 且不含会话凭据',
  );

  // ---- 6. 合法补传索引 3 后仍可合并成功 ----
  const validRes = await postChunk(
    3,
    chunkHashes[3],
    content.subarray(3 * CHUNK_SIZE, 4 * CHUNK_SIZE),
  );
  assert(validRes.code === 0, '畸形请求后补传合法分片 3 成功');
  const merged = await realFetch(`${base}/${apiPrefix}/uploads/${uploadId}/merge`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ uploadId, fileHash: contentHash }),
  }).then((r) => r.json());
  assert(
    merged.code === 0 &&
      merged.data?.sha256 === contentHash &&
      sha256Hex(readFileSync(join(storageRoot, merged.data.resource.storedName))) === contentHash,
    '畸形请求后合并成功且最终文件与源文件逐字节一致',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  if (child && !child.killed) child.kill('SIGTERM');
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
        [`__probe_malformed_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_malformed_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_malformed_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        `__probe_malformed_%`,
        `__probe_malformed_%`,
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_malformed_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_malformed_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.4 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.4 摘要不符 / 索引越界 / 大小异常探针全部通过。');
