#!/usr/bin/env node
/**
 * T-5.8 合并校验、事务落库与清理端到端探针（§5.2 步骤 6 / §6.1 事务）
 *
 * 启动真实后端（3119）与独立临时目录，覆盖：
 * - 未登录 401、缺 CSRF 403、他人/不存在 upload_id 统一 403、参数与状态冲突
 * - 分片缺失返回 1005 + 精确 missingChunkIndexes
 * - 摘要 / file_key 不符：1006，无 resources、无最终文件、释放锁回退 UPLOADING，改正后可重试
 * - 事务失败（可逆列约束模拟）：回滚 resources、删最终文件、释放锁，恢复后可重试成功
 * - 成功合并：流式 SHA-256 与 file_key 一致、单事务写 resources/删 upload_chunks/置 COMPLETED 清锁、
 *   临时目录清空、UPLOAD_COMPLETE 审计落库、返回资源信息、最终文件字节一致
 * - 并发两次合并仅一次生效；中途流失败删除半截最终文件并可重试
 * - 2GB 真实合并全程服务端 RSS 峰值增长 < 100MB，资源落库正确
 *
 * 用法：`node scripts/probe-upload-merge.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
function computeFileKey(name, size, contentHash, lm = lastModified) {
  return sha256Hex(`${name.trim().toLowerCase()}|${size}|${lm}|${contentHash}`);
}
function expectedChunkSize(totalSize, index, sizeOfChunk) {
  const total = Math.ceil(totalSize / sizeOfChunk);
  return index === total - 1 ? totalSize - (total - 1) * sizeOfChunk : sizeOfChunk;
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
let remarkColumnRestored = true;
const createdFinalPaths = [];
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
  async function initTask({
    name,
    size,
    totalChunks,
    contentHash,
    fileKey,
    lm = lastModified,
    chunkHashes,
    auth = authA,
  }) {
    const res = await postJson(
      '/uploads/init',
      {
        fileKey: fileKey ?? computeFileKey(name, size, contentHash, lm),
        name,
        size,
        mime: name.endsWith('.zip') ? 'application/zip' : 'application/pdf',
        lastModified: lm,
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
  const smallFileKey = computeFileKey('probe-auth.pdf', smallSize, smallOverallHash);
  const dummyHashes = Array.from({ length: 10 }, (_, i) => sha256Hex(Buffer.from(`hash-${i}`)));

  // 1. 认证、CSRF 与归属校验
  const idForAuth = await initTask({
    name: 'probe-auth.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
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
    initStatus.status === 'INIT' &&
      initStatus.lockAt === null &&
      initStatus.lastModified === BigInt(lastModified),
    '参数校验失败未推进状态或加锁，lastModified 正确落库',
  );

  // 3. 分片缺失时拒绝并返回精确缺失索引
  const initMerge = await callMerge(idForAuth, { fileHash: smallOverallHash });
  assert(initMerge.body.code === 1010, 'INIT 状态尚不可合并，返回 1010');
  assert(
    (await uploadChunkRaw(idForAuth, 0, smallData[0])).body.code === 0,
    '上传小文件第 0 片成功',
  );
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
  assert((await uploadChunkRaw(idForAuth, 0, smallData[0])).body.code === 0, '重新上传第 0 片成功');
  const missingOne = await callMerge(idForAuth, { fileHash: smallOverallHash });
  assert(
    missingOne.body.code === 1005 &&
      JSON.stringify(missingOne.body.data?.missingChunkIndexes) === JSON.stringify([1]),
    '仅缺第 1 片时返回精确索引 [1]',
  );

  // 4. 全部分片到齐后合并：摘要比对 + 事务落库 + 清理 + 审计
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
    merged.body.data.size === smallSize &&
      merged.body.data.sha256 === smallOverallHash &&
      merged.body.data.resource?.size === smallSize &&
      merged.body.data.resource?.sha256 === smallOverallHash &&
      merged.body.data.resource?.fileKey === smallFileKey &&
      merged.body.data.resource?.remark === '探针备注' &&
      merged.body.data.resource?.instantUpload === false,
    '响应含流式摘要与正确资源信息',
  );
  const [[taskRowAfterMerge]] = await conn.query(
    'SELECT status, lock_at, content_hash, remark, relative_target_path FROM upload_tasks WHERE id = ?',
    [idForAuth],
  );
  assert(
    taskRowAfterMerge.status === 'COMPLETED' && taskRowAfterMerge.lock_at === null,
    '合并成功后任务置 COMPLETED 且锁已释放',
  );
  const finalPath = join(storageRoot, taskRowAfterMerge.relative_target_path);
  createdFinalPaths.push(finalPath);
  assert(existsSync(finalPath), '最终文件已生成');
  assert(
    readFileSync(finalPath).equals(Buffer.concat(smallData)),
    '合并后最终文件字节与源文件完全一致',
  );
  assert(!existsSync(join(tempRoot, idForAuth)), '临时分片目录已清理');
  const [[chunksCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [idForAuth],
  );
  assert(chunksCount.n === 0, 'upload_chunks 登记已在事务内删除');
  const [[resRow]] = await conn.query('SELECT * FROM resources WHERE id = ?', [
    merged.body.data.resource.id,
  ]);
  assert(
    resRow?.original_name === 'probe-auth.pdf' &&
      resRow?.relative_path === taskRowAfterMerge.relative_target_path &&
      resRow?.content_hash === smallOverallHash &&
      resRow?.file_key === smallFileKey &&
      resRow?.remark === '探针备注' &&
      resRow?.uploader_id === userA,
    'resources 元信息（相对路径、摘要、file_key、备注、归属）准确',
  );
  const [[auditRow]] = await conn.query(
    "SELECT action, result, resource_name, detail FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE' ORDER BY id DESC LIMIT 1",
    [userA],
  );
  assert(
    auditRow?.action === 'UPLOAD_COMPLETE' &&
      auditRow.result === 'SUCCESS' &&
      auditRow.resource_name === 'probe-auth.pdf' &&
      auditRow.detail.includes('分片合并'),
    'UPLOAD_COMPLETE 操作日志已写入',
  );

  // 5. 并发两次合并仅一次生效
  const concurrentId = await initTask({
    name: 'probe-concurrent.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(concurrentId, 0, smallData[0]);
  await uploadChunkRaw(concurrentId, 1, smallData[1]);
  const [c1, c2] = await Promise.all([
    callMerge(concurrentId, { fileHash: smallOverallHash }),
    callMerge(concurrentId, { fileHash: smallOverallHash }),
  ]);
  // T-7.5 后并发重复合并可能分别落为「一次 200 + 一次 1010」或「两次 200 返回同一资源」，
  // 两种形态都必须只产生一条资源记录与同一个最终文件。
  const cWins = [c1, c2].filter((r) => r.body.code === 0);
  const cLoses = [c1, c2].filter((r) => r.body.code === 1010);
  assert(
    cWins.length >= 1 &&
      cWins.length + cLoses.length === 2 &&
      cWins.every((r) => r.status === 200) &&
      cLoses.every((r) => r.status === 409) &&
      cWins.every((r) => r.body.data.resource.id === cWins[0].body.data.resource.id),
    '并发两次合并请求仅产生同一资源（1 × 200 + 1 × 1010 或 2 × 相同资源）',
  );
  const cWinnerId = cWins[0].body.data.resource.id;
  const [[concurrentRow]] = await conn.query(
    'SELECT relative_target_path, file_key FROM upload_tasks WHERE id = ?',
    [concurrentId],
  );
  const concurrentFinal = join(storageRoot, concurrentRow.relative_target_path);
  createdFinalPaths.push(concurrentFinal);
  assert(
    readFileSync(concurrentFinal).equals(Buffer.concat(smallData)),
    '并发合并胜出者最终文件字节一致',
  );

  // 6. 摘要 / file_key 不符：不产生资源记录与最终文件，释放锁后可纠正重试
  const badHashId = await initTask({
    name: 'probe-badhash.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(badHashId, 0, smallData[0]);
  await uploadChunkRaw(badHashId, 1, smallData[1]);
  const [[badHashTask]] = await conn.query(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [badHashId],
  );
  const badHashFinal = join(storageRoot, badHashTask.relative_target_path);
  const badHashRes = await callMerge(badHashId, { fileHash: 'b'.repeat(64) });
  assert(badHashRes.body.code === 1006, '提交整体摘要与合并字节不符时返回 1006');
  assert(!existsSync(badHashFinal), '摘要不符时不产生最终文件');
  const [[badHashResources]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE file_key = ?',
    [computeFileKey('probe-badhash.pdf', smallSize, smallOverallHash)],
  );
  assert(badHashResources.n === 0, '摘要不符时不产生资源记录');
  const [[badHashRow]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    badHashId,
  ]);
  assert(
    badHashRow.status === 'UPLOADING' && badHashRow.lock_at === null,
    '摘要不符后释放锁回退 UPLOADING',
  );
  const correctedHash = await callMerge(badHashId, { fileHash: smallOverallHash });
  assert(
    correctedHash.body.code === 0 && correctedHash.body.data.resource.sha256 === smallOverallHash,
    '整体摘要改正后可重新合并成功',
  );
  createdFinalPaths.push(badHashFinal);

  const badKeyName = 'probe-badkey.pdf';
  const badKeyId = await initTask({
    name: badKeyName,
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(badKeyId, 0, smallData[0]);
  await uploadChunkRaw(badKeyId, 1, smallData[1]);
  const [[badKeyTask]] = await conn.query(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [badKeyId],
  );
  const badKeyFinal = join(storageRoot, badKeyTask.relative_target_path);
  await prisma.uploadTask.update({
    where: { id: badKeyId },
    data: { fileKey: computeFileKey(badKeyName, smallSize, 'c'.repeat(64)) },
  });
  const badKeyRes = await callMerge(badKeyId, { fileHash: smallOverallHash });
  assert(badKeyRes.body.code === 1006, '合并内容重算 file_key 与任务 file_key 不符时返回 1006');
  assert(!existsSync(badKeyFinal), 'file_key 不符时不产生最终文件');
  const [[badKeyResources]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE file_key = ?',
    [computeFileKey(badKeyName, smallSize, smallOverallHash)],
  );
  assert(badKeyResources.n === 0, 'file_key 不符时不产生资源记录');
  await prisma.uploadTask.update({
    where: { id: badKeyId },
    data: { fileKey: computeFileKey(badKeyName, smallSize, smallOverallHash) },
  });
  assert(
    (await callMerge(badKeyId, { fileHash: smallOverallHash })).body.code === 0,
    'file_key 纠正后可重试成功',
  );
  createdFinalPaths.push(badKeyFinal);

  // 7. 合并中途流失败与事务失败回滚（可逆列约束模拟）
  const failId = await initTask({
    name: 'probe-fail.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(failId, 0, smallData[0]);
  await uploadChunkRaw(failId, 1, smallData[1]);
  const distFile = (relative) => pathToFileURL(join(ROOT, 'apps', 'server', 'dist', relative)).href;
  const { UploadMergeService } = await import(distFile('modules/uploads/upload-merge.service.js'));
  const { UploadTempPaths } = await import(distFile('modules/uploads/upload-temp-paths.js'));
  const { FileSafetyService } = await import(distFile('common/security/file-safety.js'));
  const { FileIdentityService } = await import(
    distFile('modules/uploads/file-identity.service.js')
  );
  const { LocalStorageAdapter } = await import(distFile('storage/local-storage.adapter.js'));
  const realPaths = new UploadTempPaths(
    new LocalStorageAdapter(tempRoot),
    new LocalStorageAdapter(storageRoot),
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
    new FileIdentityService(),
    { record: async () => {} },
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

  // 事务失败：临时新增 NOT NULL 无默认值列制造 resources 插入失败，验证事务回滚 + 删最终文件 + 可重试
  const txId = await initTask({
    name: 'probe-txfail.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await uploadChunkRaw(txId, 0, smallData[0]);
  await uploadChunkRaw(txId, 1, smallData[1]);
  const [[txTask]] = await conn.query(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [txId],
  );
  const txFinal = join(storageRoot, txTask.relative_target_path);
  await conn.query('ALTER TABLE resources ADD COLUMN probe_fail INT NOT NULL');
  remarkColumnRestored = false;
  const txFail = await callMerge(txId, { fileHash: smallOverallHash, remark: '事务失败探针' });
  await conn.query('ALTER TABLE resources DROP COLUMN probe_fail');
  remarkColumnRestored = true;
  assert(txFail.body.code === 500, '事务写入 resources 失败时返回 500');
  assert(!existsSync(txFinal), '事务失败后删除半截最终文件');
  const [[txChunks]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [txId],
  );
  const [[txRow]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    txId,
  ]);
  assert(
    txChunks.n === 2 && txRow.status === 'UPLOADING' && txRow.lock_at === null,
    '事务失败后分片登记保留且任务回退可重试',
  );
  const txRetry = await callMerge(txId, { fileHash: smallOverallHash, remark: '事务失败探针' });
  assert(
    txRetry.body.code === 0 && txRetry.body.data.resource.remark === '事务失败探针',
    '事务失败恢复后可重新合并成功',
  );
  createdFinalPaths.push(txFinal);

  // 8. 状态冲突与过期任务
  const later = await callMerge(concurrentId, { fileHash: smallOverallHash });
  const [[concurrentResources]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ? AND file_key = ?',
    [userA, concurrentRow.file_key],
  );
  assert(
    later.body.code === 0 &&
      later.body.data.resource.id === cWinnerId &&
      later.body.data.sha256 === smallOverallHash &&
      Number(concurrentResources.n) === 1,
    'COMPLETED 状态下重复合并幂等返回同一资源且不新增资源记录',
  );
  const laterWrongHash = await callMerge(concurrentId, {
    fileHash: smallOverallHash.replace(/^./, (c) => (c === '0' ? '1' : '0')),
  });
  assert(laterWrongHash.body.code === 1010, 'COMPLETED 状态下携带不一致摘要的重复合并返回 1010');
  const expiredId = await initTask({
    name: 'probe-expired.pdf',
    size: smallSize,
    totalChunks: smallTotalChunks,
    contentHash: smallOverallHash,
    chunkHashes: dummyHashes,
  });
  await prisma.uploadTask.update({
    where: { id: expiredId },
    data: { expiresAt: new Date(Date.now() - 60_000), status: 'UPLOADING' },
  });
  const expired = await callMerge(expiredId, { fileHash: smallOverallHash });
  assert(expired.status === 410 && expired.body.code === 1009, '过期任务合并返回 410 / 1009');

  // 9. 2GB 真实合并与常驻内存 < 100MB 采样
  console.log(`INFO 正在生成 2GB 分片样本（${BIG_TOTAL_CHUNKS} 片，流式生成）…`);
  const bigId = await initTask({
    name: 'probe-2gb.zip',
    size: BIG_SIZE,
    totalChunks: BIG_TOTAL_CHUNKS,
    fileKey: 'a'.repeat(64),
    chunkHashes: Array.from({ length: BIG_TOTAL_CHUNKS }, () => 'a'.repeat(64)),
  });
  const bigDigest = createHash('sha256');
  for (let index = 0; index < BIG_TOTAL_CHUNKS; index += 1) {
    const chunkLen = expectedChunkSize(BIG_SIZE, index, BIG_CHUNK_SIZE);
    const pattern = patternFor(index);
    const writable = createWriteStream(join(tempRoot, bigId, String(index)), { flags: 'wx' });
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
  const bigExpectedHash = bigDigest.digest('hex');
  await prisma.uploadTask.update({
    where: { id: bigId },
    data: {
      status: 'UPLOADING',
      fileKey: computeFileKey('probe-2gb.zip', BIG_SIZE, bigExpectedHash),
    },
  });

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
      bigMerge.body.data.sha256 === bigExpectedHash &&
      bigMerge.body.data.resource?.size === BIG_SIZE,
    '2GB 合并成功且字节数、整体摘要与资源记录准确',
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
  assert((await stat(bigFinal)).size === BIG_SIZE, '2GB 最终文件大小准确');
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
    'SELECT COUNT(*) AS n FROM resources WHERE file_key = ?',
    [computeFileKey('probe-2gb.zip', BIG_SIZE, bigExpectedHash)],
  );
  assert(bigResources.n === 1, '2GB 合并后仅 1 条资源记录，无重复');
  assert(!existsSync(join(tempRoot, bigId)), '2GB 合并后 103 个临时分片已清空');
} finally {
  if (!remarkColumnRestored && conn) {
    await conn.query('ALTER TABLE resources DROP COLUMN probe_fail').catch(() => {});
  }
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
    `\nT-5.8 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.8 合并校验、事务落库与清理探针全部通过。');
