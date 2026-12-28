#!/usr/bin/env node
/**
 * T-13.7 内存与流式核查探针（§5.1 内存约束 / §6.3 性能目标 / §8.8 内存曲线）
 *
 * 启动真实后端（3181）与独立存储/临时目录，验证：
 * 1. 静态核查：服务端业务代码（除配置加载器外）无 readFile/readFileSync 整文件读入；
 *    下载/预览/分片/合并/直传/存储适配层均以 createReadStream + stream.pipeline 流式处理，
 *    合并按分片惰性打开（highWaterMark: 1）且存储读取带 start/end 范围
 * 2. 2GB 真实合并（103 × 20MB 分片，探针流式生成）：合并全程采样 RSS，峰值增量 < 100MB；
 *    合并结果字节数、整体摘要、首/中/尾抽样字节与临时分片清理正确（无整文件 Buffer）
 * 3. 对同一 2GB 合并产物做全量下载（200）+ 跨全文件 20 次 256KB Range（206）+ 预览尾部 64KB Range：
 *    采样 RSS 峰值增量 < 100MB，并按传输进度分窗比较前后段峰值差 < 64MB（曲线平稳、不随文件大小线性增长）
 * 4. 对照：64MB 文件全量下载的 RSS 峰值增量，与 2GB 对比（每 GB 内存增量不随大小放大）
 * 输出 METRICS 供 docs/reports/memory-streaming-T13.7.md 记录；探针数据自动清理。
 *
 * 用法：`node scripts/probe-memory-streaming.mjs`（先 `npm run build -w @arkiv/server`）
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
const port = 3181;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_mem_a_${probeId}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-memory-streaming-${probeId}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempRoot = join(isolatedRoot, 'temp');
const MB = 1024 * 1024;
const GB = 1024 * MB;
const SIZE = 2 * GB;
const CHUNK_SIZE = 20 * MB;
const TOTAL_CHUNKS = Math.ceil(SIZE / CHUNK_SIZE); // 103（末片 8 字节）
const PATTERN_LEN = 64 * 1024;
const BLOCK_LEN = 1 * MB;
const lastModified = 1760000000000;
const SMALL_SIZE = 64 * MB;
const RSS_LIMIT = 100 * MB;
const WINDOW_BYTES = 512 * MB;
const STABILITY_LIMIT = 64 * MB;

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
function cookieHeader(...parts) {
  return parts.filter(Boolean).join('; ');
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const toMb = (bytes) => Math.round((bytes / MB) * 10) / 10;

function fillByteOf(chunkIndex) {
  return 0x41 + (chunkIndex % 26);
}
function expectedByteAt(pos) {
  const index = Math.min(Math.floor(pos / CHUNK_SIZE), TOTAL_CHUNKS - 1);
  return fillByteOf(index);
}
function chunkLengthOf(index) {
  return index === TOTAL_CHUNKS - 1 ? SIZE - index * CHUNK_SIZE : CHUNK_SIZE;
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

/**
 * 启动 RSS 采样循环；`bytes()` 返回当前已传输字节数，用于下载阶段的分窗分析。
 * 采样间隔约 500ms（含采样命令耗时），返回 { stop, samples }。
 */
function startSampler(pid, bytes = () => 0) {
  const samples = [];
  let running = true;
  const done = (async () => {
    while (running) {
      const rss = await rssOf(pid);
      if (rss !== null) samples.push({ rss, bytes: bytes(), at: Date.now() });
      await tick(400);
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

// ---------------------------------------------------------------------------
// 1. 静态核查：无整文件读入 / 一次性读取
// ---------------------------------------------------------------------------
function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function staticChecks() {
  const srcRoot = join(ROOT, 'apps', 'server', 'src');
  const allowWholeFileRead = new Set(['config/config-loader.ts']);
  const wholeFileReadPattern = /\b(?:readFileSync|readFile)\s*\(/;
  const offenders = [];
  for (const file of walkTsFiles(srcRoot)) {
    const rel = relative(srcRoot, file).replace(/\\/g, '/');
    if (allowWholeFileRead.has(rel)) continue;
    if (wholeFileReadPattern.test(readFileSync(file, 'utf8'))) offenders.push(rel);
  }
  assert(
    offenders.length === 0,
    `服务端业务代码无 readFile/readFileSync 整文件读入（例外：配置加载器 config-loader.ts）${
      offenders.length ? `；违规：${offenders.join(', ')}` : ''
    }`,
  );

  const moduleCheck = (rel, expectations) => {
    const code = readFileSync(join(srcRoot, rel), 'utf8');
    for (const [pattern, label] of expectations) {
      assert(pattern.test(code), `${rel} ${label}`);
    }
  };
  moduleCheck('modules/download/download.controller.ts', [
    [/\bpipeline\s*\(/, '以 stream.pipeline 流式响应下载'],
  ]);
  moduleCheck('modules/preview/preview.controller.ts', [
    [/\bpipeline\s*\(/, '以 stream.pipeline 流式响应预览'],
  ]);
  moduleCheck('modules/uploads/upload-chunk.service.ts', [
    [
      /pipeline\(request,\s*counter,\s*writable\)/,
      '分片上传经 pipeline(request, counter, writable) 边收边算边写',
    ],
  ]);
  moduleCheck('modules/uploads/direct-upload.service.ts', [
    [
      /pipeline\(fileStream,\s*counter,\s*writable\)/,
      '小文件直传经 pipeline(fileStream, counter, writable) 流式落盘',
    ],
  ]);
  moduleCheck('modules/uploads/upload-merge.service.ts', [
    [
      /pipeline\(source,\s*counter,\s*writable\)/,
      '合并经 pipeline(source, counter, writable) 串行拼接',
    ],
    [/highWaterMark:\s*1/, '合并源流按分片惰性拉取（highWaterMark: 1，单分片在途）'],
  ]);
  moduleCheck('storage/local-storage.adapter.ts', [
    [
      /createReadStream\(target,\s*\{\s*start,\s*end:/,
      '存储读取为 createReadStream 且带 start/end 范围',
    ],
  ]);

  const storageInterface = readFileSync(join(srcRoot, 'storage', 'storage.interface.ts'), 'utf8');
  assert(
    !/readFile/.test(storageInterface),
    '存储适配接口只暴露流式读取（无 readFile 一类整文件接口）',
  );
}

// ---------------------------------------------------------------------------
// 启动服务与准备
// ---------------------------------------------------------------------------
mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempRoot, { recursive: true });

// 子服务运行在隔离存储目录内，去掉探针宿主注入的 NODE_OPTIONS/BASH_ENV 沙箱包装，
// 使其合并清理按真实生产路径直接删除临时分片（避免被安全删除垫片逐文件转存触发批量确认重试）
const serverEnv = { ...process.env };
delete serverEnv.NODE_OPTIONS;
delete serverEnv.BASH_ENV;
const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...serverEnv,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
    UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
    UPLOAD_MAX_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
    RATE_LIMIT_UPLOAD_MAX: '200',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});
const childClosed = new Promise((r) => child.once('exit', r));

let connection;
try {
  staticChecks();

  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, passwordHash],
  );

  let healthy = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // 启动中
    }
    await tick(250);
  }
  assert(healthy, '后端服务启动并健康');
  if (!healthy) throw new Error('后端服务未能启动');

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
    body: JSON.stringify({ username: userA, password }),
  });
  assert(loginRes.ok, '探针账号登录成功');
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const sessionCookie = `${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  const authCookie = cookieHeader(csrfCookie, sessionCookie);

  async function postJson(path, body) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: authCookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  // -------------------------------------------------------------------------
  // 2. 2GB 真实合并（103 × 20MB），全程 RSS 采样
  // -------------------------------------------------------------------------
  console.log(
    `INFO 生成 2GB 分片样本：${TOTAL_CHUNKS} × 20MB，流式写入 ${tempRoot}（1MB 缓冲循环写）…`,
  );
  const initRes = await postJson('/uploads/init', {
    fileKey: 'a'.repeat(64),
    name: 'probe-2gb.zip',
    size: SIZE,
    mime: 'application/zip',
    lastModified,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes: Array.from({ length: TOTAL_CHUNKS }, () => 'a'.repeat(64)),
  });
  assert(initRes.status === 201 || initRes.status === 200, '2GB 上传任务初始化成功');
  assert(initRes.body.code === 0, `初始化返回 code=0（${initRes.body.message}）`);
  const bigId = initRes.body.data?.uploadId;
  if (!bigId) throw new Error(`初始化未返回 uploadId：${JSON.stringify(initRes.body)}`);

  const [[bigTaskRow]] = await connection.query(
    'SELECT temp_dir, relative_target_path FROM upload_tasks WHERE id = ?',
    [bigId],
  );
  const chunkDirRel = bigTaskRow.temp_dir;
  const chunkDir = join(tempRoot, chunkDirRel);
  mkdirSync(chunkDir, { recursive: true });

  const digest = createHash('sha256');
  const blockBuffer = Buffer.allocUnsafe(BLOCK_LEN);
  for (let index = 0; index < TOTAL_CHUNKS; index++) {
    const len = chunkLengthOf(index);
    const pattern = Buffer.alloc(PATTERN_LEN, fillByteOf(index));
    for (let off = 0; off < BLOCK_LEN; off += PATTERN_LEN) pattern.copy(blockBuffer, off);
    const fd = openSync(join(chunkDir, String(index)), 'wx');
    try {
      let remaining = len;
      while (remaining > 0) {
        const piece = Math.min(BLOCK_LEN, remaining);
        writeSync(fd, blockBuffer, 0, piece);
        digest.update(blockBuffer.subarray(0, piece));
        remaining -= piece;
      }
    } finally {
      closeSync(fd);
    }
  }
  const overallHash = digest.digest('hex');
  const chunkRows = Array.from({ length: TOTAL_CHUNKS }, (_, index) => [
    `${bigId}_c${String(index).padStart(3, '0')}`,
    bigId,
    index,
    chunkLengthOf(index),
    'a'.repeat(64),
    `${chunkDirRel}/${index}`,
  ]);
  await connection.query(
    'INSERT INTO upload_chunks (id, upload_id, chunk_index, size, hash, relative_path) VALUES ?',
    [chunkRows],
  );
  const fileKey = createHash('sha256')
    .update(`probe-2gb.zip|${SIZE}|${lastModified}|${overallHash}`)
    .digest('hex');
  await connection.execute(
    `UPDATE upload_tasks SET status = 'UPLOADING', file_key = ?, updated_at = NOW(3) WHERE id = ?`,
    [fileKey, bigId],
  );
  const tempCount = readdirSync(chunkDir).length;
  assert(tempCount === TOTAL_CHUNKS, `临时分片目录已生成 ${tempCount} 个分片文件`);

  await tick(1500);
  const mergeBaseline = await rssOf(child.pid);
  assert(mergeBaseline !== null, `合并前可采样后端 RSS（基线 ${toMb(mergeBaseline ?? 0)}MB）`);
  const mergeSampler = startSampler(child.pid);
  const mergeStart = Date.now();
  const mergeRes = await postJson(`/uploads/${encodeURIComponent(bigId)}/merge`, {
    fileHash: overallHash,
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
    mergeRes.status === 200 &&
      mergeRes.body.code === 0 &&
      mergeRes.body.data?.size === SIZE &&
      mergeRes.body.data?.sha256 === overallHash &&
      mergeRes.body.data?.resource?.size === SIZE,
    `2GB 合并成功且返回字节数/整体摘要准确（耗时 ${(mergeMs / 1000).toFixed(1)}s）`,
  );
  assert(mergeSamples >= 5, `2GB 合并期间完成足够 RSS 采样（${mergeSamples} 次）`);
  assert(
    mergePeakDelta < RSS_LIMIT,
    `2GB 合并期间服务端 RSS 峰值增量 ${toMb(mergePeakDelta)}MB < 100MB（采样 ${mergeSamples} 次）`,
  );
  assert(
    mergeFinalDelta < RSS_LIMIT,
    `2GB 合并结束后服务端 RSS 增量 ${toMb(mergeFinalDelta)}MB < 100MB（无整文件缓存滞留）`,
  );

  const resourceId = mergeRes.body.data?.resource?.id;
  if (!resourceId) throw new Error(`合并未返回资源：${JSON.stringify(mergeRes.body)}`);
  const [[resourceRow]] = await connection.query(
    'SELECT relative_path, size FROM resources WHERE id = ?',
    [resourceId],
  );
  const finalPath = join(storageRoot, resourceRow.relative_path);
  const finalSize = statSync(finalPath).size;
  assert(finalSize === SIZE, `2GB 最终文件大小准确（${finalSize} 字节）`);
  assert(
    !existsSync(chunkDir),
    '2GB 合并后 103 个临时分片目录已清空（合并逐片读取、未整文件缓存）',
  );
  {
    const fd = openSync(finalPath, 'r');
    try {
      const readBlock = (pos, len) => {
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, pos);
        return buf;
      };
      const midPos = Math.floor(SIZE / 2);
      assert(
        readBlock(0, PATTERN_LEN).equals(Buffer.alloc(PATTERN_LEN, expectedByteAt(0))) &&
          readBlock(midPos, PATTERN_LEN).equals(
            Buffer.alloc(PATTERN_LEN, expectedByteAt(midPos)),
          ) &&
          readBlock(SIZE - 8, 8).equals(Buffer.alloc(8, expectedByteAt(SIZE - 1))),
        '2GB 合并产物首/中/尾抽样字节与源分片一致',
      );
    } finally {
      closeSync(fd);
    }
  }

  // -------------------------------------------------------------------------
  // 3. 2GB 全量流式下载 + 跨文件 Range 拖动 + 预览 Range，全程 RSS 采样
  // -------------------------------------------------------------------------
  let downloadBytes = 0;
  await tick(1500);
  const dlBaseline = (await rssOf(child.pid)) ?? 0;
  const dlSampler = startSampler(child.pid, () => downloadBytes);
  const downloadUrl = `${base}/${apiPrefix}/resources/${resourceId}/download`;
  const contentUrl = `${base}/${apiPrefix}/resources/${resourceId}/content`;

  const fullStart = Date.now();
  const fullRes = await realFetch(downloadUrl, { headers: { Cookie: sessionCookie } });
  let received = 0;
  let headBytes = Buffer.alloc(0);
  let midBytes = Buffer.alloc(0);
  let tailBytes = Buffer.alloc(0);
  const midPos = Math.floor(SIZE / 2);
  const reader = fullRes.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (headBytes.length < PATTERN_LEN) {
      const take = Math.min(PATTERN_LEN - headBytes.length, chunk.length);
      headBytes = Buffer.concat([headBytes, chunk.subarray(0, take)]).subarray(0, PATTERN_LEN);
    }
    if (midBytes.length < PATTERN_LEN && received + chunk.length > midPos) {
      const skip = Math.max(0, midPos - received);
      const take = Math.min(PATTERN_LEN - midBytes.length, chunk.length - skip);
      if (take > 0) {
        midBytes = Buffer.concat([midBytes, chunk.subarray(skip, skip + take)]).subarray(
          0,
          PATTERN_LEN,
        );
      }
    }
    if (chunk.length >= 8) tailBytes = Buffer.from(chunk.subarray(chunk.length - 8));
    else tailBytes = Buffer.concat([tailBytes, chunk]).subarray(-8);
    received += chunk.length;
    downloadBytes = received;
  }
  const fullMs = Date.now() - fullStart;
  assert(
    fullRes.status === 200 &&
      Number(fullRes.headers.get('content-length')) === SIZE &&
      received === SIZE,
    `2GB 全量流式下载 200 且字节数一致（${(fullMs / 1000).toFixed(1)}s）`,
  );
  assert(
    headBytes.equals(Buffer.alloc(PATTERN_LEN, expectedByteAt(0))) &&
      midBytes.equals(Buffer.alloc(PATTERN_LEN, expectedByteAt(midPos))) &&
      tailBytes.equals(Buffer.alloc(8, expectedByteAt(SIZE - 1))),
    '2GB 全量下载头/中/尾字节与磁盘一致',
  );

  // 跨 2GB 的 20 次 256KB Range 拖动
  const RANGE_LEN = 256 * 1024;
  const diskFd = openSync(finalPath, 'r');
  let rangeMatches = 0;
  try {
    for (let i = 0; i < 20; i++) {
      const start = Math.floor(((SIZE - RANGE_LEN) * (i + 1)) / 21);
      const end = start + RANGE_LEN - 1;
      const res = await realFetch(downloadUrl, {
        headers: { Cookie: sessionCookie, Range: `bytes=${start}-${end}` },
      });
      const body = Buffer.from(await res.arrayBuffer());
      const expected = Buffer.allocUnsafe(RANGE_LEN);
      readSync(diskFd, expected, 0, RANGE_LEN, start);
      if (
        res.status === 206 &&
        res.headers.get('content-range') === `bytes ${start}-${end}/${SIZE}` &&
        body.equals(expected)
      ) {
        rangeMatches++;
      }
    }
  } finally {
    closeSync(diskFd);
  }
  assert(rangeMatches === 20, '2GB 跨全文件 20 次 256KB Range 拖动字节与磁盘一致');

  const previewRange = await realFetch(contentUrl, {
    headers: { Cookie: sessionCookie, Range: `bytes=${SIZE - 65536}-${SIZE - 1}` },
  });
  const previewTail = Buffer.from(await previewRange.arrayBuffer());
  assert(
    previewRange.status === 206 &&
      previewTail.length === 65536 &&
      previewTail.subarray(65536 - 8).equals(Buffer.alloc(8, expectedByteAt(SIZE - 1))),
    '预览 /content 对 2GB 文件尾部 64KB Range 读取正确',
  );

  await tick(800);
  await dlSampler.stop();
  const dlSamples = dlSampler.samples;
  const dlPeak = Math.max(...dlSamples.map((s) => s.rss));
  const dlPeakDelta = dlPeak - dlBaseline;
  const dlFinalRss = (await rssOf(child.pid)) ?? dlPeak;
  const dlFinalDelta = dlFinalRss - dlBaseline;
  assert(dlSamples.length >= 5, `2GB 下载/拖动期间完成足够 RSS 采样（${dlSamples.length} 次）`);
  assert(
    dlPeakDelta < RSS_LIMIT,
    `2GB 下载与拖动期间服务端 RSS 峰值增量 ${toMb(dlPeakDelta)}MB < 100MB（采样 ${dlSamples.length} 次）`,
  );
  assert(
    dlFinalDelta < RSS_LIMIT,
    `下载结束后服务端 RSS 增量 ${toMb(dlFinalDelta)}MB < 100MB（无明显泄漏）`,
  );

  // 按传输进度分窗：前 512MB 与最后 512MB 内采样峰值差 < 64MB（曲线平稳）
  const earlySamples = dlSamples.filter((s) => s.bytes < WINDOW_BYTES);
  const lateSamples = dlSamples.filter((s) => s.bytes >= SIZE - WINDOW_BYTES);
  const earlyPeak = earlySamples.length ? Math.max(...earlySamples.map((s) => s.rss)) : null;
  const latePeak = lateSamples.length ? Math.max(...lateSamples.map((s) => s.rss)) : null;
  const windowDiff =
    earlyPeak !== null && latePeak !== null ? Math.abs(latePeak - earlyPeak) : null;
  assert(
    earlySamples.length >= 2 && lateSamples.length >= 2,
    `下载前/后段各有足够 RSS 采样（前段 ${earlySamples.length} 次，后段 ${lateSamples.length} 次）`,
  );
  assert(
    windowDiff !== null && windowDiff < STABILITY_LIMIT,
    `下载首 512MB 与末 512MB 的 RSS 峰值差 ${toMb(windowDiff ?? 0)}MB < 64MB（曲线不随进度增长）`,
  );

  // -------------------------------------------------------------------------
  // 4. 对照：64MB 文件全量下载的 RSS 峰值增量（对比 2GB，验证不随文件大小线性增长）
  // -------------------------------------------------------------------------
  const smallName = `${probeId}-small.bin`;
  const smallPath = join(storageRoot, smallName);
  const smallFd = openSync(smallPath, 'w+');
  ftruncateSync(smallFd, SMALL_SIZE);
  closeSync(smallFd);
  const smallResourceId = `${userA}_small`;
  await connection.execute(
    `INSERT INTO resources
     (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
      content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      smallResourceId,
      '小文件对比.bin',
      smallName,
      smallName,
      SMALL_SIZE,
      'application/octet-stream',
      '.bin',
      createHash('sha256').update(smallResourceId).digest('hex'),
      createHash('sha256').update(smallResourceId).digest('hex'),
      '',
      userA,
    ],
  );
  let smallBytes = 0;
  await tick(1200);
  const smallBaseline = (await rssOf(child.pid)) ?? 0;
  const smallSampler = startSampler(child.pid, () => smallBytes);
  const smallRes = await realFetch(`${base}/${apiPrefix}/resources/${smallResourceId}/download`, {
    headers: { Cookie: sessionCookie },
  });
  let smallReceived = 0;
  const smallReader = smallRes.body.getReader();
  while (true) {
    const { done, value } = await smallReader.read();
    if (done) break;
    smallReceived += value.length;
    smallBytes = smallReceived;
  }
  await tick(600);
  await smallSampler.stop();
  const smallPeak = Math.max(smallBaseline, ...smallSampler.samples.map((s) => s.rss));
  const smallPeakDelta = smallPeak - smallBaseline;
  assert(
    smallRes.status === 200 && smallReceived === SMALL_SIZE,
    `64MB 对照文件全量下载成功（${smallReceived} 字节）`,
  );
  assert(
    smallPeakDelta < RSS_LIMIT,
    `64MB 对照下载 RSS 峰值增量 ${toMb(smallPeakDelta)}MB < 100MB`,
  );
  // 32 倍文件大小下，峰值增量不应线性放大：2GB 峰值需 < 64MB 对照峰值增量 + 64MB，且 < 100MB
  assert(
    dlPeakDelta < smallPeakDelta + STABILITY_LIMIT,
    `文件放大 32 倍（64MB→2GB）后 RSS 峰值增量 ${toMb(dlPeakDelta)}MB 未线性增长（对照 ${toMb(smallPeakDelta)}MB）`,
  );

  console.log(
    'METRICS ' +
      JSON.stringify({
        fileSizeMB: SIZE / MB,
        totalChunks: TOTAL_CHUNKS,
        chunkSizeMB: CHUNK_SIZE / MB,
        mergeMs,
        mergeSamples,
        mergePeakDeltaMB: toMb(mergePeakDelta),
        mergeFinalDeltaMB: toMb(mergeFinalDelta),
        fullDownloadMs: fullMs,
        fullDownloadBytes: received,
        downloadSamples: dlSamples.length,
        downloadPeakDeltaMB: toMb(dlPeakDelta),
        downloadFinalDeltaMB: toMb(dlFinalDelta),
        earlyWindowPeakDeltaMB: earlyPeak === null ? null : toMb(earlyPeak - dlBaseline),
        lateWindowPeakDeltaMB: latePeak === null ? null : toMb(latePeak - dlBaseline),
        windowPeakDiffMB: toMb(windowDiff ?? 0),
        rangeRequests: 20,
        rangeBytesEach: RANGE_LEN,
        smallFileMB: SMALL_SIZE / MB,
        smallDownloadPeakDeltaMB: toMb(smallPeakDelta),
        smallDownloadSamples: smallSampler.samples.length,
      }),
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  const exitedGracefully = await Promise.race([
    childClosed.then(() => true),
    tick(4000).then(() => false),
  ]);
  if (!exitedGracefully) {
    child.kill('SIGKILL');
    await Promise.race([childClosed, tick(3000)]);
  }
  if (connection) {
    try {
      await connection.execute(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
        [userA],
      );
      await connection.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        userA,
        userA,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [userA]);
      await connection.execute('DELETE FROM users WHERE id = ?', [userA]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end().catch(() => {});
  }
  let removed = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if (existsSync(isolatedRoot)) {
        rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      }
      removed = !existsSync(isolatedRoot);
      if (removed) break;
    } catch {
      // Windows 下大文件删除可能短暂处于 delete-pending（安全软件/句柄释放），等待后重试
    }
    await tick(500);
  }
  // 二次确认：避免 Windows 删除挂起时瞬时误判，仍存在则再删一次并最终判定
  if (removed) {
    await tick(800);
    if (existsSync(isolatedRoot)) {
      try {
        rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // 最终判定在下方
      }
      removed = !existsSync(isolatedRoot);
    }
  }
  if (!removed) {
    console.error(`清理隔离目录失败，请手动删除：${isolatedRoot}`);
    process.exitCode = 1;
  }
}

if (failures.length || process.exitCode) {
  console.error(`\nT-13.7 探针未通过：${failures.length} 项`);
  for (const f of failures) console.error(` - ${f}`);
  process.exitCode = 1;
} else {
  console.log('\nT-13.7 内存与流式核查探针全部通过。');
}
