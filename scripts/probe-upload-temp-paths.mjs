#!/usr/bin/env node
/**
 * T-5.4 临时目录与分片命名规则端到端探针（§5.4 / §6.5）
 *
 * 验证：
 * - 服务端按 <upload_id>/<index> 生成分片相对路径，最终路径按 UUID+白名单扩展名生成
 * - 临时目录与最终存储目录物理分离；所有 IO 经 StorageAdapter（TEMP_STORAGE_ADAPTER）
 * - 客户端任意路径类参数均被拒绝；被篡改的登记路径被识别并清理
 * - 分片写入 wx 不覆盖、读回字节一致、任务目录可整体清理
 *
 * 用法：`node scripts/probe-upload-temp-paths.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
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
const port = 3116;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_paths_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-paths-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-paths-temp-${probeId}`);
const chunkSize = 5 * 1024 * 1024;
const size = 21 * 1024 * 1024;
const totalChunks = 5;
const fileKey = createHash('sha256').update('probe-paths-file').digest('hex');
const chunkHashes = Array.from({ length: totalChunks }, (_, i) =>
  createHash('sha256').update(`probe-paths-chunk-${i}`).digest('hex'),
);

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
function expectError(fn, expectedCode, label) {
  try {
    fn();
    assert(false, `${label}（未抛错）`);
  } catch (err) {
    assert(err?.code === expectedCode, `${label}（code=${err?.code ?? 'none'}）`);
  }
}
function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}
function listEntries(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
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
let paths;
try {
  // 1. 纯路径规则与存储适配层直验
  const { LocalStorageAdapter } = require(
    join(ROOT, 'apps', 'server', 'dist', 'storage', 'local-storage.adapter.js'),
  );
  const { FileSafetyService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'common', 'security', 'file-safety.js'),
  );
  const { UploadTempPaths } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-temp-paths.js'),
  );
  const safety = new FileSafetyService({
    upload: { allowedExtensions: rawConfig.upload.allowedExtensions },
  });
  paths = new UploadTempPaths(
    new LocalStorageAdapter(tempRoot),
    new LocalStorageAdapter(storageRoot),
    safety,
  );

  const uploadId = 'cmt5d4probe0000abcd1234efgh';
  assert(paths.taskDir(uploadId) === uploadId, '任务临时目录名 = upload_id');
  assert(paths.chunkPath(uploadId, 0, 5) === `${uploadId}/0`, '分片路径 = <upload_id>/0');
  assert(paths.chunkPath(uploadId, 4, 5) === `${uploadId}/4`, '末片路径 = <upload_id>/4');
  paths.assertExpectedChunkPath(uploadId, 2, `${uploadId}/2`);
  assert(true, '合法登记路径通过服务端规则校验');
  expectError(
    () => paths.assertExpectedChunkPath(uploadId, 2, `${uploadId}/../evil`),
    1008,
    '篡改的登记路径被拒绝',
  );
  expectError(() => paths.taskDir('../escape'), 1008, '路径穿越 upload_id 被拒绝');
  expectError(() => paths.chunkPath(uploadId, -1, 5), 1008, '负数分片索引被拒绝');
  expectError(() => paths.chunkPath(uploadId, 5, 5), 1008, '越界分片索引被拒绝');

  const validStoredName = '22222222-2222-4222-8222-222222222222.pdf';
  assert(paths.targetPath(validStoredName) === validStoredName, '合法 UUID 存储名通过');
  for (const badName of [
    '../evil.pdf',
    'a/b.pdf',
    'not-uuid.pdf',
    `aa${validStoredName}`,
    '/tmp/evil.pdf',
  ]) {
    expectError(() => paths.targetPath(badName), 1001, `非法最终路径=${badName} 被拒绝`);
  }
  expectError(
    () => paths.targetPath('22222222-2222-4222-8222-222222222222.exe'),
    1002,
    '非白名单扩展名的最终路径被拒绝',
  );

  const pathFields = [
    'tempDir',
    'temp_dir',
    'relativePath',
    'relative_path',
    'relativeTargetPath',
    'relative_target_path',
    'chunkPath',
    'filePath',
    'path',
    'storedName',
    'directory',
    'dir',
  ];
  for (const field of pathFields) {
    expectError(
      () => UploadTempPaths.assertNoClientPathFields({ [field]: '../escape' }),
      1001,
      `客户端路径字段 ${field} 被拒绝`,
    );
  }
  UploadTempPaths.assertNoClientPathFields({ fileKey, name: 'a.pdf', size, chunkSize });
  assert(true, '不含路径字段的合法入参通过');

  await paths.ensureTaskDir(uploadId);
  assert(
    existsSync(join(tempRoot, uploadId)) && !existsSync(join(storageRoot, uploadId)),
    '临时目录仅建在 tempDir 下，与最终存储根分离',
  );
  const payload = Buffer.from('%PDF-1.4\nprobe chunk payload');
  const writable = await paths.openChunkForWrite(uploadId, 2, 5);
  await new Promise((resolvePromise, rejectPromise) => {
    writable.on('finish', resolvePromise);
    writable.on('error', rejectPromise);
    writable.end(payload);
  });
  assert(
    existsSync(join(tempRoot, uploadId, '2')) && !existsSync(join(storageRoot, '2')),
    '分片落在 <tempDir>/<upload_id>/2，最终存储根无分片',
  );
  const info = await paths.statChunk(uploadId, 2, 5);
  assert(info.size === payload.length && info.isFile, '分片 stat 元数据正确');
  let reopened = 0;
  const duplicate = await paths.openChunkForWrite(uploadId, 2, 5);
  await new Promise((resolvePromise) => {
    duplicate.on('error', (err) => {
      if (err?.code === 'EEXIST') reopened = 1;
      resolvePromise();
    });
    duplicate.on('open', () => resolvePromise());
  });
  duplicate.destroy();
  assert(reopened === 1, '同索引重复写入被 wx 标志拒绝（不覆盖）');
  const chunks = [];
  const readable = await paths.openChunkForRead(uploadId, 2, 5);
  for await (const chunk of readable) chunks.push(Buffer.from(chunk));
  assert(Buffer.concat(chunks).equals(payload), '分片读回字节一致');
  assert((await paths.minFreeSpace()) > 0, 'minFreeSpace 返回可用空间');
  await paths.removeTaskDir(uploadId);
  assert(!existsSync(join(tempRoot, uploadId)), '任务临时目录整体清理成功');

  // 2. 端到端真实后端验证
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  for (let attempt = 0; attempt < 40; attempt++) {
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
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Cookie: csrfCookie },
    body: JSON.stringify({ username, password }),
  });
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const cookie = `${csrfCookie}; ${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  const baseBody = {
    fileKey,
    name: 'probe-paths.pdf',
    size,
    mime: 'application/pdf',
    chunkSize,
    totalChunks,
    chunkHashes,
  };
  const postInit = (body) =>
    realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  for (const field of ['tempDir', 'relativeTargetPath', 'relativePath', 'storedName']) {
    const res = await postInit({ ...baseBody, [field]: '../escape' });
    assert(res.body.code === 1001, `初始化请求携带 ${field} 被拒绝（1001）`);
  }
  assert(listEntries(tempRoot).length === 0, '携带路径参数初始化后临时目录无残留');

  const created = await postInit(baseBody);
  const taskId = created.body.data.uploadId;
  assert(created.body.code === 0 && typeof taskId === 'string', '正常初始化成功');
  assert(
    JSON.stringify(listEntries(tempRoot)) === JSON.stringify([taskId]) &&
      listEntries(storageRoot).length === 0,
    '磁盘仅 tempDir/<upload_id> 一个目录，最终存储根为空（合并前无最终文件）',
  );

  const writableTask = await paths.openChunkForWrite(taskId, 2, totalChunks);
  await new Promise((resolvePromise, rejectPromise) => {
    writableTask.on('finish', resolvePromise);
    writableTask.on('error', rejectPromise);
    writableTask.end(payload);
  });
  assert(
    existsSync(join(tempRoot, taskId, '2')) && listEntries(storageRoot).length === 0,
    '任务分片按 <upload_id>/2 落盘且最终存储根仍为空',
  );

  prisma = new (await import('@prisma/client')).PrismaClient();
  await prisma.uploadChunk.create({
    data: {
      id: `__probe_paths_chunk_2_${probeId}`,
      uploadId: taskId,
      chunkIndex: 2,
      size: payload.length,
      hash: chunkHashes[2],
      relativePath: `${taskId}/2`,
    },
  });
  await prisma.uploadChunk.create({
    data: {
      id: `__probe_paths_chunk_bad_${probeId}`,
      uploadId: taskId,
      chunkIndex: 3,
      size: payload.length,
      hash: chunkHashes[3],
      relativePath: `${taskId}/../evil`,
    },
  });
  const progressRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${encodeURIComponent(taskId)}/progress`,
    { headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken } },
  );
  const progress = await progressRes.json();
  assert(
    JSON.stringify(progress.data.uploadedChunkIndexes) === JSON.stringify([2]),
    '进度接口仅返回合法磁盘分片 [2]，忽略并清理篡改路径登记',
  );
  const [[badLeft]] = await conn.query('SELECT COUNT(*) AS n FROM upload_chunks WHERE id = ?', [
    `__probe_paths_chunk_bad_${probeId}`,
  ]);
  assert(badLeft.n === 0, '篡改路径的分片登记已被清理');
} finally {
  if (prisma) await prisma.$disconnect().catch(() => {});
  if (conn) {
    const [[u]] = await conn.query('SELECT id FROM users WHERE username = ?', [username]);
    if (u) {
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
    `\nT-5.4 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.4 临时目录与分片命名规则探针全部通过。');
