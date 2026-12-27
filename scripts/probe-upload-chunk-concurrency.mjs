#!/usr/bin/env node
/**
 * T-5.6 分片登记与并发一致性探针（§5.4 事务与唯一约束）
 *
 * 启动真实后端（3118，UPLOAD_CHUNK_SIZE_BYTES=1MB），覆盖：
 * - 并发 4 片提交 100 片：全部成功，DB 记录数/索引集合与磁盘文件三者完全一致
 * - 并发同索引重复 4 次：幂等成功，不覆盖已提交分片、无 .part 残留
 * - 写盘中断：清理本次 .part，数据库无登记，后续可补传
 * - 登记事务失败（临时重命名 upload_chunks 表）：回滚并删除已提交分片，无脏登记；恢复后可成功
 *
 * 用法：`node scripts/probe-upload-chunk-concurrency.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
const port = 3118;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_conc_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-conc-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-conc-temp-${probeId}`);
const MB = 1024 * 1024;
const chunkSize = MB;
const totalChunks = 100;
const size = chunkSize * totalChunks;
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
function chunkData(index) {
  return Buffer.alloc(chunkSize, index & 0xff);
}
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function listFiles(dir) {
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
    UPLOAD_CHUNK_SIZE_BYTES: String(chunkSize),
    RATE_LIMIT_CHUNK_MAX: '500',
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
let auth;
try {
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
  auth = {
    csrfToken,
    cookie: `${csrfCookie}; ${sessionName}=${encodeURIComponent(
      cookieValue(loginRes.headers.get('set-cookie'), sessionName),
    )}`,
  };

  const initTask = async (fileKey, chunks, bytes) => {
    const res = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: auth.cookie,
        'X-CSRF-Token': auth.csrfToken,
      },
      body: JSON.stringify({
        fileKey,
        name: 'probe-conc.pdf',
        size: bytes,
        mime: 'application/pdf',
        chunkSize,
        totalChunks: chunks,
        chunkHashes: Array.from({ length: chunks }, (_, i) =>
          createHash('sha256').update(`expected-${i}`).digest('hex'),
        ),
      }),
    });
    const body = await res.json();
    if (body.code !== 0) throw new Error(`init failed: ${JSON.stringify(body)}`);
    return body.data.uploadId;
  };

  const sendChunk = (uploadId, index, body = chunkData(index), signal) =>
    realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=${index}&hash=${sha256Hex(
        body,
      )}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: auth.cookie,
          'X-CSRF-Token': auth.csrfToken,
        },
        body,
        signal,
      },
    ).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

  const fileKey = createHash('sha256').update('probe-conc-main').digest('hex');
  const uploadId = await initTask(fileKey, totalChunks, size);
  const taskDir = join(tempRoot, uploadId);

  // 1. 并发 4 片压测 100 片
  let cursor = 0;
  const responses = [];
  async function worker() {
    while (cursor < totalChunks) {
      const index = cursor++;
      responses.push(await sendChunk(uploadId, index));
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  assert(
    responses.length === totalChunks &&
      responses.every(
        (r) => r.status === 200 && r.body?.code === 0 && r.body?.data?.accepted === true,
      ),
    '并发 4 片提交 100 片全部成功',
  );

  const [rows] = await conn.query(
    'SELECT chunk_index, size, hash, relative_path FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  const dbIndexes = rows.map((r) => r.chunk_index);
  const diskFiles = listFiles(taskDir);
  const diskIndexes = diskFiles.map((f) => Number(f)).sort((a, b) => a - b);
  assert(rows.length === totalChunks, `DB 记录数 = ${totalChunks}`);
  assert(
    JSON.stringify(dbIndexes) === JSON.stringify(Array.from({ length: totalChunks }, (_, i) => i)),
    'DB 索引集合 = 0..99 无重复无漏登记',
  );
  assert(
    JSON.stringify(diskIndexes) === JSON.stringify(dbIndexes),
    '磁盘文件名集合与 DB 索引集合完全一致',
  );
  assert(
    rows.every(
      (r) =>
        r.size === chunkSize &&
        r.hash === sha256Hex(chunkData(r.chunk_index)) &&
        r.relative_path === `${uploadId}/${r.chunk_index}`,
    ),
    '每条登记的大小/hash/相对路径与服务端生成规则一致',
  );
  assert(
    diskFiles.every((f) => readFileSync(join(taskDir, f)).equals(chunkData(Number(f)))),
    '100 个磁盘分片字节逐一校验一致',
  );
  assert(
    diskFiles.every((f) => /^\d+$/.test(f)) && !diskFiles.some((f) => f.includes('.part')),
    '磁盘无 .part 残留文件',
  );

  // 2. 并发同索引幂等
  const duplicateData = chunkData(50);
  const duplicates = await Promise.all(
    Array.from({ length: 4 }, () => sendChunk(uploadId, 50, duplicateData)),
  );
  assert(
    duplicates.every((r) => r.status === 200 && r.body?.code === 0),
    '并发同索引重复 4 次全部幂等成功',
  );
  const [[countAfterDup]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  assert(countAfterDup.n === totalChunks, '并发重复后 DB 仍仅 100 条');
  assert(readFileSync(join(taskDir, '50')).equals(duplicateData), '索引 50 分片字节未被破坏');
  assert(listFiles(taskDir).length === totalChunks, '并发重复后无额外 .part 文件');

  // 进度接口与磁盘一致（主任务 100 片校验完成后立即核对）
  const progressRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/progress`,
    { headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrfToken } },
  );
  const progress = await progressRes.json();
  assert(
    progress.data.uploadedChunkIndexes.length === totalChunks,
    '进度接口返回 100 个已上传索引',
  );

  // 3. 第二个任务：写盘中断 + 登记事务失败回滚
  const fileKey2 = createHash('sha256').update('probe-conc-rollback').digest('hex');
  // 总大小须超过 20MB 分片阈值，故声明 21 片，仅测试其中 0/1 片的失败回滚
  const uploadId2 = await initTask(fileKey2, 21, 21 * chunkSize);
  const taskDir2 = join(tempRoot, uploadId2);

  // 仅写 1KB 即断开连接（声明 Content-Length 为 1MB），模拟写盘中断
  const truncated = chunkData(0);
  await new Promise((resolvePromise) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/${apiPrefix}/uploads/${encodeURIComponent(uploadId2)}/chunks?index=0&hash=${sha256Hex(
          truncated,
        )}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: auth.cookie,
          'X-CSRF-Token': auth.csrfToken,
          'Content-Length': String(truncated.length),
        },
      },
      (res) => {
        res.resume();
        res.on('end', resolvePromise);
      },
    );
    req.on('error', () => resolvePromise());
    req.write(truncated.subarray(0, 1024));
    setTimeout(() => req.destroy(), 40);
  });
  await new Promise((r) => setTimeout(r, 250));
  assert(listFiles(taskDir2).length === 0, '写盘中断后无分片或 .part 残留');
  const [[afterAbort]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId2],
  );
  assert(afterAbort.n === 0, '写盘中断后数据库无登记');

  // 主任务已完成全部断言，清空其探针登记以便临时收紧 hash 列长度制造精确插入失败
  await conn.execute('DELETE FROM upload_chunks WHERE upload_id = ?', [uploadId]);
  await conn.query('ALTER TABLE `upload_chunks` MODIFY COLUMN `hash` VARCHAR(8) NOT NULL');
  let failed;
  try {
    failed = await sendChunk(uploadId2, 0);
    assert(failed.status === 500 && failed.body?.code === 500, '登记事务失败返回 500');
  } finally {
    await conn.query('ALTER TABLE `upload_chunks` MODIFY COLUMN `hash` VARCHAR(128) NOT NULL');
  }
  assert(listFiles(taskDir2).length === 0, '登记事务失败后已提交分片被删除，无 .part 残留');
  const [[afterTxFail]] = await conn.query(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId2],
  );
  assert(afterTxFail.n === 0, '登记事务失败后无脏登记');
  const recovered = await sendChunk(uploadId2, 0);
  assert(recovered.status === 200 && recovered.body?.code === 0, '故障恢复后重新上传该分片成功');
  assert(listFiles(taskDir2).join(',') === '0', '恢复后磁盘仅保留成功分片 0');
} finally {
  if (conn) {
    await conn
      .query('ALTER TABLE `upload_chunks` MODIFY COLUMN `hash` VARCHAR(128) NOT NULL')
      .catch(() => {});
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
    `\nT-5.6 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.6 分片登记与并发一致性探针全部通过。');
