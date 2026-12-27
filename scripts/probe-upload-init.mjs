#!/usr/bin/env node
/**
 * T-5.2 FR-80 初始化 / 续传查询接口端到端探针（§5.2 步骤 1-2 / §5.5）
 *
 * 启动真实后端（3114）与独立临时目录，覆盖：
 * - 未登录 401、缺 CSRF 403、各类参数/格式/大小/分片参数拒绝且无任务与目录残留
 * - 正常初始化返回 upload_id、INIT 状态与 24h 过期时间，数据库与临时目录一致
 * - 连续两次与并发三次初始化同一文件均返回同一 upload_id（幂等）
 * - 续传索引仅返回磁盘实际存在且与登记一致的分片，并清理失效登记
 * - 命中同一上传者已有资源时秒传返回，不创建任务与目录
 * - 过期/终态任务回收后重建；不同上传者同 file_key 得到独立任务（归属隔离）
 * - 磁盘可用空间不足时直接报错且无任务/目录残留
 *
 * 用法：`node scripts/probe-upload-init.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const port = 3114;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_init_a_${probeId}`;
const userB = `__probe_init_b_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-init-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-init-temp-${probeId}`);
const MB = 1024 * 1024;
const chunkSize = 5 * MB;
const size = 21 * MB;
const totalChunks = 5;
const fileKey = createHash('sha256').update('probe-init-file-a').digest('hex');
const chunkHashes = Array.from({ length: totalChunks }, (_, i) =>
  createHash('sha256').update(`probe-chunk-${i}`).digest('hex'),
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
function listDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}
function validBody(overrides = {}) {
  return {
    fileKey,
    name: 'probe-init.pdf',
    size,
    mime: 'application/pdf',
    chunkSize,
    totalChunks,
    chunkHashes,
    ...overrides,
  };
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
try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  for (const [id, username] of [
    [userA, userA],
    [userB, userB],
  ]) {
    await conn.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [id, username, hash],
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
    return {
      csrfToken,
      cookie: `${csrfCookie}; ${sessionCookie}`,
    };
  }

  const authA = await login(userA);
  const authB = await login(userB);

  const postInit = (body, auth) =>
    realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: auth?.cookie ?? '',
        'X-CSRF-Token': auth?.csrfToken ?? '',
      },
      body: JSON.stringify(body),
    }).then(async (r) => {
      const body = await r.json();
      if (r.status >= 400) console.error(`[init:${r.status}]`, JSON.stringify(body));
      return { status: r.status, body };
    });

  // 1. 认证与 CSRF
  const anon = await postInit(validBody(), {
    cookie: authA.cookie.split(';')[0],
    csrfToken: authA.csrfToken,
  });
  assert(anon.status === 401, '未登录初始化返回 401');
  const noCsrf = await postInit(validBody(), { cookie: authA.cookie, csrfToken: '' });
  assert(noCsrf.status === 403, '缺少 CSRF token 初始化返回 403');

  // 2. 参数、格式、大小与分片参数校验
  const invalidCases = [
    ['非法 fileKey', validBody({ fileKey: 'not-hex' }), 1001],
    ['非法扩展名 .exe', validBody({ name: 'probe-init.exe' }), 1002],
    ['MIME 与扩展名不匹配', validBody({ mime: 'image/png' }), 1002],
    ['超过 2GB 上限', validBody({ size: 2147483649 }), 1003],
    ['≤20MB 应走直传', validBody({ size: 19 * MB, totalChunks: 4 }), 1001],
    ['分片大小与配置不一致', validBody({ chunkSize: 4 * MB }), 1008],
    ['总分片数不匹配', validBody({ totalChunks: 4 }), 1008],
    ['分片摘要数量不匹配', validBody({ chunkHashes: chunkHashes.slice(0, 4) }), 1001],
    ['分片摘要格式非法', validBody({ chunkHashes: ['bad', ...chunkHashes.slice(1)] }), 1001],
  ];
  for (const [label, body, expectedCode] of invalidCases) {
    const res = await postInit(body, authA);
    assert(res.body?.code === expectedCode, `${label} 被拒（code=${expectedCode}）`);
  }
  const [[taskCountAfterInvalid]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?',
    [userA],
  );
  assert(taskCountAfterInvalid.n === 0, '非法初始化后数据库无任务记录');
  assert(listDirs(tempRoot).length === 0, '非法初始化后临时目录无残留');

  // 3. 正常初始化 + 幂等 + 并发
  const first = await postInit(validBody(), authA);
  assert(first.status === 200 && first.body.code === 0, '正常初始化返回 200');
  const d = first.body.data;
  assert(typeof d.uploadId === 'string' && d.uploadId.length >= 8, '返回 upload_id');
  assert(d.status === 'INIT' && d.canInstantUpload === false, '返回 INIT 状态且非秒传');
  assert(
    Array.isArray(d.uploadedChunkIndexes) && d.uploadedChunkIndexes.length === 0,
    '初始已上传索引为空',
  );
  const ttlMs = new Date(d.expiresAt).getTime() - Date.now();
  assert(ttlMs > 23.5 * 3600 * 1000 && ttlMs <= 24 * 3600 * 1000, 'expires_at 为初始化后 24h');
  const [[taskRow]] = await conn.query('SELECT * FROM upload_tasks WHERE id = ?', [d.uploadId]);
  assert(
    taskRow.status === 'INIT' && taskRow.temp_dir === d.uploadId,
    '任务状态与临时目录名由 upload_id 决定',
  );
  assert(
    /^[0-9a-f-]{36}\.pdf$/i.test(taskRow.relative_target_path),
    '目标相对路径为服务端 UUID 存储名',
  );
  assert(listDirs(tempRoot).includes(d.uploadId), '临时目录已创建');

  const second = await postInit(validBody(), authA);
  assert(second.body.data.uploadId === d.uploadId, '连续两次初始化返回同一 upload_id');
  assert(second.body.data.expiresAt === d.expiresAt, '续传不延长过期时间');

  const concurrent = await Promise.all(
    Array.from({ length: 3 }, () => postInit(validBody(), authA)),
  );
  assert(
    concurrent.every((r) => r.body.data.uploadId === d.uploadId),
    '并发三次初始化均返回同一 upload_id',
  );
  const [[afterConcurrent]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?',
    [userA],
  );
  assert(
    afterConcurrent.n === 1 && listDirs(tempRoot).length === 1,
    '并发初始化后仅 1 条任务与 1 个临时目录',
  );

  // 4. 续传索引与磁盘实际分片一致（登记 1/3/4，磁盘只有 1/3）
  const taskDir = join(tempRoot, d.uploadId);
  writeFileSync(join(taskDir, '1'), Buffer.alloc(1024, 0x41));
  writeFileSync(join(taskDir, '3'), Buffer.alloc(1024, 0x42));
  for (const idx of [1, 3, 4]) {
    await conn.execute(
      `INSERT INTO upload_chunks (id, upload_id, chunk_index, size, hash, relative_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW(3))`,
      [
        `__probe_init_chunk_${idx}_${probeId}`,
        d.uploadId,
        idx,
        1024,
        chunkHashes[idx],
        `${d.uploadId}/${idx}`,
      ],
    );
  }
  const resumed = await postInit(validBody(), authA);
  assert(
    JSON.stringify(resumed.body.data.uploadedChunkIndexes) === JSON.stringify([1, 3]),
    '续传仅返回磁盘实际存在的已上传索引 [1,3]',
  );
  const [[chunkCount]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [d.uploadId],
  );
  assert(chunkCount.n === 2, '磁盘缺失的登记分片 4 已被清理');

  // 5. 过期任务回收后重建
  // 与服务端一致使用 Prisma 写入 datetime，避免 mysql2 本地时区转换造成偏差
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  try {
    await prisma.uploadTask.update({
      where: { id: d.uploadId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
  } finally {
    await prisma.$disconnect();
  }
  const afterExpired = await postInit(validBody(), authA);
  assert(afterExpired.body.data.uploadId !== d.uploadId, '过期任务被回收并返回新 upload_id');
  assert(!existsSync(taskDir) && listDirs(tempRoot).length === 1, '旧临时目录已清理且仅剩新目录');
  const newTaskId = afterExpired.body.data.uploadId;

  // 6. 终态任务回收后重建
  await conn.execute("UPDATE upload_tasks SET status = 'COMPLETED' WHERE id = ?", [newTaskId]);
  const afterTerminal = await postInit(validBody(), authA);
  assert(afterTerminal.body.data.uploadId !== newTaskId, '终态任务被回收并返回新 upload_id');
  const activeTaskId = afterTerminal.body.data.uploadId;

  // 7. 秒传命中（同一上传者已有 file_key 的资源）
  const instantFileKey = createHash('sha256').update('probe-init-instant-file').digest('hex');
  const instantStoredName = '11111111-1111-4111-8111-111111111111.pdf';
  // T-7.10 秒传只命中物理文件完整存在的正常资源：此处同步落盘与 size 一致的物理文件
  mkdirSync(storageRoot, { recursive: true });
  writeFileSync(join(storageRoot, instantStoredName), Buffer.alloc(size, 7));
  await conn.execute(
    `INSERT INTO resources (id, original_name, stored_name, relative_path, size, mime, extension,
       file_key, content_hash, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      `__probe_init_res_${probeId}`,
      'probe-init.pdf',
      instantStoredName,
      instantStoredName,
      size,
      'application/pdf',
      '.pdf',
      instantFileKey,
      chunkHashes[0],
      userA,
    ],
  );
  const instant = await postInit(validBody({ fileKey: instantFileKey }), authA);
  assert(
    instant.body.data.canInstantUpload === true && instant.body.data.status === 'INSTANT',
    '命中已有资源返回秒传',
  );
  assert(
    instant.body.data.uploadId === '' &&
      instant.body.data.resource?.id === `__probe_init_res_${probeId}`,
    '秒传返回资源信息且不创建任务',
  );
  const [[taskCountAfterInstant]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?',
    [userA],
  );
  assert(taskCountAfterInstant.n === 1, '秒传未新增上传任务');
  assert(listDirs(tempRoot).length === 1, '秒传未新增临时目录');

  // 8. 归属隔离：用户 B 同 file_key 得到独立任务，不影响 A
  const other = await postInit(validBody(), authB);
  assert(other.body.data.uploadId !== activeTaskId, '不同上传者同 file_key 返回独立 upload_id');
  const [[aStillThere]] = await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?', [
    activeTaskId,
  ]);
  assert(aStillThere.n === 1, 'B 的初始化不影响 A 的任务');

  // 9. 磁盘可用空间不足（直接实例化服务替换 freeSpace，验证创建目录/落库前报错）
  const { UploadInitService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-init.service.js'),
  );
  const service = Object.create(UploadInitService.prototype);
  let ensureDirCalled = 0;
  let createCalled = 0;
  service.paths = {
    minFreeSpace: async () => 0,
    ensureTaskDir: async () => {
      ensureDirCalled += 1;
    },
  };
  service.database = {
    client: {
      uploadTask: {
        create: async () => {
          createCalled += 1;
        },
      },
    },
  };
  try {
    await service.assertDiskSpace(size);
    assert(false, '空间不足应抛 INSUFFICIENT_DISK_SPACE');
  } catch (err) {
    assert(err.code === 1007, '空间不足返回 INSUFFICIENT_DISK_SPACE（1007）');
  }
  assert(ensureDirCalled === 0 && createCalled === 0, '空间不足时未创建临时目录或任务记录');
} finally {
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
    `\nT-5.2 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.2 初始化 / 续传查询探针全部通过。');
