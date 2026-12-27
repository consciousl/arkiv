#!/usr/bin/env node
/**
 * T-5.9 取消上传接口端到端探针（§5.5 取消 / §5.3 用户主动取消）
 *
 * 启动真实后端（3120）与独立临时目录，覆盖：
 * - 未登录 401、缺 CSRF 403、他人/不存在 upload_id 统一 403
 * - 路径穿越、客户端路径字段、uploadId 不一致拒绝
 * - INIT / UPLOADING 取消：任务与 upload_chunks 级联删除、临时目录清空、
 *   进度/合并/分片接口均拒绝、不产生 resources
 * - 取消后可重新初始化同一文件（新 upload_id）
 * - MERGING 明确拒绝 1010、COMPLETED 终态拒绝 1010、过期任务 410
 * - 并发两次取消仅一次成功
 * - 临时目录清理失败记 upload.cleanup_failed 且不阻塞取消结果
 *
 * 用法：`node scripts/probe-upload-cancel.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { PrismaClient } from '@prisma/client';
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
const port = 3120;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_cancel_a_${probeId}`;
const userB = `__probe_cancel_b_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-cancel-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-cancel-temp-${probeId}`);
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
function fileKeyFor(name, contentHash) {
  return sha256Hex(`${name.trim().toLowerCase()}|${smallSize}|${lastModified}|${contentHash}`);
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
  async function getJson(path, auth = authA) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      headers: { Cookie: auth?.cookie ?? '', 'X-CSRF-Token': auth?.csrfToken ?? '' },
    });
    return { status: res.status, body: await res.json() };
  }
  async function initTask(name, contentHash) {
    const chunkHashes = Array.from({ length: totalChunks }, () => sha256Hex(Buffer.from(name)));
    const res = await postJson('/uploads/init', {
      fileKey: fileKeyFor(name, contentHash),
      name,
      size: smallSize,
      mime: 'application/pdf',
      lastModified,
      chunkSize,
      totalChunks,
      chunkHashes,
    });
    if (res.body.code !== 0) throw new Error(`初始化失败: ${JSON.stringify(res.body)}`);
    return res.body.data.uploadId;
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
  const callCancel = (uploadId, body = {}, auth = authA) =>
    postJson(`/uploads/${encodeURIComponent(uploadId)}/cancel`, body, auth);
  const callMerge = (uploadId, body = {}, auth = authA) =>
    postJson(`/uploads/${encodeURIComponent(uploadId)}/merge`, body, auth);

  const data0 = Buffer.alloc(chunkSize, 0x41);
  const contentHash = sha256Hex(Buffer.concat([data0, Buffer.alloc(MB, 0x42)]));
  const smallContentHash = sha256Hex(data0);
  const chunkHashesDummy = Array.from({ length: totalChunks }, () =>
    sha256Hex(Buffer.from('dummy')),
  );

  // 1. 认证、CSRF 与归属校验
  const idForAuth = await initTask('probe-auth.pdf', contentHash);
  const anon = await callCancel(
    idForAuth,
    {},
    { cookie: authA.cookie.split(';')[0], csrfToken: authA.csrfToken },
  );
  assert(anon.status === 401 && anon.body.code === 401, '未登录取消返回 401');
  const noCsrf = await callCancel(idForAuth, {}, { cookie: authA.cookie, csrfToken: '' });
  assert(noCsrf.status === 403, '缺少 CSRF token 取消返回 403');
  const other = await callCancel(idForAuth, {}, authB);
  assert(other.status === 403 && other.body.code === 403, '他人 upload_id 取消返回 403');
  const nonexistent = await callCancel('00000000-0000-4000-8000-000000000000');
  assert(
    nonexistent.status === 403 && nonexistent.body.code === 403,
    '不存在的 upload_id 取消同样返回 403',
  );

  // 2. 参数校验
  const badParams = [
    ['路径穿越 upload_id', '../etc/passwd', {}, 1008],
    ['客户端路径字段', idForAuth, { tempDir: 'foo' }, 1001],
    ['uploadId 与路径不一致', idForAuth, { uploadId: 'other' }, 1001],
  ];
  for (const [label, id, body, code] of badParams) {
    const res = await callCancel(id, body);
    assert(res.body.code === code, `${label} 被拒（code=${code}）`);
  }
  assert(
    (await prisma.uploadTask.findUnique({ where: { id: idForAuth } }))?.status === 'INIT',
    '参数校验失败未删除任务',
  );

  // 3. INIT 状态取消
  const initCancel = await callCancel(idForAuth);
  assert(
    initCancel.status === 200 &&
      initCancel.body.code === 0 &&
      initCancel.body.data.cancelled === true,
    'INIT 状态取消成功',
  );
  assert(!existsSync(join(tempRoot, idForAuth)), 'INIT 取消后临时目录已删除');
  const [[initTaskCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?',
    [idForAuth],
  );
  assert(initTaskCount.n === 0, 'INIT 取消后任务记录已删除');
  const afterInitProgress = await getJson(`/uploads/${idForAuth}/progress`);
  const afterInitMerge = await callMerge(idForAuth, { fileHash: contentHash });
  const afterInitChunk = await uploadChunk(idForAuth, 0, data0);
  assert(
    afterInitProgress.body.code === 403 &&
      afterInitMerge.status === 403 &&
      afterInitMerge.body.code === 403 &&
      afterInitChunk.body.code === 403 &&
      (await callCancel(idForAuth)).body.code === 403,
    'INIT 取消后进度/合并/分片/取消接口均拒绝（403）',
  );
  assert(!existsSync(join(tempRoot, idForAuth)), 'INIT 取消后再次请求不重建临时目录');

  // 4. UPLOADING 状态取消（含已上传分片）
  const uploadingId = await initTask('probe-uploading.pdf', contentHash);
  await uploadChunk(uploadingId, 0, data0);
  assert(existsSync(join(tempRoot, uploadingId, '0')), '取消前磁盘存在分片 0');
  const uploadCancel = await callCancel(uploadingId);
  assert(
    uploadCancel.body.code === 0 && uploadCancel.body.data.cancelled === true,
    'UPLOADING 取消成功',
  );
  assert(!existsSync(join(tempRoot, uploadingId)), 'UPLOADING 取消后临时目录无残留');
  const [[uploadingTaskCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?',
    [uploadingId],
  );
  const [[chunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadingId],
  );
  assert(
    uploadingTaskCount.n === 0 && chunkCount.n === 0,
    'UPLOADING 取消后任务与分片登记级联删除',
  );
  const afterUploadProgress = await getJson(`/uploads/${uploadingId}/progress`);
  const afterUploadMerge = await callMerge(uploadingId, { fileHash: contentHash });
  const afterUploadChunk = await uploadChunk(uploadingId, 1, data0);
  assert(
    afterUploadProgress.body.code === 403 &&
      afterUploadMerge.status === 403 &&
      afterUploadMerge.body.code === 403 &&
      afterUploadChunk.body.code === 403,
    'UPLOADING 取消后进度/合并/分片接口均拒绝（403）',
  );
  assert(
    !existsSync(join(tempRoot, uploadingId)),
    'UPLOADING 取消后再次请求不重建临时目录或产生分片',
  );
  const [[resourcesCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [userA],
  );
  assert(resourcesCount.n === 0, '取消不产生 resources 记录');

  // 5. 取消后重新初始化同一文件返回新任务
  const reinited = await postJson('/uploads/init', {
    fileKey: fileKeyFor('probe-uploading.pdf', contentHash),
    name: 'probe-uploading.pdf',
    size: smallSize,
    mime: 'application/pdf',
    lastModified,
    chunkSize,
    totalChunks,
    chunkHashes: chunkHashesDummy,
  });
  assert(
    reinited.body.code === 0 &&
      reinited.body.data.uploadId !== uploadingId &&
      reinited.body.data.uploadedChunkIndexes.length === 0,
    '取消后重新初始化同一文件获得全新任务',
  );
  await callCancel(reinited.body.data.uploadId);

  // 6. MERGING 明确拒绝、COMPLETED 终态拒绝、过期 410
  const mergingId = await initTask('probe-merging.pdf', contentHash);
  await prisma.uploadTask.update({
    where: { id: mergingId },
    data: { status: 'MERGING', lockAt: new Date() },
  });
  const mergingCancel = await callCancel(mergingId);
  assert(mergingCancel.body.code === 1010, 'MERGING 状态取消明确拒绝（1010）');
  const [[mergingRow]] = await conn.query('SELECT status, lock_at FROM upload_tasks WHERE id = ?', [
    mergingId,
  ]);
  assert(
    mergingRow.status === 'MERGING' && mergingRow.lock_at !== null,
    'MERGING 拒绝取消未破坏任务',
  );
  await prisma.uploadTask.update({
    where: { id: mergingId },
    data: { status: 'COMPLETED', lockAt: null },
  });
  assert((await callCancel(mergingId)).body.code === 1010, 'COMPLETED 终态取消拒绝（1010）');
  await prisma.uploadTask.update({
    where: { id: mergingId },
    data: { status: 'UPLOADING', expiresAt: new Date(Date.now() - 60_000) },
  });
  const expiredCancel = await callCancel(mergingId);
  assert(
    expiredCancel.status === 410 && expiredCancel.body.code === 1009,
    '过期任务取消返回 410 / 1009',
  );
  await prisma.uploadTask.delete({ where: { id: mergingId } });
  rmSync(join(tempRoot, mergingId), { recursive: true, force: true });

  // 7. 并发两次取消仅一次成功
  const concurrentId = await initTask('probe-concurrent.pdf', contentHash);
  const [c1, c2] = await Promise.all([callCancel(concurrentId), callCancel(concurrentId)]);
  const codes = [c1.body.code, c2.body.code].sort();
  assert(
    codes[0] === 0 && (codes[1] === 403 || codes[1] === 1010),
    `并发两次取消仅一次成功（codes=${codes.join(',')}）`,
  );
  assert(!existsSync(join(tempRoot, concurrentId)), '并发取消后临时目录无残留');

  // 8. 临时目录清理失败：记结构化日志，不阻塞已提交取消结果
  const cleanupId = await initTask('probe-cleanup-fail.pdf', smallContentHash);
  const distFile = (relative) => pathToFileURL(join(ROOT, 'apps', 'server', 'dist', relative)).href;
  const { UploadCancelService } = await import(
    distFile('modules/uploads/upload-cancel.service.js')
  );
  const { UploadTempPaths } = await import(distFile('modules/uploads/upload-temp-paths.js'));
  const { FileSafetyService } = await import(distFile('common/security/file-safety.js'));
  const { LocalStorageAdapter } = await import(distFile('storage/local-storage.adapter.js'));
  const realPaths = new UploadTempPaths(
    new LocalStorageAdapter(tempRoot),
    new LocalStorageAdapter(storageRoot),
    new FileSafetyService({ upload: rawConfig.upload }),
  );
  const failingPaths = Object.create(realPaths);
  failingPaths.removeTaskDir = async () => {
    throw new Error('simulated directory cleanup failure');
  };
  const loggedErrors = [];
  const cancelService = new UploadCancelService(
    { client: prisma },
    { run: (fn) => prisma.$transaction(fn) },
    failingPaths,
    { info() {}, warn() {}, error: (entry) => loggedErrors.push(entry) },
  );
  const cleanupResult = await cancelService.handle(cleanupId, {}, { userId: userA });
  assert(
    cleanupResult.cancelled === true &&
      loggedErrors.length === 1 &&
      loggedErrors[0].event === 'upload.cleanup_failed',
    '临时目录清理失败记 upload.cleanup_failed 且不阻塞取消结果',
  );
  const [[cleanupTaskCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?',
    [cleanupId],
  );
  assert(cleanupTaskCount.n === 0, '清理失败时数据库任务记录已删除');
  rmSync(join(tempRoot, cleanupId), { recursive: true, force: true });
} finally {
  if (prisma) await prisma.$disconnect().catch(() => {});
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
    `\nT-5.9 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.9 取消接口探针全部通过。');
