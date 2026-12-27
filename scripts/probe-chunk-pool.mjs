#!/usr/bin/env node
/**
 * T-6.4 并发分片池探针（§5.1 并发分片数 / §5.4 背压）
 *
 * 覆盖：
 * - runChunkPool 纯逻辑：并发上限、并发 1 串行、失败回队不阻塞其他片、取消中止取新片
 * - 真实后端：`uploadChunk` + `runChunkPool` 上传 21MB 文件，实测在途请求数 ≤ 配置并发数
 *   （并发 4 与并发 1 分别验证）；逐片成功回调按字节推进且全部 5 片落库
 *
 * 用法：`node scripts/probe-chunk-pool.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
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
const port = 3125;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_pool_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-pool-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-pool-temp-${probeId}`);
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const LAST_MODIFIED = 1760000000000;
const TOTAL_CHUNKS = 5;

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
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}

const vite = await (
  await import('vite')
).createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let conn;
let child;
try {
  const { runChunkPool, normalizeConcurrency } = await vite.ssrLoadModule(
    '/src/utils/chunk-pool.ts',
  );
  const { initChunkUpload, pendingChunkIndexes, uploadChunk } = await vite.ssrLoadModule(
    '/src/api/chunk-upload.ts',
  );
  const { buildChunkPlan, chunkRangeOf } = await vite.ssrLoadModule('/src/utils/chunk-plan.ts');

  assert(
    normalizeConcurrency(4) === 4 &&
      normalizeConcurrency(0) === 1 &&
      normalizeConcurrency(99) === 32,
    'normalizeConcurrency 边界处理正确',
  );

  // ---- 1. 纯逻辑：并发上限、串行、失败回队、取消 ----
  for (const [concurrency, expectedMax] of [
    [4, 4],
    [1, 1],
    [3, 3],
  ]) {
    let active = 0;
    let maxActive = 0;
    const result = await runChunkPool(
      Array.from({ length: 10 }, (_, i) => i),
      concurrency,
      async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
      },
    );
    assert(
      maxActive === expectedMax && result.succeeded.length === 10 && result.failed.length === 0,
      `并发=${concurrency}：在途峰值 ${maxActive} ≤ ${expectedMax}，10 片全部成功`,
    );
  }

  const attempts = new Map();
  const requeued = await runChunkPool(
    [0, 1, 2, 3],
    2,
    async (index) => {
      const count = (attempts.get(index) ?? 0) + 1;
      attempts.set(index, count);
      if (index === 2 && count === 1) throw new Error('transient');
    },
    { onFailure: (index) => index === 2 && (attempts.get(index) ?? 0) === 1 },
  );
  assert(
    requeued.succeeded.length === 4 &&
      requeued.failed.length === 0 &&
      attempts.get(2) === 2 &&
      attempts.get(0) === 1,
    '失败分片回队重试成功，其他分片不受影响',
  );

  const abort = new AbortController();
  let done = 0;
  const cancelled = await runChunkPool(
    Array.from({ length: 20 }, (_, i) => i),
    2,
    async () => {
      await new Promise((r) => setTimeout(r, 2));
    },
    {
      signal: abort.signal,
      onSuccess: () => {
        done += 1;
        if (done >= 2) abort.abort();
      },
    },
  );
  assert(cancelled.cancelled && cancelled.succeeded.length < 20, '取消后停止取新片');

  // ---- 2. 真实后端：上传桶并发上限 ----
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
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.startsWith('/api/')) return realFetch(input, init);
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookie);
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    return realFetch(`${base}${url}`, { ...init, headers });
  };

  let activeChunks = 0;
  let maxInFlightChunks = 0;
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input);
    if (!url.includes('/chunks?')) return nativeFetch(input, init);
    activeChunks += 1;
    maxInFlightChunks = Math.max(maxInFlightChunks, activeChunks);
    try {
      return await nativeFetch(input, init);
    } finally {
      activeChunks -= 1;
    }
  };

  for (const [tag, concurrency] of [
    ['pool-c4-', 4],
    ['pool-c1-', 1],
  ]) {
    const content = makeContent(tag);
    const contentHash = sha256Hex(content);
    const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, i) =>
      sha256Hex(content.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, FILE_SIZE))),
    );
    const name = `${tag}upload.pdf`;
    const fileKey = sha256Hex(`${name.toLowerCase()}|${FILE_SIZE}|${LAST_MODIFIED}|${contentHash}`);
    const init = await initChunkUpload({
      fileKey,
      name,
      size: FILE_SIZE,
      mime: 'application/pdf',
      lastModified: LAST_MODIFIED,
      chunkSize: CHUNK_SIZE,
      totalChunks: TOTAL_CHUNKS,
      chunkHashes,
    });
    const pending = pendingChunkIndexes(TOTAL_CHUNKS, init.uploadedChunkIndexes);
    const plan = buildChunkPlan(FILE_SIZE, CHUNK_SIZE);
    let uploadedBytes = 0;
    const progresses = [];
    activeChunks = 0;
    maxInFlightChunks = 0;
    const result = await runChunkPool(pending, concurrency, async (index) => {
      const range = chunkRangeOf(plan, index);
      const res = await uploadChunk({
        uploadId: init.uploadId,
        index,
        hash: chunkHashes[index],
        blob: new Blob([content.subarray(range.start, range.end)]),
      });
      assert(
        res.accepted === true && res.index === index,
        `分片 ${index} 确认成功（并发=${concurrency}）`,
      );
      uploadedBytes += range.size;
      progresses.push(Math.round((uploadedBytes / FILE_SIZE) * 100));
    });
    assert(
      result.succeeded.length === TOTAL_CHUNKS && maxInFlightChunks <= concurrency,
      `并发=${concurrency}：5 片全部成功，在途峰值 ${maxInFlightChunks} ≤ ${concurrency}`,
    );
    assert(
      progresses.length === TOTAL_CHUNKS && progresses.at(-1) === 100,
      `并发=${concurrency}：按字节进度递增至 100%`,
    );
    const [[row]] = await conn.query(
      'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
      [init.uploadId],
    );
    assert(Number(row.n) === TOTAL_CHUNKS, `并发=${concurrency}：数据库登记 5 片`);
  }
  assert(maxInFlightChunks <= 1, '并发调低到 1 时实际串行上传');
} finally {
  if (child) child.kill();
  if (conn) await conn.end().catch(() => {});
  await vite.close().catch(() => {});
  for (const target of [storageRoot, tempRoot]) {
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
        [`__probe_pool_%`],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_pool_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_pool_%`])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', [`__probe_pool_%`])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-6.4 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.4 并发分片池探针全部通过。');
