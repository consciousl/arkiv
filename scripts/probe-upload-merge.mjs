#!/usr/bin/env node
/**
 * T-5.7 FR-83 合并接口端到端探针（§5.2 步骤 6 / §5.4 合并约束）
 *
 * 启动真实后端（3119）与独立临时目录，覆盖：
 * - 未登录 401、缺 CSRF 403、他人/不存在 upload_id 统一 403
 * - 非法 upload_id、路径字段、摘要格式、uploadId 不一致、超长备注拒绝
 * - 分片缺失时返回 1005 + 精确 missingChunkIndexes，不落最终文件、不改状态
 * - 状态冲突（INIT/COMPLETED 1010）、过期任务 410
 * - 全部分片到齐后按序流式拼接：字节一致、整体摘要正确、任务 MERGING 且持有 lock_at、
 *   不写 resources（T-5.8 边界）
 * - 并发两次合并请求仅一次生效（1 × 200 + 1 × 1010）
 * - 合并中途流失败：删除半截最终文件、释放锁回退 UPLOADING、后续重试成功
 * - 2GB 真实合并全程服务端 RSS 峰值增长 < 100MB
 *
 * 用法：`node scripts/probe-upload-merge.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { PrismaClient } from '@prisma/client';
import { parse as parseYaml } from 'yaml';

const execFileAsync = promisify(execFile);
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
const port = 3119;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_merge_a_${probeId}`;
const userB = `__probe_merge_b_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-merge-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-merge-temp-${probeId}`);
const MB = 1024 * 1024;
const GB = 1024 * MB;
const chunkSize = 20 * MB;
const smallSize = 21 * MB + 64 * 1024;
const smallTotalChunks = 2;
const BIG_SIZE = 2 * GB;
const BIG_CHUNK_SIZE = 20 * MB;
const BIG_TOTAL_CHUNKS = Math.ceil(BIG_SIZE / BIG_CHUNK_SIZE); // 103（末片 8 字节）
const PATTERN_LEN = 64 * 1024;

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
async function rssOf(pid) {
  const { stdout } = await execFileAsync('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-Process -Id ${pid}).WorkingSet64`,
  ]);
  return Number(String(stdout).trim());
}
function patternFor(index, fillByte) {
  return Buffer.alloc(PATTERN_LEN, fillByte ?? 0x41 + (index % 26));
}
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function expectedChunkSize(totalSize, index, sizeOfChunk) {
  return index === Math.ceil(totalSize / sizeOfChunk) - 1
    ? totalSize - (Math.ceil(totalSize / sizeOfChunk) - 1) * sizeOfChunk
    : sizeOfChunk;
}
function buildPatternData(totalSize, index, sizeOfChunk, fillByte) {
  const len = expectedChunkSize(totalSize, index, sizeOfChunk);
  const out = Buffer.alloc(len);
  const pattern = patternFor(index, fillByte);
  for (let offset = 0; offset < len; offset += PATTERN_LEN) {
    pattern.copy(out, offset, 0, Math.min(PATTERN_LEN, len - offset));
  }
  return out;
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
    UPLOAD_CHUNK_SIZE_BYTES: String(chunkSize),
    UPLOAD_MAX_CHUNK_SIZE_BYTES: String(chunkSize),
    RATE_LIMIT_UPLOAD_MAX: '200',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => {
  const text = String(chunk);
  if (text.includes('"level":50') || text.includes('ERROR'))
    console.error(`[server:${port}] ${text.trim()}`);
});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

let conn;
let prisma;
let createdFinalPaths = [];
try {
  conn = await mysql.createConnection(db);
  prisma = new PrismaClient();
  const hash = await bcrypt.hash(password, 8);
  for (const username of [userA, userB]) {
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
  async function initTask({ name, size, totalChunks, fileKey, chunkHashes, auth = authA }) {
    const res = await postJson(
      '/uploads/init',
      {
        fileKey,
        name,
        size,
        mime: name.endsWith('.zip') ? 'application/zip' : 'application/pdf',
        chunkSize,
        totalChunks,
        chunkHashes: chunkHashes.slice(0, totalChunks),
      },
      auth,
    );
    if (res.body.code !== 0) throw new Error(`初始化失败: ${JSON.stringify(res.body)}`);
    return res.body.data.uploadId;
  }
  async function uploadChunkRaw(uploadId, index, data, auth = authA) {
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
  const callMerge = (uploadId, body = {}, auth = authA) =>
    postJson(
      `/uploads/${encodeURIComponent(uploadId)}/merge`,
      { fileHash: 'a'.repeat(64), ...body },
      auth,
    );

  const smallData = [0, 1].map((i) => buildPatternData(smallSize, i, chunkSize));
  const smallOverallHash = createHash('sha256')
    .update(smallData[0])
    .update(smallData[1])
    .digest('hex');
  const dummyHashes = Array.from({ length: 10 }, (_, i) => sha256Hex(Buffer.from(`hash-${i}`)));

  // 1. 认证、CSRF 与归属校验
  const smallFileKey = sha256Hex(Buffer.from('probe-merge-small'));
  const idForAuth = await initTask({
    name: 'probe-auth.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    fileKey: smallFileKey,
    chunkHashes: dummyHashes,
  });
  const anon = await callMerge(
    idForAuth,
    {},
    { cookie: authA.cookie.split(';')[0], csrfToken: authA.csrfToken },
  );
  assert(anon.status === 401 && anon.body.code === 401, '未登录调用合并接口返回 401');
  const noCsrf = await callMerge(idForAuth, {}, { cookie: authA.cookie, csrfToken: '' });
  assert(noCsrf.status === 403, '缺少 CSRF token 调用合并接口返回 403');
  const other = await callMerge(idForAuth, {}, authB);
  assert(other.status === 403 && other.body.code === 403, '他人 upload_id 合并返回 403');
  const nonexistent = await callMerge('00000000-0000-4000-8000-000000000000');
  assert(
    nonexistent.status === 403 && nonexistent.body.code === 403,
    '不存在的 upload_id 合并同样返回 403',
  );

  // 2. 参数校验
  const badParams = [
    ['路径穿越 upload_id', '../etc/passwd', { fileHash: 'a'.repeat(64) }, 1008],
    ['非法整体摘要', idForAuth, { fileHash: 'not-hex' }, 1001],
    ['客户端路径字段', idForAuth, { fileHash: 'a'.repeat(64), tempDir: 'foo' }, 1001],
    ['uploadId 与路径不一致', idForAuth, { uploadId: 'other', fileHash: 'a'.repeat(64) }, 1001],
    ['备注超长', idForAuth, { fileHash: 'a'.repeat(64), remark: 'x'.repeat(501) }, 1001],
  ];
  for (const [label, id, body, code] of badParams) {
    const res = await callMerge(id, body);
    assert(res.body.code === code, `${label} 被拒（code=${code}）`);
  }
  const initStatus = await prisma.uploadTask.findUnique({ where: { id: idForAuth } });
  assert(
    initStatus.status === 'INIT' && initStatus.lockAt === null,
    '参数校验失败未推进状态或加锁',
  );

  // 3. 分片缺失时拒绝并返回精确缺失索引
  const initMerge = await callMerge(idForAuth, { fileHash: smallOverallHash });
  assert(initMerge.body.code === 1010, 'INIT 状态尚不可合并，返回 1010');

  assert(
    (await uploadChunkRaw(idForAuth, 0, smallData[0])).body.code === 0,
    '上传小文件第 0 片成功',
  );
  // 移除第 0 片的文件与登记，模拟全部缺失（任务已推进至 UPLOADING）
  rmSync(join(tempRoot, idForAuth, '0'), { force: true });
  await prisma.uploadChunk.delete({
    where: { uploadId_chunkIndex: { uploadId: idForAuth, chunkIndex: 0 } },
  });
  const missingRes = await callMerge(idForAuth, { fileHash: smallOverallHash });
  assert(
    missingRes.status === 409 &&
      missingRes.body.code === 1005 &&
      JSON.stringify(missingRes.body.data?.missingChunkIndexes) === JSON.stringify([0, 1]),
    '全部分片缺失时返回 1005 与精确索引 [0,1]',
  );
  assert(missingRes.body.message.includes('0、1'), '缺失索引同时出现在中文错误提示中');
  const [[taskRowForMissing]] = await conn.query(
    'SELECT status, lock_at FROM upload_tasks WHERE id = ?',
    [idForAuth],
  );
  assert(
    taskRowForMissing.status === 'UPLOADING' && taskRowForMissing.lock_at === null,
    '缺失分片被拒后任务状态与锁未变化',
  );

  // 只上传第 0 片，再合并应仅报 [1]
  assert((await uploadChunkRaw(idForAuth, 0, smallData[0])).body.code === 0, '重新上传第 0 片成功');
  const missingOne = await callMerge(idForAuth, { fileHash: smallOverallHash });
  assert(
    missingOne.body.code === 1005 &&
      JSON.stringify(missingOne.body.data?.missingChunkIndexes) === JSON.stringify([1]),
    '仅缺第 1 片时返回精确索引 [1]',
  );

  // 4. 全部分片到齐后合并：流式拼接、字节一致、状态锁生效、不写 resources
  assert(
    (await uploadChunkRaw(idForAuth, 1, smallData[1])).body.code === 0,
    '上传小文件第 1 片成功',
  );
  const merged = await callMerge(idForAuth, {
    fileHash: smallOverallHash,
    remark: '探针备注',
  });
  assert(merged.status === 200 && merged.body.code === 0, '全部分片到齐后合并成功');
  assert(
    merged.body.data.size === smallSize && merged.body.data.sha256 === smallOverallHash,
    '合并响应大小与流式计算的整文件 SHA-256 一致',
  );
  const [[taskRowAfterMerge]] = await conn.query(
    'SELECT status, lock_at, content_hash, remark, relative_target_path FROM upload_tasks WHERE id = ?',
    [idForAuth],
  );
  assert(
    taskRowAfterMerge.status === 'MERGING' && taskRowAfterMerge.lock_at !== null,
    '合并成功后任务处于 MERGING 且持有 lock_at（T-5.8 收尾）',
  );
  assert(
    taskRowAfterMerge.content_hash === smallOverallHash && taskRowAfterMerge.remark === '探针备注',
    '合并请求的整体摘要与备注已落库供 T-5.8 使用',
  );
  const finalPath = join(storageRoot, taskRowAfterMerge.relative_target_path);
  createdFinalPaths.push(finalPath);
  assert(existsSync(finalPath), '最终文件已生成');
  assert(
    readFileSync(finalPath).equals(Buffer.concat(smallData)),
    '合并后最终文件字节与源文件完全一致',
  );
  const [[resourcesCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [userA],
  );
  assert(resourcesCount.n === 0, 'T-5.7 阶段不写 resources（T-5.8 边界）');
  const [[chunksCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [idForAuth],
  );
  assert(chunksCount.n === 2, 'T-5.7 阶段保留 upload_chunks 登记（T-5.8 清理）');

  // 5. 并发两次合并请求仅一次生效
  const concurrentFileKey = sha256Hex(Buffer.from('probe-merge-concurrent'));
  const concurrentId = await initTask({
    name: 'probe-concurrent.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    fileKey: concurrentFileKey,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(concurrentId, 0, smallData[0]);
  await uploadChunkRaw(concurrentId, 1, smallData[1]);
  const [c1, c2] = await Promise.all([
    callMerge(concurrentId, { fileHash: smallOverallHash }),
    callMerge(concurrentId, { fileHash: smallOverallHash }),
  ]);
  const statuses = [c1, c2].map((r) => r.status).sort();
  const codes = [c1, c2].map((r) => r.body.code).sort();
  assert(
    JSON.stringify(statuses) === JSON.stringify([200, 409]) &&
      JSON.stringify(codes) === JSON.stringify([0, 1010]),
    '并发两次合并请求仅一次生效（1 × 200 + 1 × 1010）',
  );
  const [[concurrentRow]] = await conn.query(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [concurrentId],
  );
  const concurrentFinal = join(storageRoot, concurrentRow.relative_target_path);
  createdFinalPaths.push(concurrentFinal);
  assert(
    readFileSync(concurrentFinal).equals(Buffer.concat(smallData)),
    '并发合并胜出者的最终文件字节一致',
  );

  // 6. 合并中途流失败：删除半截最终文件、释放锁回退 UPLOADING、可重试
  const failFileKey = sha256Hex(Buffer.from('probe-merge-fail'));
  const failId = await initTask({
    name: 'probe-fail.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    fileKey: failFileKey,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(failId, 0, smallData[0]);
  await uploadChunkRaw(failId, 1, smallData[1]);
  const distFile = (relative) => pathToFileURL(join(ROOT, 'apps', 'server', 'dist', relative)).href;
  const { UploadMergeService } = await import(distFile('modules/uploads/upload-merge.service.js'));
  const { UploadTempPaths } = await import(distFile('modules/uploads/upload-temp-paths.js'));
  const { FileSafetyService } = await import(distFile('common/security/file-safety.js'));
  const { LocalStorageAdapter } = await import(distFile('storage/local-storage.adapter.js'));
  const finalStorage = new LocalStorageAdapter(storageRoot);
  const tempStorage = new LocalStorageAdapter(tempRoot);
  const realPaths = new UploadTempPaths(
    tempStorage,
    finalStorage,
    new FileSafetyService({ upload: rawConfig.upload }),
  );
  const failingPaths = Object.create(realPaths);
  failingPaths.openChunkForRead = async (uploadId, index, tc) => {
    if (index === 1) {
      const { Readable } = await import('node:stream');
      return Readable.from(
        (async function* () {
          yield patternFor(1);
          throw new Error('simulated mid-stream read failure');
        })(),
      );
    }
    return realPaths.openChunkForRead(uploadId, index, tc);
  };
  const mergeService = new UploadMergeService(
    { client: prisma },
    { run: (fn) => prisma.$transaction(fn) },
    failingPaths,
    { info() {}, warn() {}, error() {} },
  );
  let failedAsExpected = false;
  try {
    await mergeService.handle(
      failId,
      { fileHash: smallOverallHash },
      { userId: userA, role: 'SUB_ADMIN' },
    );
  } catch {
    failedAsExpected = true;
  }
  assert(failedAsExpected, '合并中途读取失败时抛出异常');
  const [[failRow]] = await conn.query(
    'SELECT status, lock_at, relative_target_path FROM upload_tasks WHERE id = ?',
    [failId],
  );
  assert(
    failRow.status === 'UPLOADING' && failRow.lock_at === null,
    '合并失败后释放锁并回退 UPLOADING（任务可重试）',
  );
  assert(!existsSync(join(storageRoot, failRow.relative_target_path)), '半截最终文件已删除');
  const [[failChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [failId],
  );
  assert(failChunks.n === 2, '合并失败未破坏已上传分片登记');
  const retry = await callMerge(failId, { fileHash: smallOverallHash });
  assert(
    retry.body.code === 0 && retry.body.data.sha256 === smallOverallHash,
    '合并失败回退后可重新合并成功',
  );
  createdFinalPaths.push(join(storageRoot, failRow.relative_target_path));

  // 7. 状态冲突与过期任务
  const later = await callMerge(concurrentId, { fileHash: smallOverallHash });
  assert(later.body.code === 1010, 'MERGING 状态下重复合并返回 1010');
  const expiredFileKey = sha256Hex(Buffer.from('probe-merge-expired'));
  const expiredId = await initTask({
    name: 'probe-expired.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    fileKey: expiredFileKey,
    chunkHashes: dummyHashes,
  });
  await prisma.uploadTask.update({
    where: { id: expiredId },
    data: { expiresAt: new Date(Date.now() - 60_000), status: 'UPLOADING' },
  });
  const expired = await callMerge(expiredId, { fileHash: smallOverallHash });
  assert(expired.status === 410 && expired.body.code === 1009, '过期任务合并返回 410 / 1009');

  // 8. 2GB 真实合并与常驻内存 < 100MB 采样
  console.log(`INFO 正在生成 2GB 分片样本（${BIG_TOTAL_CHUNKS} 片，流式生成）…`);
  const bigFileKey = sha256Hex(Buffer.from('probe-merge-2gb'));
  const bigId = await initTask({
    name: 'probe-2gb.zip',
    size: BIG_SIZE,
    totalChunks: BIG_TOTAL_CHUNKS,
    fileKey: bigFileKey,
    chunkHashes: Array.from({ length: BIG_TOTAL_CHUNKS }, () => 'a'.repeat(64)),
  });
  const bigDigest = createHash('sha256');
  for (let index = 0; index < BIG_TOTAL_CHUNKS; index += 1) {
    const chunkLen = expectedChunkSize(BIG_SIZE, index, BIG_CHUNK_SIZE);
    const pattern = patternFor(index);
    const chunkPath = join(tempRoot, bigId, String(index));
    const writable = createWriteStream(chunkPath, { flags: 'wx' });
    for (let written = 0; written < chunkLen; written += PATTERN_LEN) {
      const piece = pattern.subarray(0, Math.min(PATTERN_LEN, chunkLen - written));
      await new Promise((resolveWrite, rejectWrite) => {
        writable.write(piece, (err) => (err ? rejectWrite(err) : resolveWrite()));
      });
      bigDigest.update(piece);
    }
    await new Promise((resolveEnd, rejectEnd) => {
      writable.end((err) => (err ? rejectEnd(err) : resolveEnd()));
    });
    await prisma.uploadChunk.create({
      data: {
        uploadId: bigId,
        chunkIndex: index,
        size: chunkLen,
        hash: 'a'.repeat(64),
        relativePath: `${bigId}/${index}`,
      },
    });
  }
  await prisma.uploadTask.update({ where: { id: bigId }, data: { status: 'UPLOADING' } });
  const bigExpectedHash = bigDigest.digest('hex');

  const beforeRss = await rssOf(child.pid);
  let peakRss = beforeRss;
  const sampler = setInterval(async () => {
    try {
      peakRss = Math.max(peakRss, await rssOf(child.pid));
    } catch {
      // 采样失败忽略
    }
  }, 500);
  const bigMerge = await callMerge(bigId, { fileHash: bigExpectedHash });
  await new Promise((r) => setTimeout(r, 300));
  clearInterval(sampler);
  peakRss = Math.max(peakRss, await rssOf(child.pid));
  const rssGrowthMb = (peakRss - beforeRss) / MB;
  assert(
    bigMerge.status === 200 &&
      bigMerge.body.code === 0 &&
      bigMerge.body.data.size === BIG_SIZE &&
      bigMerge.body.data.sha256 === bigExpectedHash,
    '2GB 合并成功且字节数、整体摘要准确',
  );
  assert(
    rssGrowthMb < 100,
    `2GB 合并期间服务端 RSS 峰值增长 ${rssGrowthMb.toFixed(1)} MB（< 100 MB）`,
  );
  const [[bigRow]] = await conn.query(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [bigId],
  );
  const bigFinal = join(storageRoot, bigRow.relative_target_path);
  createdFinalPaths.push(bigFinal);
  const bigStat = await stat(bigFinal);
  assert(bigStat.size === BIG_SIZE, '2GB 最终文件大小准确');
  const handle = await open(bigFinal, 'r');
  try {
    const head = Buffer.alloc(PATTERN_LEN);
    const middle = Buffer.alloc(PATTERN_LEN);
    const tail = Buffer.alloc(8);
    await handle.read(head, 0, PATTERN_LEN, 0);
    await handle.read(middle, 0, PATTERN_LEN, Math.floor(BIG_SIZE / 2));
    await handle.read(tail, 0, 8, BIG_SIZE - 8);
    assert(
      head.equals(patternFor(0)) &&
        middle.equals(patternFor(Math.floor(BIG_SIZE / 2 / BIG_CHUNK_SIZE))) &&
        tail.equals(patternFor(BIG_TOTAL_CHUNKS - 1).subarray(0, 8)),
      '2GB 最终文件首/中/尾抽样字节与源分片一致',
    );
  } finally {
    await handle.close();
  }
  const [[bigResources]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [userA],
  );
  assert(bigResources.n === 0, '2GB 合并后 T-5.7 阶段仍不写 resources');
} finally {
  if (prisma) await prisma.$disconnect().catch(() => {});
  for (const path of createdFinalPaths) rmSync(path, { force: true });
  if (conn) {
    for (const username of [userA, userB]) {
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
    `\nT-5.7 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.7 合并接口探针全部通过。');
