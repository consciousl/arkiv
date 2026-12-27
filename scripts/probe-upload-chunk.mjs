#!/usr/bin/env node
/**
 * T-5.5 FR-81 分片上传接口端到端探针（§5.2 步骤 4 / §5.4 流式解析）
 *
 * 启动真实后端（3117）与独立临时目录，覆盖：
 * - 未登录 401、缺 CSRF 403、非法 Content-Type 拒绝
 * - 5MB 分片流式写入成功、字节一致、DB 登记、INIT -> UPLOADING
 * - 重复上传同一索引幂等成功（不覆盖、不改 mtime）
 * - 末片允许小于 chunk_size；越界索引、过大/过小分片、错误摘要均拒绝且无残留
 * - 他人任务 403、过期任务 410、MERGING 状态冲突 1010
 * - 单片 5MB 上传期间服务端 RSS 峰值增长 < 60MB
 *
 * 用法：`node scripts/probe-upload-chunk.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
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
const port = 3117;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_chunk_a_${probeId}`;
const userB = `__probe_chunk_b_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-chunk-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-chunk-temp-${probeId}`);
const MB = 1024 * 1024;
const chunkSize = 5 * MB;
const size = 21 * MB;
const totalChunks = 5;
const fileKey = createHash('sha256').update('probe-chunk-file').digest('hex');
const chunkHashes = Array.from({ length: totalChunks }, (_, i) =>
  createHash('sha256').update(`probe-chunk-expected-${i}`).digest('hex'),
);
function chunkData(index) {
  return Buffer.alloc(
    index === totalChunks - 1 ? size - (totalChunks - 1) * chunkSize : chunkSize,
    0x41 + index,
  );
}
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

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

  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: authA.cookie,
      'X-CSRF-Token': authA.csrfToken,
    },
    body: JSON.stringify({
      fileKey,
      name: 'probe-chunk.pdf',
      size,
      mime: 'application/pdf',
      chunkSize,
      totalChunks,
      chunkHashes,
    }),
  });
  const uploadId = (await initRes.json()).data.uploadId;
  assert(typeof uploadId === 'string' && uploadId.length >= 8, '初始化任务成功');
  const taskDir = join(tempRoot, uploadId);

  const sendChunk = (body, index, hash, auth = authA, contentType = 'application/octet-stream') =>
    realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=${encodeURIComponent(
        String(index),
      )}&hash=${encodeURIComponent(String(hash))}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          Cookie: auth?.cookie ?? '',
          'X-CSRF-Token': auth?.csrfToken ?? '',
        },
        body,
      },
    ).then(async (r) => ({ status: r.status, body: await r.json() }));

  // 1. 认证与 CSRF
  const anon = await sendChunk(chunkData(0), 0, sha256Hex(chunkData(0)), {
    cookie: authA.cookie.split(';')[0],
    csrfToken: authA.csrfToken,
  });
  assert(anon.status === 401, '未登录上传分片返回 401');
  const noCsrf = await sendChunk(chunkData(0), 0, sha256Hex(chunkData(0)), {
    cookie: authA.cookie,
    csrfToken: '',
  });
  assert(noCsrf.status === 403, '缺少 CSRF token 上传分片返回 403');

  // 2. 5MB 分片流式上传 + 内存采样
  const firstData = chunkData(0);
  const firstHash = sha256Hex(firstData);
  const beforeRss = await rssOf(child.pid);
  let peakRss = beforeRss;
  const sampler = setInterval(async () => {
    try {
      peakRss = Math.max(peakRss, await rssOf(child.pid));
    } catch {
      // 采样失败忽略
    }
  }, 40);
  const first = await sendChunk(firstData, 0, firstHash);
  await new Promise((r) => setTimeout(r, 120));
  clearInterval(sampler);
  peakRss = Math.max(peakRss, await rssOf(child.pid));
  assert(
    first.status === 200 && first.body.code === 0 && first.body.data.accepted === true,
    '5MB 分片上传成功',
  );
  assert(readFileSync(join(taskDir, '0')).equals(firstData), '磁盘分片字节与源分片完全一致');
  const [[taskAfterFirst]] = await conn.query('SELECT status FROM upload_tasks WHERE id = ?', [
    uploadId,
  ]);
  assert(taskAfterFirst.status === 'UPLOADING', '首次写片后任务状态由 INIT 推进到 UPLOADING');
  const [[chunkRow]] = await conn.query(
    'SELECT * FROM upload_chunks WHERE upload_id = ? AND chunk_index = 0',
    [uploadId],
  );
  assert(
    chunkRow?.hash === firstHash && chunkRow.size === firstData.length,
    '分片登记 hash 与大小正确',
  );
  const rssGrowthMb = (peakRss - beforeRss) / MB;
  assert(
    rssGrowthMb < 60,
    `单片 5MB 上传期间 RSS 峰值增长 ${rssGrowthMb.toFixed(1)} MB（< 60 MB）`,
  );

  // 3. 重复上传同一索引幂等成功
  const mtimeBefore = (await import('node:fs')).statSync(join(taskDir, '0')).mtimeMs;
  const repeated = await sendChunk(firstData, 0, firstHash);
  const mtimeAfter = (await import('node:fs')).statSync(join(taskDir, '0')).mtimeMs;
  assert(
    repeated.body.code === 0 && repeated.body.data.accepted === true,
    '重复上传同一索引幂等成功',
  );
  assert(mtimeBefore === mtimeAfter, '幂等重传未覆盖磁盘分片');

  // 4. 末片小于 chunk_size 允许成功
  const lastData = chunkData(totalChunks - 1);
  const last = await sendChunk(lastData, totalChunks - 1, sha256Hex(lastData));
  assert(
    last.body.code === 0 && last.body.data.accepted === true,
    '末片 1MB 小于 5MB 允许上传成功',
  );
  assert(readFileSync(join(taskDir, '4')).equals(lastData), '末片字节一致');

  // 5. 越界索引、非法索引、非法摘要、过大/过小分片全部拒绝且无残留
  const badCases = [
    ['越界索引 5', chunkData(0), 5, sha256Hex(chunkData(0)), 1008],
    ['负数索引 -1', chunkData(0), -1, sha256Hex(chunkData(0)), 1008],
    ['非数字索引', chunkData(0), 'abc', sha256Hex(chunkData(0)), 1008],
    ['错误摘要', chunkData(1), 1, '0'.repeat(64), 1006],
    ['非 hex 摘要', chunkData(1), 1, 'bad-hash', 1001],
    ['非末片过小', Buffer.alloc(1024, 0x42), 1, sha256Hex(Buffer.alloc(1024, 0x42)), 1008],
    [
      '分片过大',
      Buffer.alloc(chunkSize + 1, 0x42),
      1,
      sha256Hex(Buffer.alloc(chunkSize + 1, 0x42)),
      1008,
    ],
  ];
  for (const [label, body, idx, h, code] of badCases) {
    const res = await sendChunk(body, idx, h);
    assert(res.body.code === code, `${label} 被拒（code=${code}）`);
  }
  assert(!existsSync(join(taskDir, '1')), '非法分片请求后磁盘无索引 1 残留');
  const [[chunkCountAfterBad]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  assert(chunkCountAfterBad.n === 2, '非法分片请求后数据库仍仅 2 条登记（0 与 4）');

  // 6. 非法 Content-Type（JSON 会被整包解析，禁止）
  const jsonBody = JSON.stringify({ index: 1 });
  const jsonRes = await sendChunk(jsonBody, 1, 'a'.repeat(64), authA, 'application/json');
  assert(jsonRes.body.code === 1001, 'application/json 分片请求被拒绝');

  // 7. 他人任务 403
  const otherData = chunkData(1);
  const other = await sendChunk(otherData, 1, sha256Hex(otherData), authB);
  assert(other.status === 403 && other.body.code === 403, '他人 upload_id 上传分片返回 403');
  assert(!existsSync(join(taskDir, '1')), '越权上传未在磁盘产生分片');

  // 8. MERGING 状态与过期任务拒绝
  prisma = new (await import('@prisma/client')).PrismaClient();
  await prisma.uploadTask.update({ where: { id: uploadId }, data: { status: 'MERGING' } });
  const merging = await sendChunk(otherData, 1, sha256Hex(otherData));
  assert(merging.body.code === 1010, 'MERGING 状态拒绝继续写分片（1010）');
  await prisma.uploadTask.update({ where: { id: uploadId }, data: { status: 'UPLOADING' } });
  const progressRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/progress`,
    { headers: { Cookie: authA.cookie, 'X-CSRF-Token': authA.csrfToken } },
  );
  const progress = await progressRes.json();
  assert(
    JSON.stringify(progress.data.uploadedChunkIndexes) === JSON.stringify([0, 4]),
    '进度接口返回已上传分片 [0,4]',
  );
  await prisma.uploadTask.update({
    where: { id: uploadId },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  const expired = await sendChunk(otherData, 1, sha256Hex(otherData));
  assert(expired.status === 410 && expired.body.code === 1009, '过期任务拒绝写分片（1009）');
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
    `\nT-5.5 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.5 分片上传接口探针全部通过。');
