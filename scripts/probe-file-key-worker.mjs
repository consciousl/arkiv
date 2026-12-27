#!/usr/bin/env node
/**
 * T-6.1 前端 file_key 计算探针（§2 文件标识 / §5.2 步骤 1 / FR-80）
 *
 * 覆盖：
 * - 增量 SHA-256 与 node:crypto 在 0/1/55/56/57/63/64/65/120/1000/5MB 及不规则喂入下逐项一致
 * - Web Worker 消息协议（progress → done/error）：分块读取、进度单调、摘要与 file_key 与服务端一致
 * - 主线程分块降级与 AbortSignal 取消
 * - 2GB 稀疏文件流式摘要：与 node:crypto 一致、RSS 增长 <100MB、事件循环保持响应
 * - 真实后端：两次重算同一文件的 file_key 请求初始化命中同一 upload_id 且保留已上传分片索引
 *
 * 用法：`node scripts/probe-file-key-worker.mjs`（先 `npm run build -w @arkiv/server`）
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
import { Worker } from 'node:worker_threads';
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
const port = 3122;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_fkid_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-fkid-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-fkid-temp-${probeId}`);
const bigFile = resolve(ROOT, 'temp', `probe-fkid-2gb-${probeId}.bin`);
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const IDENTITY_CHUNK = 4 * MB;
const FILE_SIZE = 21 * MB;
const BIG_SIZE = 2 * 1024 * MB;
const LAST_MODIFIED = 1760000000000;
const FILE_NAME = 'probe-file-key-worker.pdf';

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
function nodeSha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}
function makeBigContent() {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.writeUInt32BE(probeId.length, offset + 4);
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
let fd;
try {
  // ---- 1. 增量 SHA-256 正确性 ----
  const { createSha256 } = await vite.ssrLoadModule('/packages/shared/src/sha256.ts');
  const { computeFileKeyWith } = await vite.ssrLoadModule('/packages/shared/src/file-identity.ts');

  let smallMatches = true;
  for (const size of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 4096, 5 * MB]) {
    const buf = createHash('sha256').update(`probe-${size}-${probeId}`).digest();
    const data = Buffer.alloc(size);
    for (let off = 0; off < size; off += 32) buf.copy(data, off, 0, Math.min(32, size - off));
    const expected = nodeSha256Hex(data);
    for (const step of [1, 7, 13, 64, 4096, size || 1]) {
      const hasher = createSha256();
      for (let off = 0; off < data.length; off += step) {
        hasher.update(new Uint8Array(data.subarray(off, Math.min(off + step, data.length))));
      }
      if (hasher.digestHex() !== expected || hasher.digestHex() !== expected) smallMatches = false;
    }
  }
  assert(smallMatches, '增量 SHA-256 与 node:crypto 在边界长度与不规则喂入下完全一致');

  // ---- 2. Web Worker 协议（模拟 WorkerGlobalScope 加载真实 worker 源码）----
  const workerMessages = [];
  const workerScope = { onmessage: null, postMessage: (msg) => workerMessages.push(msg) };
  const previousSelf = globalThis.self;
  globalThis.self = workerScope;
  await vite.ssrLoadModule('/apps/web/src/workers/file-identity.worker.ts');
  assert(typeof workerScope.onmessage === 'function', 'Worker 注册 onmessage 处理器');

  const content = makeBigContent();
  const file = new File([content], FILE_NAME, {
    type: 'application/pdf',
    lastModified: LAST_MODIFIED,
  });
  const expectedHash = nodeSha256Hex(content);
  const expectedFileKey = computeFileKeyWith(nodeSha256Hex, {
    name: FILE_NAME,
    size: FILE_SIZE,
    lastModified: LAST_MODIFIED,
    contentHash: expectedHash,
  });

  workerScope.onmessage({ data: { file, chunkBytes: IDENTITY_CHUNK } });
  for (
    let i = 0;
    i < 200 && !workerMessages.some((m) => m.type === 'done' || m.type === 'error');
    i += 1
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const progressEvents = workerMessages.filter((m) => m.type === 'progress');
  const done = workerMessages.find((m) => m.type === 'done');
  const error = workerMessages.find((m) => m.type === 'error');
  assert(!error && !!done, 'Worker 分块识别完成且无错误');
  assert(
    progressEvents.length >= 6 &&
      progressEvents.every((p, i) => i === 0 || p.percent >= progressEvents[i - 1].percent) &&
      progressEvents.at(-1)?.percent === 100,
    `Worker 进度事件单调递增至 100%（共 ${progressEvents.length} 次）`,
  );
  assert(done?.contentHash === expectedHash, 'Worker 内容摘要与 node:crypto 一致');
  assert(done?.fileKey === expectedFileKey, 'Worker file_key 与服务端算法一致');
  if (previousSelf === undefined) delete globalThis.self;
  else globalThis.self = previousSelf;

  // ---- 3. 主线程分块降级与取消 ----
  const { computeLargeFileIdentityInMainThread } = await vite.ssrLoadModule(
    '/apps/web/src/utils/file-identity.ts',
  );
  const mainProgress = [];
  const mainResult = await computeLargeFileIdentityInMainThread(
    file,
    (progress) => mainProgress.push(progress.percent),
    IDENTITY_CHUNK,
  );
  assert(
    mainResult.contentHash === expectedHash && mainResult.fileKey === expectedFileKey,
    '主线程分块降级路径结果与 Worker/服务端一致',
  );
  assert(mainProgress.length >= 6 && mainProgress.at(-1) === 100, '主线程降级路径逐块回调进度');
  const abort = new AbortController();
  abort.abort();
  let aborted = false;
  try {
    await computeLargeFileIdentityInMainThread(file, undefined, IDENTITY_CHUNK, abort.signal);
  } catch (err) {
    aborted = err?.name === 'AbortError';
  }
  assert(aborted, '取消信号正确中止文件识别');

  // ---- 4. 2GB 流式摘要：内存与主线程响应 ----
  fd = openSync(bigFile, 'w');
  ftruncateSync(fd, BIG_SIZE);
  closeSync(fd);
  fd = null;
  assert(statSync(bigFile).size === BIG_SIZE, '2GB 稀疏测试文件已创建');

  // 在独立工作线程执行 2GB 摘要（对应浏览器 Web Worker），主线程持续计时验证不卡顿
  const sharedDist = join(ROOT, 'packages', 'shared', 'dist', 'index.js');
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    const { createSha256 } = require(${JSON.stringify(sharedDist)});
    const hasher = createSha256();
    const buffer = Buffer.allocUnsafe(workerData.chunkBytes);
    const fd = fs.openSync(workerData.file, 'r');
    const rssBefore = process.memoryUsage().rss;
    let maxRss = rssBefore;
    let readTotal = 0;
    try {
      while (readTotal < workerData.size) {
        const bytes = fs.readSync(fd, buffer, 0, Math.min(workerData.chunkBytes, workerData.size - readTotal), readTotal);
        if (bytes <= 0) throw new Error('2GB 文件读取提前结束');
        hasher.update(new Uint8Array(buffer.buffer, buffer.byteOffset, bytes));
        readTotal += bytes;
        maxRss = Math.max(maxRss, process.memoryUsage().rss);
        parentPort.postMessage({ type: 'progress', bytes: readTotal, maxRss });
      }
      parentPort.postMessage({ type: 'done', hash: hasher.digestHex(), rssBefore, maxRss });
    } finally {
      fs.closeSync(fd);
    }
  `;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 100);
  const started = Date.now();
  const bigWorker = new Worker(workerCode, {
    eval: true,
    workerData: { file: bigFile, chunkBytes: IDENTITY_CHUNK, size: BIG_SIZE },
  });
  const bigResult = await new Promise((resolve, reject) => {
    let done = null;
    bigWorker.on('message', (msg) => {
      if (msg.type === 'done') done = msg;
    });
    bigWorker.on('error', reject);
    bigWorker.on('exit', (code) => {
      if (code === 0 && done) resolve(done);
      else reject(new Error(`2GB 摘要工作线程异常退出（code=${code}）`));
    });
  });
  const elapsedMs = Date.now() - started;
  clearInterval(timer);

  const nodeBigHash = createHash('sha256');
  const reusable = Buffer.allocUnsafe(IDENTITY_CHUNK);
  const streamFd = openSync(bigFile, 'r');
  while (true) {
    const bytes = readSync(streamFd, reusable, 0, IDENTITY_CHUNK);
    if (bytes <= 0) break;
    nodeBigHash.update(reusable.subarray(0, bytes));
  }
  closeSync(streamFd);
  const rssGrowthMb = (bigResult.maxRss - bigResult.rssBefore) / MB;
  assert(bigResult.hash === nodeBigHash.digest('hex'), '2GB 流式增量摘要与 node:crypto 完全一致');
  assert(
    rssGrowthMb < 100,
    `2GB 计算期间工作线程 RSS 增长 < 100MB（实测 ${rssGrowthMb.toFixed(1)} MB）`,
  );
  assert(
    ticks >= 10,
    `2GB 计算期间主线程持续响应（${ticks} 次定时回调，耗时 ${(elapsedMs / 1000).toFixed(1)}s）`,
  );

  // ---- 5. 真实后端：刷新重算命中同一上传任务 ----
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
  assert(loginRes.status === 200, '探针用户登录成功');

  const totalChunks = Math.ceil(FILE_SIZE / CHUNK_SIZE);
  const chunkHashes = Array.from({ length: totalChunks }, (_, i) =>
    nodeSha256Hex(content.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, FILE_SIZE))),
  );
  const initBody = {
    fileKey: expectedFileKey,
    name: FILE_NAME,
    size: FILE_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks,
    chunkHashes,
  };
  const postInit = () =>
    realFetch(`${base}/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(initBody),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const first = await postInit();
  assert(first.status === 200 && first.body?.data?.uploadId, '首次初始化成功');
  const uploadId = first.body.data.uploadId;
  const chunk0 = content.subarray(0, CHUNK_SIZE);
  const chunkRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${uploadId}/chunks?index=0&hash=${chunkHashes[0]}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: chunk0,
    },
  );
  assert(chunkRes.status === 200, '上传第 0 片成功');

  // 模拟刷新页面：重新计算 file_key 并再次初始化
  const recomputed = await computeLargeFileIdentityInMainThread(
    new File([content], FILE_NAME, { type: 'application/pdf', lastModified: LAST_MODIFIED }),
    undefined,
    IDENTITY_CHUNK,
  );
  assert(recomputed.fileKey === expectedFileKey, '刷新后重算 file_key 结果稳定');
  const second = await postInit();
  assert(
    second.status === 200 && second.body?.data?.uploadId === uploadId,
    '刷新后重算 file_key 初始化命中同一 upload_id',
  );
  assert(
    Array.isArray(second.body?.data?.uploadedChunkIndexes) &&
      second.body.data.uploadedChunkIndexes.includes(0),
    '命中任务返回已上传分片索引 [0]',
  );
  const [[taskRow]] = await conn.query(
    'SELECT file_key, last_modified FROM upload_tasks WHERE id = ?',
    [uploadId],
  );
  assert(taskRow?.file_key === expectedFileKey, '数据库任务 file_key 与前端计算结果一致');
  assert(Number(taskRow?.last_modified) === LAST_MODIFIED, '数据库任务保留 last_modified');
} finally {
  if (fd !== null) closeSync(fd);
  if (child) child.kill();
  if (conn) await conn.end().catch(() => {});
  await vite.close().catch(() => {});
  for (const target of [bigFile, storageRoot, tempRoot]) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // 目录可能不存在或受沙箱批量删除阈值限制，稍后手动清理
    }
  }
  if (conn) {
    const cleanup = await mysql.createConnection(db).catch(() => null);
    if (cleanup) {
      await cleanup
        .query(
          'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id LIKE ?)',
          [`__probe_fkid_%`],
        )
        .catch(() => {});
      await cleanup
        .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', [`__probe_fkid_%`])
        .catch(() => {});
      await cleanup
        .query('DELETE FROM sessions WHERE user_id LIKE ?', [`__probe_fkid_%`])
        .catch(() => {});
      await cleanup
        .query('DELETE FROM users WHERE username LIKE ?', [`__probe_fkid_%`])
        .catch(() => {});
      await cleanup.end().catch(() => {});
    }
  }
}

if (failures.length) {
  console.error(
    `\nT-6.1 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-6.1 前端 file_key 计算探针全部通过。');
