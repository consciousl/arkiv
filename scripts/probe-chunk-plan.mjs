#!/usr/bin/env node
/**
 * T-6.2 分片切割与每片摘要探针（§5.2 步骤 1/4 / FR-80 / FR-81）
 *
 * 覆盖：
 * - 分片计划：21MB/5MB、10MB/5MB、2GB/5MB 的总片数、末片大小、区间连续无重叠、非法参数
 * - Worker 消息协议与主线程降级：逐片摘要与 node:crypto 一致、进度单调、取消信号
 * - 2GB 计划与抽样分片摘要（首/中/末片）与 node:crypto 一致、内存有界
 * - 真实后端：前端算出的 chunkHashes 通过初始化、5 片上传与合并校验，最终落库内容摘要一致
 *
 * 用法：`node scripts/probe-chunk-plan.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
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
const port = 3123;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_chunk_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-chunk-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-chunk-temp-${probeId}`);
const bigFile = resolve(ROOT, 'temp', `probe-chunk-2gb-${probeId}.bin`);
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const BIG_SIZE = 2 * 1024 * MB;
const LAST_MODIFIED = 1760000000000;
const FILE_NAME = 'probe-chunk-plan.pdf';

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
function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
function makeContent() {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write('arkiv', offset + 8, 'ascii');
  }
  return buffer;
}

const vite = await (
  await import('vite')
).createServer({
  root: ROOT,
  configFile: false,
  resolve: { alias: { '@arkiv/shared': join(ROOT, 'packages/shared/src/index.ts') } },
  server: { middlewareMode: true, fs: { allow: [ROOT] } },
  appType: 'custom',
  logLevel: 'error',
});

let conn;
let child;
try {
  const { buildChunkPlan, chunkRangeOf, iterateChunkRanges } = await vite.ssrLoadModule(
    '/apps/web/src/utils/chunk-plan.ts',
  );
  const { computeChunkHashesInMainThread } = await vite.ssrLoadModule(
    '/apps/web/src/utils/chunk-hashes.ts',
  );
  const { computeLargeFileIdentityInMainThread } = await vite.ssrLoadModule(
    '/apps/web/src/utils/file-identity.ts',
  );
  const { createSha256 } = await vite.ssrLoadModule('/packages/shared/src/sha256.ts');

  // ---- 1. 分片计划 ----
  for (const [size, chunkSize, expectedTotal, expectedLast] of [
    [21 * MB, 5 * MB, 5, 1 * MB],
    [10 * MB, 5 * MB, 2, 5 * MB],
    [1, 5 * MB, 1, 1],
    [2 * 1024 * MB, 5 * MB, 410, 3 * MB],
  ]) {
    const plan = buildChunkPlan(size, chunkSize);
    const ranges = Array.from(iterateChunkRanges(plan));
    assert(
      plan.totalChunks === expectedTotal && plan.lastChunkSize === expectedLast,
      `计划 ${size / MB}MB / ${chunkSize / MB}MB → ${expectedTotal} 片，末片 ${expectedLast} 字节`,
    );
    assert(
      ranges.length === plan.totalChunks &&
        ranges.every(
          (r, i) => r.index === i && r.start === i * chunkSize && r.size === r.end - r.start,
        ) &&
        ranges[0].start === 0 &&
        ranges.at(-1).end === size &&
        ranges.every((r, i) => i === 0 || r.start === ranges[i - 1].end),
      `分片区间连续覆盖 [0, ${size}) 且无重叠`,
    );
  }
  for (const [size, chunkSize] of [
    [0, CHUNK_SIZE],
    [-1, CHUNK_SIZE],
    [1.5, CHUNK_SIZE],
    [FILE_SIZE, 0],
    [FILE_SIZE, -CHUNK_SIZE],
    [FILE_SIZE, 1.2],
  ]) {
    let rejected = false;
    try {
      buildChunkPlan(size, chunkSize);
    } catch {
      rejected = true;
    }
    assert(rejected, `非法计划 size=${size} chunkSize=${chunkSize} 被拒绝`);
  }
  const samplePlan = buildChunkPlan(FILE_SIZE, CHUNK_SIZE);
  let outOfRange = false;
  try {
    chunkRangeOf(samplePlan, samplePlan.totalChunks);
  } catch {
    outOfRange = true;
  }
  assert(outOfRange, '分片索引越界被拒绝');

  // ---- 2. Worker 消息协议与主线程降级 ----
  const content = makeContent();
  const file = new File([content], FILE_NAME, {
    type: 'application/pdf',
    lastModified: LAST_MODIFIED,
  });
  const expectedHashes = Array.from({ length: 5 }, (_, i) =>
    sha256Hex(content.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, FILE_SIZE))),
  );
  const workerMessages = [];
  const previousSelf = globalThis.self;
  const workerScope = { onmessage: null, postMessage: (msg) => workerMessages.push(msg) };
  globalThis.self = workerScope;
  await vite.ssrLoadModule('/apps/web/src/workers/file-identity.worker.ts');
  workerScope.onmessage({ data: { type: 'chunkHashes', file, chunkSize: CHUNK_SIZE } });
  for (
    let i = 0;
    i < 300 && !workerMessages.some((m) => m.type === 'chunk_done' || m.type === 'error');
    i += 1
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  if (previousSelf === undefined) delete globalThis.self;
  else globalThis.self = previousSelf;

  const chunkProgress = workerMessages.filter((m) => m.type === 'chunk_progress');
  const chunkDone = workerMessages.find((m) => m.type === 'chunk_done');
  assert(!workerMessages.some((m) => m.type === 'error') && !!chunkDone, 'Worker 分片摘要计算完成');
  assert(
    chunkProgress.length === 5 &&
      chunkProgress.every((p, i) => p.completed === i + 1 && p.total === 5),
    'Worker 逐片回调进度 1/5 → 5/5',
  );
  assert(
    chunkDone?.chunkHashes?.length === 5 &&
      chunkDone.chunkHashes.every((h, i) => h === expectedHashes[i]),
    'Worker 每片摘要与 node:crypto 一致',
  );

  const mainProgress = [];
  const mainResult = await computeChunkHashesInMainThread(file, CHUNK_SIZE, (progress) =>
    mainProgress.push(progress.completed),
  );
  assert(
    mainResult.chunkHashes.every((h, i) => h === expectedHashes[i]) &&
      mainResult.plan.totalChunks === 5 &&
      mainResult.ranges.at(-1).size === 1 * MB,
    '主线程降级路径分片摘要与末片大小一致',
  );
  assert(mainProgress.join(',') === '1,2,3,4,5', '主线程降级路径逐片回调进度');
  const abort = new AbortController();
  abort.abort();
  let aborted = false;
  try {
    await computeChunkHashesInMainThread(file, CHUNK_SIZE, undefined, abort.signal);
  } catch (err) {
    aborted = err?.name === 'AbortError';
  }
  assert(aborted, '取消信号中止分片摘要计算');

  // ---- 3. 2GB 计划与抽样分片摘要 ----
  const bigPlan = buildChunkPlan(BIG_SIZE, CHUNK_SIZE);
  assert(
    bigPlan.totalChunks === 410 && bigPlan.lastChunkSize === 3 * MB,
    '2GB / 5MB → 410 片、末片 3MB',
  );
  const fd = openSync(bigFile, 'w');
  ftruncateSync(fd, BIG_SIZE);
  closeSync(fd);
  assert(statSync(bigFile).size === BIG_SIZE, '2GB 稀疏测试文件已创建');
  let sampleMatches = true;
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  for (const index of [0, 205, 409]) {
    const range = chunkRangeOf(bigPlan, index);
    const readFd = openSync(bigFile, 'r');
    const bytes = readSync(readFd, buffer, 0, range.size, range.start);
    closeSync(readFd);
    const hasher = createSha256();
    hasher.update(new Uint8Array(buffer.buffer, buffer.byteOffset, bytes));
    if (hasher.digestHex() !== sha256Hex(buffer.subarray(0, bytes))) sampleMatches = false;
  }
  assert(sampleMatches, '2GB 首/中/末片摘要与 node:crypto 一致（按需读取，不整文件入内存）');

  // ---- 4. 真实后端：前端切割/摘要 → 初始化 → 5 片上传 → 合并 ----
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
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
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

  const identity = await computeLargeFileIdentityInMainThread(file, undefined, 4 * MB);
  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({
      fileKey: identity.fileKey,
      name: FILE_NAME,
      size: FILE_SIZE,
      mime: 'application/pdf',
      lastModified: LAST_MODIFIED,
      chunkSize: CHUNK_SIZE,
      totalChunks: mainResult.plan.totalChunks,
      chunkHashes: mainResult.chunkHashes,
    }),
  }).then((r) => r.json());
  assert(!!initRes?.data?.uploadId, '前端 file_key 与 chunkHashes 通过服务端初始化校验');
  const uploadId = initRes.data.uploadId;

  let allChunksOk = true;
  for (const range of mainResult.ranges) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${uploadId}/chunks?index=${range.index}&hash=${mainResult.chunkHashes[range.index]}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
        },
        body: content.subarray(range.start, range.end),
      },
    );
    if (res.status !== 200) allChunksOk = false;
  }
  assert(allChunksOk, '前端Blob.slice切出的 5 片全部通过服务端逐片摘要校验');

  const mergeRes = await realFetch(`${base}/${apiPrefix}/uploads/${uploadId}/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ fileHash: identity.contentHash }),
  }).then((r) => r.json());
  if (mergeRes?.code !== 0) console.error('[merge]', JSON.stringify(mergeRes));
  assert(
    mergeRes?.code === 0 && mergeRes?.data?.sha256 === identity.contentHash,
    '合并成功且服务端整体摘要与前端一致',
  );
  const [[row]] = await conn.query(
    'SELECT content_hash, size FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(
    row?.content_hash === identity.contentHash && Number(row?.size) === FILE_SIZE,
    '落库资源元信息与前端计算一致',
  );
  const [[chunks]] = await conn.query('SELECT COUNT(*) AS n FROM upload_chunks');
  assert(chunks.n === 0, '合并后 upload_chunks 已清空');
} finally {
  if (child) child.kill();
  if (conn) await conn.end().catch(() => {});
  await vite.close().catch(() => {});
  for (const target of [bigFile, storageRoot, tempRoot]) {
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
        [`__probe_chunk_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_chunk_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', [`__probe_chunk_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_chunk_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_chunk_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.2 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.2 分片切割与每片摘要探针全部通过。');
