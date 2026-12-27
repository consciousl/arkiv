#!/usr/bin/env node
/**
 * T-5.3 查询进度接口端到端探针（§5.5 / FR-82 / §3 权限实现要求）
 *
 * 启动真实后端（3115）与独立临时目录，覆盖：
 * - 未登录 401；本人查询返回 INIT/UPLOADING、expiresAt、totalChunks 与已上传索引
 * - 返回索引与磁盘实际分片一致，并清理磁盘缺失的失效登记
 * - 他人 upload_id、不存在 upload_id、非法路径参数统一 403，不泄露任务是否存在
 * - 过期任务返回 TASK_EXPIRED
 *
 * 用法：`node scripts/probe-upload-progress.mjs`（先 `npm run build -w @arkiv/server`）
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
const port = 3115;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_prog_a_${probeId}`;
const userB = `__probe_prog_b_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-progress-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-progress-temp-${probeId}`);
const chunkSize = 5 * 1024 * 1024;
const size = 21 * 1024 * 1024;
const totalChunks = 5;
const fileKey = createHash('sha256').update('probe-progress-file').digest('hex');
const chunkHashes = Array.from({ length: totalChunks }, (_, i) =>
  createHash('sha256').update(`probe-progress-chunk-${i}`).digest('hex'),
);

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
try {
  conn = await mysql.createConnection(db);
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

  const getProgress = (uploadId, auth) =>
    realFetch(`${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/progress`, {
      headers: { Cookie: auth?.cookie ?? '', 'X-CSRF-Token': auth?.csrfToken ?? '' },
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: authA.cookie,
      'X-CSRF-Token': authA.csrfToken,
    },
    body: JSON.stringify({
      fileKey,
      name: 'probe-progress.pdf',
      size,
      mime: 'application/pdf',
      chunkSize,
      totalChunks,
      chunkHashes,
    }),
  });
  const uploadId = (await initRes.json()).data.uploadId;
  assert(typeof uploadId === 'string' && uploadId.length >= 8, '初始化任务成功');

  // 1. 未登录 401
  const anon = await getProgress(uploadId, {
    cookie: authA.cookie.split(';')[0],
    csrfToken: authA.csrfToken,
  });
  assert(anon.status === 401, '未登录查询进度返回 401');

  // 2. 本人查询初始进度
  const initial = await getProgress(uploadId, authA);
  assert(initial.status === 200 && initial.body.code === 0, '本人查询进度返回 200');
  assert(
    initial.body.data.status === 'INIT' &&
      initial.body.data.totalChunks === totalChunks &&
      JSON.stringify(initial.body.data.uploadedChunkIndexes) === '[]',
    '返回 INIT、总分片数与空索引列表',
  );
  assert(new Date(initial.body.data.expiresAt).getTime() > Date.now(), '返回未过期的 expiresAt');

  // 3. 索引与磁盘一致 + 清理失效登记
  const taskDir = join(tempRoot, uploadId);
  writeFileSync(join(taskDir, '0'), Buffer.alloc(1024, 0x41));
  writeFileSync(join(taskDir, '2'), Buffer.alloc(1024, 0x42));
  for (const idx of [0, 2, 4]) {
    await conn.execute(
      `INSERT INTO upload_chunks (id, upload_id, chunk_index, size, hash, relative_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW(3))`,
      [
        `__probe_prog_chunk_${idx}_${probeId}`,
        uploadId,
        idx,
        1024,
        chunkHashes[idx],
        `${uploadId}/${idx}`,
      ],
    );
  }
  const synced = await getProgress(uploadId, authA);
  assert(
    JSON.stringify(synced.body.data.uploadedChunkIndexes) === JSON.stringify([0, 2]),
    '进度索引与磁盘实际分片一致 [0,2]',
  );
  const [[chunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  assert(chunkCount.n === 2, '磁盘缺失的分片登记已被清理');

  // 4. 状态变更即时反映
  const { PrismaClient } = await import('@prisma/client');
  prisma = new PrismaClient();
  await prisma.uploadTask.update({ where: { id: uploadId }, data: { status: 'UPLOADING' } });
  const uploading = await getProgress(uploadId, authA);
  assert(uploading.body.data.status === 'UPLOADING', '状态更新后进度接口返回 UPLOADING');

  // 5. 越权与不存在统一 403（不泄露任务是否存在）
  const other = await getProgress(uploadId, authB);
  const missingForB = await getProgress('cm000000000000000000000000', authB);
  const missingForA = await getProgress('cm000000000000000000000000', authA);
  const traversal = await getProgress('../etc/passwd', authA);
  assert(other.status === 403 && other.body.code === 403, '他人 upload_id 返回 403 越权');
  assert(
    JSON.stringify(other.body) === JSON.stringify(missingForB.body) &&
      JSON.stringify(other.body) === JSON.stringify(missingForA.body) &&
      JSON.stringify(other.body) === JSON.stringify(traversal.body),
    '他人/不存在/路径穿越响应体完全一致，不泄露任务是否存在',
  );

  // 6. 过期任务返回 TASK_EXPIRED
  await prisma.uploadTask.update({
    where: { id: uploadId },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  const expired = await getProgress(uploadId, authA);
  assert(
    expired.status === 410 && expired.body.code === 1009,
    '本人过期任务返回 TASK_EXPIRED（1009）',
  );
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
    `\nT-5.3 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.3 查询进度接口探针全部通过。');
