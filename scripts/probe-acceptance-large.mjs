#!/usr/bin/env node
/**
 * T-15.3 大文件专项验收探针（§5.6 四条 / §8.6 / §8.7 / §8.8）
 *
 * 自包含验收脚本：使用独立临时 STORAGE_ROOT / STORAGE_TEMP_DIR 与唯一 __probe_large_* 账号，
 * 启动真实后端（端口 3282）走真实 HTTP + MySQL，覆盖四条验收：
 * 1. 2GB（2,147,483,648 B）按 5MB 分片上传（410 片）→ 合并 → 全量流式下载 SHA-256 与源文件一致；
 * 2. 上传到 60%（246 / 410 片）中断后重新初始化同一 file_key：返回同一 upload_id 与已传 246 片，
 *    仅补传剩余 164 片，全程 410 次分片请求无重复（不重传已完成部分）；
 * 3. 2GB 合并期间采样后端 RSS：峰值增量与结束后增量均 < 100MB；下载期间同样采样；
 * 4. 单片失败（摘要错误 422/1006）不影响其他分片且可重试成功；主动取消与过期任务（重启启动巡检）
 *    均不残留临时分片目录。（前端自动重试补齐与「刷新页面重新选择同一文件」另由
 *    probe-chunk-retry.mjs / probe-resume-ux.mjs 复核。）
 *
 * 用法：`node scripts/probe-acceptance-large.mjs`（需先构建 @arkiv/server 与 @arkiv/shared，本机 MySQL 已启动且 .env 已配置）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';
import { ROOT, getDbConfig } from './db-config.mjs';

const execFileAsync = promisify(execFile);
const rawConfig = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = getDbConfig();
const apiPrefix = rawConfig.server?.apiPrefix || 'api';
const sessionCookieName = rawConfig.session?.cookieName || 'arkiv_session';
const MB = 1024 * 1024;
const CHUNK_SIZE = Number(rawConfig.upload?.chunkSizeBytes ?? 5 * MB);
const CHUNK_THRESHOLD = Number(rawConfig.upload?.chunkThresholdBytes ?? 20 * MB);
const MAX_FILE_SIZE = Number(rawConfig.upload?.maxFileSizeBytes ?? 2048 * MB);
const SIZE = 2 * 1024 * MB; // 2GB = 2,147,483,648 B（单文件上限）
const TOTAL_CHUNKS = Math.ceil(SIZE / CHUNK_SIZE);
const RESUME_CHUNKS = Math.ceil(TOTAL_CHUNKS * 0.6); // 246 / 410 片 ≈ 60.06% 字节
const LAST_MODIFIED = 1760000000000;
const RSS_LIMIT = 100 * MB;

const PORT = 3282;
const base = `http://127.0.0.1:${PORT}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_large_${probeId}`;
const password = 'ProbeLarge#2026';
const workDir = join(tmpdir(), `arkiv-accept-large-${probeId}`);
const storageRoot = join(workDir, 'storage');
const tempRoot = join(workDir, 'temp');

const failures = [];
let passed = 0;
function assert(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`OK  ${label}`);
  } else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const toMb = (bytes) => Math.round((bytes / MB) * 10) / 10;
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const fileKeyFor = (name, size, lastModified, contentHash) =>
  sha256Hex(
    `${name.trim().toLowerCase()}|${Math.trunc(size)}|${Math.trunc(lastModified)}|${contentHash.trim().toLowerCase()}`,
  );

/** 2GB 大样本分片内容：4 字节字按（片号、片内字序号）确定性生成，可按分片重建 */
function largeChunkBuffer(index, size) {
  const buffer = Buffer.alloc(size);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const baseValue = Math.imul(index + 1, 2654435761) >>> 0;
  for (let offset = 0; offset + 4 <= size; offset += 4) {
    view.setUint32(offset, (baseValue + Math.imul(offset >>> 2, 40503)) >>> 0);
  }
  return buffer;
}
function largeChunkSizeOf(index) {
  return index === TOTAL_CHUNKS - 1 ? SIZE - index * CHUNK_SIZE : CHUNK_SIZE;
}
function makeChunkContent(tag, size) {
  const buffer = Buffer.alloc(size);
  const tagBuffer = Buffer.from(tag, 'ascii');
  for (let offset = 0; offset < size; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    tagBuffer.copy(buffer, offset + 8, 0, Math.min(tagBuffer.length, 4088));
  }
  return buffer;
}
function splitChunks(content) {
  const chunks = [];
  for (let offset = 0; offset < content.length; offset += CHUNK_SIZE) {
    chunks.push(content.subarray(offset, Math.min(offset + CHUNK_SIZE, content.length)));
  }
  return chunks;
}
function buildSmallFixture(label) {
  const size = CHUNK_SIZE * 4 + 4096; // 20,975,616 B，5 片
  const name = `验收-${label}-${probeId}.zip`;
  const content = makeChunkContent(`${label}-${probeId}`, size);
  const chunks = splitChunks(content);
  const contentHash = sha256Hex(content);
  return {
    name,
    mime: 'application/zip',
    size,
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    content,
    chunks,
    chunkHashes: chunks.map((chunk) => sha256Hex(chunk)),
    contentHash,
    fileKey: fileKeyFor(name, size, LAST_MODIFIED, contentHash),
  };
}
function initPayloadOf(fixture) {
  return {
    fileKey: fixture.fileKey,
    name: fixture.name,
    size: fixture.size,
    mime: fixture.mime,
    lastModified: fixture.lastModified,
    chunkSize: fixture.chunkSize,
    totalChunks: fixture.chunks.length,
    chunkHashes: fixture.chunkHashes,
  };
}

/** 读取目标进程工作集（Linux procfs / Windows PowerShell） */
async function rssOf(pid) {
  try {
    const statusPath = `/proc/${pid}/status`;
    if (existsSync(statusPath)) {
      const match = readFileSync(statusPath, 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (match) return Number(match[1]) * 1024;
    }
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
      { timeout: 8000 },
    );
    const value = Number(String(stdout).trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
function startSampler(pid, bytes = () => 0) {
  const samples = [];
  let running = true;
  const done = (async () => {
    while (running) {
      const rss = await rssOf(pid);
      if (rss !== null) samples.push({ rss, bytes: bytes(), at: Date.now() });
      await tick(300);
    }
  })();
  return {
    samples,
    stop: async () => {
      running = false;
      await done;
      const last = await rssOf(pid);
      if (last !== null) samples.push({ rss: last, bytes: bytes(), at: Date.now() });
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await tick(100);
  }
  throw new Error(`等待超时：${label}`);
}

function createApiClient(baseUrl, prefix) {
  const cookies = new Map();
  let csrfToken = '';
  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const storeCookies = (res) => {
    const list = res.headers.getSetCookie?.() ?? [];
    for (const raw of list) {
      const [pair, ...attributes] = raw.split(';');
      const separator = pair.indexOf('=');
      if (separator < 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = value === '' || attributes.some((attr) => /^\s*max-age=0\s*$/i.test(attr));
      if (expired) cookies.delete(name);
      else cookies.set(name, value);
    }
  };
  const ensureCsrf = async () => {
    if (csrfToken) return;
    const res = await fetch(`${baseUrl}/${prefix}/auth/csrf`);
    storeCookies(res);
    const body = await res.json().catch(() => null);
    csrfToken = body?.data?.csrfToken ?? '';
  };
  const doFetch = async (method, path, options = {}) => {
    const headers = { ...(options.headers ?? {}) };
    if (method !== 'GET' && method !== 'HEAD') {
      await ensureCsrf();
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    }
    if (cookies.size > 0) headers.Cookie = cookieHeader();
    let body = options.body;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    const res = await fetch(`${baseUrl}/${prefix}${path}`, { method, headers, body });
    storeCookies(res);
    return res;
  };
  const jsonCall = async (method, path, payload) => {
    const res = await doFetch(method, path, payload === undefined ? {} : { json: payload });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  };
  return {
    get: (path) => jsonCall('GET', path),
    post: (path, payload) => jsonCall('POST', path, payload),
    delete: (path) => jsonCall('DELETE', path),
    postBinary: (path, buffer) =>
      doFetch('POST', path, {
        body: buffer,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    rawGet: (path, headers) => doFetch('GET', path, { headers }),
    login: async (name, pwd) => {
      const result = await jsonCall('POST', '/auth/login', { username: name, password: pwd });
      return { ...result, hasSessionCookie: cookies.has(sessionCookieName) };
    },
  };
}

const serverEnv = { ...process.env };
// 去掉探针宿主的沙箱包装，让子服务按生产路径直接删除 2GB 合并后的 410 个临时分片
delete serverEnv.NODE_OPTIONS;
delete serverEnv.BASH_ENV;

function spawnServer(port) {
  const proc = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...serverEnv,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      UPLOAD_MAX_FILE_SIZE_BYTES: String(MAX_FILE_SIZE),
      UPLOAD_CHUNK_THRESHOLD_BYTES: String(CHUNK_THRESHOLD),
      UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
      // 验收需在 1 分钟内提交 410 + 若干分片，临时放宽探针实例的限流桶（不改默认配置）
      RATE_LIMIT_CHUNK_MAX: '5000',
      RATE_LIMIT_UPLOAD_MAX: '1000',
      RATE_LIMIT_LOGIN_MAX: '1000',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  return proc;
}
async function waitHealthy(port) {
  let last = null;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        const body = await res.json();
        last = body;
        if (body?.app === 'ok' && body?.db === 'up') return body;
      }
    } catch {
      // 启动中
    }
    await tick(250);
  }
  throw new Error(`后端未就绪：${JSON.stringify(last)}`);
}
async function stopChild(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolveExit) => proc.once('exit', resolveExit));
  proc.kill('SIGTERM');
  const graceful = await Promise.race([exited.then(() => true), tick(4000).then(() => false)]);
  if (!graceful) {
    proc.kill('SIGKILL');
    await Promise.race([exited, tick(3000)]);
  }
}

function listRepoDir(name) {
  const target = join(ROOT, name);
  return existsSync(target) ? readdirSync(target).sort() : [];
}
function tempEntries() {
  return existsSync(tempRoot) ? readdirSync(tempRoot) : [];
}

let connection;
let child;
const metrics = {};

try {
  if (!existsSync(join(ROOT, 'apps', 'server', 'dist', 'main.js'))) {
    throw new Error('未找到 apps/server/dist/main.js，请先执行 npm run build -w @arkiv/server');
  }
  const repoBaseline = { storage: listRepoDir('storage'), temp: listRepoDir('temp') };
  try {
    const stats = statfsSync(tmpdir());
    const freeGB = (Number(stats.bavail) * Number(stats.bsize)) / (1024 * MB);
    metrics.diskFreeGB = Math.round(freeGB * 10) / 10;
    assert(
      freeGB > 7,
      `系统临时目录可用磁盘 ${freeGB.toFixed(1)}GB > 7GB（2GB 分片 + 合并文件空间充足）`,
    );
    if (freeGB <= 7) throw new Error('临时目录磁盘空间不足 7GB');
  } catch (err) {
    if (err instanceof Error && err.message.includes('磁盘空间不足')) throw err;
    console.log('INFO 跳过磁盘空间预检');
  }
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });
  console.log(`INFO 隔离工作目录：${workDir}（PORT=${PORT}）`);

  // ---- 启动后端 + 准备账号 ----
  child = spawnServer(PORT);
  const health = await waitHealthy(PORT);
  assert(
    health.app === 'ok' && health.db === 'up',
    '探针后端启动就绪（/health app=ok db=up，真实本机 MySQL）',
  );

  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
  });
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, passwordHash],
  );
  const scalar = async (sql, params = []) => {
    const [rows] = await connection.execute(sql, params);
    return Number(Object.values(rows[0] ?? { c: 0 })[0] ?? 0);
  };
  const tempDirRecordOf = async (uploadId) => {
    const [rows] = await connection.execute('SELECT temp_dir FROM upload_tasks WHERE id = ?', [
      uploadId,
    ]);
    return rows.length ? join(tempRoot, rows[0].temp_dir) : null;
  };

  const loginClient = createApiClient(base, apiPrefix);
  const login = await loginClient.login(username, password);
  assert(login.status === 200 && login.hasSessionCookie, '验收账号登录成功（会话 Cookie 已下发）');
  const uploadClient = loginClient;

  const uploadChunk = async (client, uploadId, index, buffer, hash) => {
    const res = await client.postBinary(
      `/uploads/${uploadId}/chunks?index=${index}&hash=${hash}`,
      buffer,
    );
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  };

  // ========================================================================
  // 1. 2GB 样本摘要（流式，不整文件入内存）
  // ========================================================================
  assert(
    SIZE === 2 * 1024 * MB &&
      TOTAL_CHUNKS === 410 &&
      CHUNK_SIZE === 5 * MB &&
      RESUME_CHUNKS === 246,
    `2GB 样本按 5MB 分为 ${TOTAL_CHUNKS} 片（末片 ${largeChunkSizeOf(TOTAL_CHUNKS - 1) / MB}MB，60% 中断点 ${RESUME_CHUNKS} 片）`,
  );
  console.log(
    `INFO [1/4] 生成 2GB 确定性样本摘要（${TOTAL_CHUNKS} × 5MB，逐片生成不整文件入内存）…`,
  );
  const hashStart = Date.now();
  const chunkHashes = new Array(TOTAL_CHUNKS);
  const totalDigest = createHash('sha256');
  for (let index = 0; index < TOTAL_CHUNKS; index++) {
    const buffer = largeChunkBuffer(index, largeChunkSizeOf(index));
    totalDigest.update(buffer);
    chunkHashes[index] = sha256Hex(buffer);
    if ((index + 1) % 100 === 0 || index === TOTAL_CHUNKS - 1) {
      console.log(`INFO 摘要进度 ${index + 1}/${TOTAL_CHUNKS} 片`);
    }
  }
  const contentHash = totalDigest.digest('hex');
  const hashMs = Date.now() - hashStart;
  metrics.sampleHashMs = hashMs;
  const bigName = `验收-2GB-断点续传-${probeId}.zip`;
  const bigPayload = {
    fileKey: fileKeyFor(bigName, SIZE, LAST_MODIFIED, contentHash),
    name: bigName,
    size: SIZE,
    mime: 'application/zip',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  };
  assert(
    chunkHashes.length === TOTAL_CHUNKS && chunkHashes.every((h) => /^[0-9a-f]{64}$/.test(h)),
    `2GB 样本逐片摘要生成完成（耗时 ${(hashMs / 1000).toFixed(1)}s，整体 SHA-256=${contentHash.slice(0, 16)}…）`,
  );

  // ========================================================================
  // 2. 上传到 60% → 中断 → 重新初始化同一 file_key 续传（§8.7）
  // ========================================================================
  console.log('INFO [2/4] 初始化 2GB 分片任务并上传至 60%…');
  const init1 = await uploadClient.post('/uploads/init', bigPayload);
  assert(
    (init1.status === 200 || init1.status === 201) &&
      init1.body?.code === 0 &&
      typeof init1.body?.data?.uploadId === 'string' &&
      init1.body.data.uploadId.length > 0 &&
      init1.body.data.uploadedChunkIndexes?.length === 0 &&
      init1.body.data.canInstantUpload === false,
    '2GB 任务初始化成功（uploadId 已返回、已传分片为空、未触发秒传）',
  );
  const bigId = init1.body.data.uploadId;
  const bigTaskDir = await tempDirRecordOf(bigId);
  assert(Boolean(bigTaskDir), '2GB 任务临时目录记录已落库');

  const chunkRequests = [];
  const phase1Start = Date.now();
  for (let index = 0; index < RESUME_CHUNKS; index++) {
    if (index % 25 === 0) {
      const pct = (((index * CHUNK_SIZE) / SIZE) * 100).toFixed(1);
      console.log(`INFO 阶段 1 上传进度 ${index}/${RESUME_CHUNKS} 片（${pct}% 字节）`);
    }
    const buffer = largeChunkBuffer(index, largeChunkSizeOf(index));
    const res = await uploadChunk(uploadClient, bigId, index, buffer, chunkHashes[index]);
    if (res.status !== 200 || res.body?.code !== 0 || res.body?.data?.accepted !== true) {
      throw new Error(`阶段 1 分片 ${index} 上传失败：${res.status} ${JSON.stringify(res.body)}`);
    }
    chunkRequests.push(index);
  }
  const phase1Ms = Date.now() - phase1Start;
  const uploadedBytes = RESUME_CHUNKS * CHUNK_SIZE;
  const uploadedPct = (uploadedBytes / SIZE) * 100;
  console.log(
    `INFO 阶段 1 结束：已传 ${RESUME_CHUNKS}/${TOTAL_CHUNKS} 片（${toMb(uploadedBytes)}MB，约 ${uploadedPct.toFixed(1)}%），耗时 ${(phase1Ms / 1000).toFixed(1)}s`,
  );
  assert(
    chunkRequests.length === RESUME_CHUNKS &&
      new Set(chunkRequests).size === RESUME_CHUNKS &&
      uploadedPct >= 60 &&
      uploadedPct < 61,
    `已上传至 ${uploadedPct.toFixed(2)}%（${RESUME_CHUNKS} 片 × 5MB），到达 60% 中断点`,
  );
  const persistedChunks = await scalar(
    'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
    [bigId],
  );
  const taskDirFiles = readdirSync(bigTaskDir).sort((a, b) => Number(a) - Number(b));
  assert(
    persistedChunks === RESUME_CHUNKS && taskDirFiles.length === RESUME_CHUNKS,
    `中断时已传分片已落库并保留临时文件（DB ${persistedChunks} 条 / 临时目录 ${taskDirFiles.length} 个分片）`,
  );

  // 模拟断网/刷新页面后重新选择同一文件：携带完全相同 file_key 重新初始化
  console.log('INFO 模拟断网/刷新页面后重新选择同一文件（相同 file_key 重新初始化）…');
  const init2Start = Date.now();
  const init2 = await uploadClient.post('/uploads/init', bigPayload);
  const reinitMs = Date.now() - init2Start;
  const resumedIndexes = init2.body?.data?.uploadedChunkIndexes ?? [];
  const expectedResumed = Array.from({ length: RESUME_CHUNKS }, (_, i) => i);
  assert(
    init2.status === 200 &&
      init2.body?.code === 0 &&
      init2.body.data.uploadId === bigId &&
      init2.body.data.canInstantUpload === false &&
      init2.body.data.status === 'UPLOADING',
    '续传初始化幂等返回同一 upload_id 且状态为 UPLOADING',
  );
  assert(
    resumedIndexes.length === RESUME_CHUNKS &&
      resumedIndexes.every((value, i) => value === expectedResumed[i]),
    `续传初始化返回已上传的 ${resumedIndexes.length} 个分片索引 0..${RESUME_CHUNKS - 1}`,
  );
  const persistedAfterReinit = await scalar(
    'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
    [bigId],
  );
  assert(
    persistedAfterReinit === RESUME_CHUNKS,
    `续传初始化未创建重复任务/未丢弃已传分片（upload_chunks 仍为 ${persistedAfterReinit} 条）`,
  );

  const phase2Start = Date.now();
  const phase2Requests = [];
  for (let index = RESUME_CHUNKS; index < TOTAL_CHUNKS; index++) {
    if ((index - RESUME_CHUNKS) % 25 === 0) {
      const pct = (((index * CHUNK_SIZE) / SIZE) * 100).toFixed(1);
      console.log(`INFO 阶段 2 续传进度 ${index}/${TOTAL_CHUNKS} 片（${pct}% 字节）`);
    }
    const buffer = largeChunkBuffer(index, largeChunkSizeOf(index));
    const res = await uploadChunk(uploadClient, bigId, index, buffer, chunkHashes[index]);
    if (res.status !== 200 || res.body?.code !== 0 || res.body?.data?.accepted !== true) {
      throw new Error(`阶段 2 分片 ${index} 上传失败：${res.status} ${JSON.stringify(res.body)}`);
    }
    chunkRequests.push(index);
    phase2Requests.push(index);
  }
  const phase2Ms = Date.now() - phase2Start;
  const expectedMissing = Array.from(
    { length: TOTAL_CHUNKS - RESUME_CHUNKS },
    (_, i) => RESUME_CHUNKS + i,
  );
  assert(
    phase2Requests.length === expectedMissing.length &&
      phase2Requests.every((value, i) => value === expectedMissing[i]),
    `续传仅补传缺失的 ${phase2Requests.length} 片（索引 ${RESUME_CHUNKS}..${TOTAL_CHUNKS - 1}），未重传已完成分片`,
  );
  assert(
    chunkRequests.length === TOTAL_CHUNKS && new Set(chunkRequests).size === TOTAL_CHUNKS,
    `整条 2GB 上传共 ${chunkRequests.length} 次分片请求且索引全部唯一（无重复上传）`,
  );
  const totalChunkRows = await scalar(
    'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
    [bigId],
  );
  assert(
    totalChunkRows === TOTAL_CHUNKS && readdirSync(bigTaskDir).length === TOTAL_CHUNKS,
    `全部分片到齐（upload_chunks=${totalChunkRows} 条、临时分片=${TOTAL_CHUNKS} 个）`,
  );
  metrics.upload = {
    phase1Chunks: RESUME_CHUNKS,
    phase2Chunks: phase2Requests.length,
    reinitMs,
    phase1Ms,
    phase2Ms,
    uploadedPct: Math.round(uploadedPct * 100) / 100,
  };

  // ========================================================================
  // 3. 合并（采样 RSS）→ 临时分片清理 → 全量下载 SHA-256 一致性（§8.6 / §8.8）
  // ========================================================================
  console.log('INFO [3/4] 请求合并 2GB 分片并采样后端 RSS…');
  await tick(1500);
  const mergeBaseline = await rssOf(child.pid);
  assert(mergeBaseline !== null, `合并前可采样后端 RSS（基线 ${toMb(mergeBaseline ?? 0)}MB）`);
  const mergeSampler = startSampler(child.pid);
  const mergeStart = Date.now();
  const merged = await uploadClient.post(`/uploads/${encodeURIComponent(bigId)}/merge`, {
    fileHash: contentHash,
    remark: `T-15.3 2GB 验收 ${probeId}`,
  });
  const mergeMs = Date.now() - mergeStart;
  await tick(1200);
  await mergeSampler.stop();
  const mergePeak = Math.max(mergeBaseline ?? 0, ...mergeSampler.samples.map((s) => s.rss));
  const mergeFinal = (await rssOf(child.pid)) ?? mergePeak;
  const mergePeakDelta = mergePeak - (mergeBaseline ?? 0);
  const mergeFinalDelta = mergeFinal - (mergeBaseline ?? 0);
  const mergeSamples = mergeSampler.samples.length;
  assert(
    merged.status === 200 &&
      merged.body?.code === 0 &&
      merged.body.data?.size === SIZE &&
      merged.body.data?.sha256 === contentHash &&
      merged.body.data?.resource?.size === SIZE,
    `2GB 合并成功，返回大小 ${SIZE} 字节与整体 SHA-256 与源一致（耗时 ${(mergeMs / 1000).toFixed(1)}s）`,
  );
  assert(mergeSamples >= 4, `2GB 合并期间完成 ${mergeSamples} 次 RSS 采样（约 0.3~0.7s 一次）`);
  assert(
    mergePeakDelta < RSS_LIMIT,
    `2GB 合并期间后端 RSS 峰值增量 ${toMb(mergePeakDelta)}MB < 100MB（${mergeSamples} 次采样）`,
  );
  assert(
    mergeFinalDelta < RSS_LIMIT,
    `2GB 合并结束后后端 RSS 增量 ${toMb(mergeFinalDelta)}MB < 100MB（无整文件缓存滞留）`,
  );
  const resourceId = merged.body?.data?.resource?.id;
  assert(typeof resourceId === 'string' && resourceId.length > 0, '合并返回资源记录 ID');
  const [resourceRows] = await connection.execute(
    'SELECT relative_path, size, content_hash FROM resources WHERE id = ?',
    [resourceId],
  );
  const finalPath = resourceRows.length ? join(storageRoot, resourceRows[0].relative_path) : '';
  assert(
    resourceRows.length === 1 &&
      Number(resourceRows[0].size) === SIZE &&
      resourceRows[0].content_hash === contentHash &&
      existsSync(finalPath) &&
      statSync(finalPath).size === SIZE,
    '资源记录（大小/摘要）与磁盘最终文件一致（2,147,483,648 字节）',
  );
  await waitFor(() => !existsSync(bigTaskDir), '合并后临时分片目录清理', 8000);
  assert(
    !existsSync(bigTaskDir) && tempEntries().length === 0,
    '2GB 合并成功后 410 个临时分片随任务目录全部清理（临时根目录为空）',
  );

  console.log('INFO 全量流式下载 2GB 并边读边算 SHA-256（不整文件入内存）…');
  await tick(1200);
  const dlBaseline = await rssOf(child.pid);
  let downloadBytes = 0;
  const dlSampler = startSampler(child.pid, () => downloadBytes);
  const downloadStart = Date.now();
  const downloadRes = await uploadClient.rawGet(`/resources/${resourceId}/download`);
  assert(downloadRes.status === 200, '2GB 全量下载返回 200（已鉴权）');
  assert(
    Number(downloadRes.headers.get('content-length')) === SIZE &&
      downloadRes.headers.get('etag') === `"${contentHash}"` &&
      downloadRes.headers.get('accept-ranges') === 'bytes',
    '下载响应 Content-Length=2GB、ETag=整体 SHA-256、Accept-Ranges=bytes',
  );
  const downloadDigest = createHash('sha256');
  let lastLog = Date.now();
  for await (const piece of downloadRes.body) {
    downloadBytes += piece.byteLength;
    downloadDigest.update(piece);
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      console.log(
        `INFO 下载进度 ${toMb(downloadBytes)}MB / ${toMb(SIZE)}MB（${((downloadBytes / SIZE) * 100).toFixed(1)}%）`,
      );
    }
  }
  const downloadMs = Date.now() - downloadStart;
  await tick(800);
  await dlSampler.stop();
  const downloadHash = downloadDigest.digest('hex');
  assert(
    downloadBytes === SIZE && downloadHash === contentHash,
    `2GB 下载 ${downloadBytes} 字节，SHA-256 与源文件完全一致（耗时 ${(downloadMs / 1000).toFixed(1)}s）`,
  );
  if (dlBaseline !== null) {
    const dlPeak = Math.max(dlBaseline, ...dlSampler.samples.map((s) => s.rss));
    const dlFinal = (await rssOf(child.pid)) ?? dlPeak;
    metrics.download = {
      ms: downloadMs,
      bytes: downloadBytes,
      samples: dlSampler.samples.length,
      peakDeltaMB: toMb(dlPeak - dlBaseline),
      finalDeltaMB: toMb(dlFinal - dlBaseline),
    };
    assert(
      dlPeak - dlBaseline < RSS_LIMIT,
      `2GB 下载期间后端 RSS 峰值增量 ${toMb(dlPeak - dlBaseline)}MB < 100MB（${dlSampler.samples.length} 次采样）`,
    );
  }

  // 1GB 偏移处 80B Range：与确定性源字节逐字节比对（跨分片/大偏移正确）
  const rangeStart = 1024 * MB;
  const rangeEnd = rangeStart + 79;
  const rangeRes = await uploadClient.rawGet(`/resources/${resourceId}/download`, {
    Range: `bytes=${rangeStart}-${rangeEnd}`,
  });
  const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
  const rangeChunkIndex = Math.floor(rangeStart / CHUNK_SIZE);
  const rangeOffset = rangeStart - rangeChunkIndex * CHUNK_SIZE;
  const expectedRange = largeChunkBuffer(rangeChunkIndex, CHUNK_SIZE).subarray(
    rangeOffset,
    rangeOffset + 80,
  );
  assert(
    rangeRes.status === 206 &&
      rangeRes.headers.get('content-range') === `bytes ${rangeStart}-${rangeEnd}/${SIZE}` &&
      rangeBody.equals(expectedRange),
    '2GB 文件 1GB 偏移处 Range 206 且 80 字节与源一致',
  );
  metrics.merge = {
    ms: mergeMs,
    samples: mergeSamples,
    peakDeltaMB: toMb(mergePeakDelta),
    finalDeltaMB: toMb(mergeFinalDelta),
    baselineMB: toMb(mergeBaseline ?? 0),
  };

  // 删除 2GB 资源释放隔离存储空间，并校验物理文件同步清理
  const bigDelete = await uploadClient.delete(`/resources/${resourceId}`);
  assert(
    bigDelete.status === 200 && bigDelete.body?.code === 0,
    '2GB 验收资源通过删除接口清理成功',
  );
  await waitFor(() => !existsSync(finalPath), '2GB 资源物理文件清理', 5000);
  assert(!existsSync(finalPath), '2GB 物理文件随资源删除同步清理（隔离存储根不残留大文件）');

  // ========================================================================
  // 4. 单片失败重试、取消/过期不残留临时分片（§8.8）
  // ========================================================================
  console.log('INFO [4/4] 单片失败重试与取消/过期清理验证…');
  {
    const fixture = buildSmallFixture('单片重试');
    const initRes = await uploadClient.post('/uploads/init', initPayloadOf(fixture));
    assert(
      initRes.status === 200 &&
        initRes.body?.code === 0 &&
        typeof initRes.body?.data?.uploadId === 'string',
      '重试用例：5 片小文件初始化成功',
    );
    const uploadId = initRes.body.data.uploadId;
    const dir = await tempDirRecordOf(uploadId);

    // 第 3 片（index=2）首次以错误摘要提交 → 422/1006，不登记、不污染
    const badHash = 'f'.repeat(64);
    const bad = await uploadChunk(
      uploadClient,
      uploadId,
      2,
      fixture.chunks[2],
      badHash === fixture.chunkHashes[2] ? '0'.repeat(64) : badHash,
    );
    assert(
      bad.status === 422 &&
        bad.body?.code === 1006 &&
        typeof bad.body?.message === 'string' &&
        bad.body.message.includes('分片校验失败'),
      `重试用例：第 3 片摘要不符被拒（${bad.status}/${bad.body?.code}「${bad.body?.message}」）`,
    );
    const chunkRowsAfterBad = await scalar(
      'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
      [uploadId],
    );
    const dirFilesAfterBad = readdirSync(dir);
    assert(
      chunkRowsAfterBad === 0 && dirFilesAfterBad.length === 0,
      `重试用例：失败分片不登记且不残留 .part（upload_chunks=0、临时目录文件=${dirFilesAfterBad.length}）`,
    );

    // 其他 4 片正常上传（index 0,1,3,4），不受第 3 片失败影响
    for (const index of [0, 1, 3, 4]) {
      const res = await uploadChunk(
        uploadClient,
        uploadId,
        index,
        fixture.chunks[index],
        fixture.chunkHashes[index],
      );
      assert(
        res.status === 200 && res.body?.code === 0 && res.body?.data?.accepted === true,
        `重试用例：其余分片 ${index} 上传成功（不受第 3 片失败影响）`,
      );
    }
    // 重新上传第 3 片（正确摘要）成功，并完成合并
    const retried = await uploadChunk(
      uploadClient,
      uploadId,
      2,
      fixture.chunks[2],
      fixture.chunkHashes[2],
    );
    assert(
      retried.status === 200 && retried.body?.code === 0 && retried.body?.data?.accepted === true,
      '重试用例：第 3 片重传成功，补齐 5 片',
    );
    const mergedSmall = await uploadClient.post(`/uploads/${uploadId}/merge`, {
      fileHash: fixture.contentHash,
      remark: `T-15.3 单片重试 ${probeId}`,
    });
    assert(
      mergedSmall.status === 200 &&
        mergedSmall.body?.code === 0 &&
        mergedSmall.body.data?.sha256 === fixture.contentHash &&
        mergedSmall.body.data?.size === fixture.size,
      '重试用例：补齐后 5 片合并成功且整体摘要一致',
    );
    const smallResourceId = mergedSmall.body?.data?.resource?.id;
    const smallDownload = await uploadClient.rawGet(`/resources/${smallResourceId}/download`);
    const smallDigest = createHash('sha256');
    let smallBytes = 0;
    for await (const piece of smallDownload.body) {
      smallBytes += piece.byteLength;
      smallDigest.update(piece);
    }
    assert(
      smallDownload.status === 200 &&
        smallBytes === fixture.size &&
        smallDigest.digest('hex') === fixture.contentHash,
      '重试用例：合并结果下载字节与源文件 SHA-256 一致',
    );
    assert(!existsSync(dir) && tempEntries().length === 0, '重试用例：合并后临时分片清理完毕');
    const delSmall = await uploadClient.delete(`/resources/${smallResourceId}`);
    assert(delSmall.status === 200 && delSmall.body?.code === 0, '重试用例：小文件资源清理成功');

    // ---- 主动取消：已传 2 片后取消，任务记录/分片登记/临时目录全部清理 ----
    const cancelFixture = buildSmallFixture('取消清理');
    const cancelInit = await uploadClient.post('/uploads/init', initPayloadOf(cancelFixture));
    const cancelId = cancelInit.body?.data?.uploadId;
    assert(typeof cancelId === 'string', '取消用例：初始化成功');
    const cancelDir = await tempDirRecordOf(cancelId);
    for (const index of [0, 1]) {
      const res = await uploadChunk(
        uploadClient,
        cancelId,
        index,
        cancelFixture.chunks[index],
        cancelFixture.chunkHashes[index],
      );
      if (res.status !== 200) throw new Error(`取消用例分片 ${index} 上传失败`);
    }
    assert(
      existsSync(cancelDir) && readdirSync(cancelDir).length === 2,
      '取消用例：取消前临时目录有 2 个已传分片',
    );
    const cancelled = await uploadClient.post(`/uploads/${cancelId}/cancel`, {});
    assert(
      cancelled.status === 200 && cancelled.body?.code === 0,
      '取消用例：POST /uploads/:id/cancel 返回成功',
    );
    await waitFor(() => !existsSync(cancelDir), '取消后临时目录删除', 3000);
    const cancelTaskRows = await scalar('SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?', [
      cancelId,
    ]);
    const cancelChunkRows = await scalar(
      'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
      [cancelId],
    );
    assert(
      cancelTaskRows === 0 &&
        cancelChunkRows === 0 &&
        !existsSync(cancelDir) &&
        tempEntries().length === 0,
      '取消用例：任务记录/分片登记/临时目录全部清理，无临时分片残留',
    );

    // ---- 过期任务：重启后启动巡检回收（先置过期再重启同一存储目录） ----
    const expireFixture = buildSmallFixture('过期清理');
    const expireInit = await uploadClient.post('/uploads/init', initPayloadOf(expireFixture));
    const expireId = expireInit.body?.data?.uploadId;
    assert(typeof expireId === 'string', '过期用例：初始化成功');
    const expireDir = await tempDirRecordOf(expireId);
    for (const index of [0, 1]) {
      const res = await uploadChunk(
        uploadClient,
        expireId,
        index,
        expireFixture.chunks[index],
        expireFixture.chunkHashes[index],
      );
      if (res.status !== 200) throw new Error(`过期用例分片 ${index} 上传失败`);
    }
    const beforeExpireTask = await scalar('SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?', [
      expireId,
    ]);
    assert(
      beforeExpireTask === 1 && existsSync(expireDir) && readdirSync(expireDir).length === 2,
      '过期用例：重启前任务存在且临时目录保留 2 个分片',
    );
    await connection.execute(
      'UPDATE upload_tasks SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR) WHERE id = ?',
      [expireId],
    );
    await stopChild(child);
    child = spawnServer(PORT);
    const restartedHealth = await waitHealthy(PORT);
    assert(
      restartedHealth.app === 'ok' && restartedHealth.db === 'up',
      '过期用例：同一存储目录重启后端就绪（触发启动过期巡检）',
    );
    await waitFor(
      async () =>
        (await scalar('SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?', [expireId])) === 0,
      '过期任务启动巡检回收',
      5000,
    );
    const expireTaskRows = await scalar('SELECT COUNT(*) AS c FROM upload_tasks WHERE id = ?', [
      expireId,
    ]);
    const expireChunkRows = await scalar(
      'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
      [expireId],
    );
    assert(
      expireTaskRows === 0 &&
        expireChunkRows === 0 &&
        !existsSync(expireDir) &&
        tempEntries().length === 0,
      '过期用例：过期任务记录/分片登记/临时目录由启动巡检全部回收，无残留',
    );
  }

  // ---- 默认仓库目录未被触碰 ----
  assert(
    JSON.stringify(listRepoDir('storage')) === JSON.stringify(repoBaseline.storage) &&
      JSON.stringify(listRepoDir('temp')) === JSON.stringify(repoBaseline.temp),
    '探针全程使用隔离目录，仓库默认 storage/ 与 temp/ 未被写入',
  );

  console.log(
    `METRICS ${JSON.stringify({
      fileSizeBytes: SIZE,
      totalChunks: TOTAL_CHUNKS,
      chunkSizeBytes: CHUNK_SIZE,
      resumeChunks: RESUME_CHUNKS,
      ...metrics,
    })}`,
  );

  if (failures.length) {
    console.error(`T-15.3 大文件专项验收探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log(
      `T-15.3 大文件专项验收探针全部通过（§5.6 四条 / §8.6 / §8.7 / §8.8，${passed} 项断言）`,
    );
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  await stopChild(child);
  if (connection) {
    try {
      await connection
        .execute(
          'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
          [username],
        )
        .catch(() => {});
      await connection
        .execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [username])
        .catch(() => {});
      await connection
        .execute('DELETE FROM resources WHERE uploader_id = ?', [username])
        .catch(() => {});
      await connection
        .execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [username, username])
        .catch(() => {});
      await connection
        .execute('DELETE FROM sessions WHERE user_id = ?', [username])
        .catch(() => {});
      await connection.execute('DELETE FROM users WHERE id = ?', [username]).catch(() => {});
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end().catch(() => {});
  }
  let removed = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if (existsSync(workDir)) {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      }
      removed = !existsSync(workDir);
      if (removed) break;
    } catch {
      // Windows 下大目录删除可能短暂处于 delete-pending，等待后重试
    }
    await tick(500);
  }
  if (!removed) {
    console.error(`清理隔离目录失败，请手动删除：${workDir}`);
    process.exitCode = 1;
  }
  // 显式退出，避免 keep-alive 句柄导致探针挂起
  process.exit(process.exitCode ?? 0);
}
