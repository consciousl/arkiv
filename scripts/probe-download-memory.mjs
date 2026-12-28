#!/usr/bin/env node
/**
 * T-10.3 内存与流式行为验证（FR-44 / §6.3 下载/合并流式）
 *
 * 启动真实后端（3161），以 2GB 稀疏文件验证：
 * 1. 全量 2GB 下载（200）：边流式消费边采样后端进程 RSS，峰值增量 < 100MB
 * 2. 跨 2GB 的 20 次 256KB Range 拖动（206）：字节与磁盘一致，RSS 平稳
 * 3. 预览 /content 对 2GB 文件按 Range 读取，内存与文件大小无关
 * 4. 下载/预览/存储适配层静态核查：无整文件读入 Buffer 路径
 * 输出 METRICS 供 docs/reports/download-memory-T10.3.md 记录；探针数据自动清理。
 *
 * 用法：`node scripts/probe-download-memory.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  name: process.env.DB_NAME || dbDefaults.name,
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3161;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_dlmem_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-download-memory-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const SIZE = 2 * 1024 * 1024 * 1024;
const HEADER = Buffer.from('ARKIV_2GB_STREAMING_TEST_HEADER_2026');
const FOOTER = Buffer.from('ARKIV_2GB_STREAMING_TEST_FOOTER_2026');
const resourceId = `${userA}_big`;
const storedName = `${suffix}-big.bin`;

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
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/** 读取后端子进程工作集（Windows PowerShell / Linux procfs） */
async function serverRssBytes() {
  if (!child.pid) return null;
  try {
    const statusPath = `/proc/${child.pid}/status`;
    if (existsSync(statusPath)) {
      const match = readFileSync(statusPath, 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (match) return Number(match[1]) * 1024;
    }
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${child.pid}).WorkingSet64`],
      { timeout: 8000 },
    );
    const value = Number(stdout.trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
function diskSlice(fd, start, length) {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    offset += readSync(fd, buf, offset, length - offset, start + offset);
  }
  return buf;
}

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
// 稀疏文件：仅设置长度并写入头尾，避免 2GB 实际落盘
const filePath = join(storageRoot, storedName);
const fileFd = openSync(filePath, 'w+');
ftruncateSync(fileFd, SIZE);
writeSync(fileFd, HEADER, 0, HEADER.length, 0);
writeSync(fileFd, FOOTER, 0, FOOTER.length, SIZE - FOOTER.length);
const placeholderHash = createHash('sha256').update(`${suffix}-2gb`).digest('hex');

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

let connection;
let sampling = false;
let samplerPromise = Promise.resolve();
const rssSamples = [];
const startSampling = () => {
  sampling = true;
  samplerPromise = (async () => {
    while (sampling) {
      const value = await serverRssBytes();
      if (value !== null) rssSamples.push(value);
      await tick(400);
    }
  })();
};

try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, passwordHash],
  );
  await connection.execute(
    `INSERT INTO resources
     (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
      content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      resourceId,
      '2GB大文件.bin',
      storedName,
      storedName,
      SIZE,
      'application/octet-stream',
      '.bin',
      createHash('sha256').update(resourceId).digest('hex'),
      placeholderHash,
      '',
      userA,
    ],
  );

  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const health = await realFetch(`${base}/health`);
      if (health.ok) break;
    } catch {
      // 启动中
    }
    await tick(100);
  }
  const csrfInit = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfInit.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfInit.headers.get('set-cookie')?.split(';')[0] ?? '';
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
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  const downloadUrl = `${base}/${apiPrefix}/resources/${resourceId}/download`;
  const contentUrl = `${base}/${apiPrefix}/resources/${resourceId}/content`;

  const baseline = await serverRssBytes();
  assert(
    baseline !== null,
    `后端进程 RSS 可采样（基线 ${Math.round((baseline ?? 0) / 1024 / 1024)}MB）`,
  );
  startSampling();

  // 1. 全量 2GB 流式下载，探针仅消费不缓冲
  const fullStart = Date.now();
  const fullRes = await realFetch(downloadUrl, { headers: { Cookie: sessionCookie } });
  let received = 0;
  let firstBytes = Buffer.alloc(0);
  let lastBytes = Buffer.alloc(0);
  const reader = fullRes.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (firstBytes.length < HEADER.length) {
      firstBytes = Buffer.concat([firstBytes, value]).subarray(0, HEADER.length);
    }
    const tailPart = value.subarray(Math.max(0, value.length - FOOTER.length));
    lastBytes = Buffer.concat([lastBytes, tailPart]).subarray(-FOOTER.length);
  }
  const fullMs = Date.now() - fullStart;
  assert(
    fullRes.status === 200 &&
      Number(fullRes.headers.get('content-length')) === SIZE &&
      received === SIZE,
    `2GB 全量流式下载 200 且字节数一致（${Math.round(fullMs / 1000)}s）`,
  );
  assert(firstBytes.equals(HEADER) && lastBytes.equals(FOOTER), '2GB 全量下载头尾字节正确');

  // 2. 跨 2GB 的 20 次 256KB Range 拖动
  const RANGE_LEN = 256 * 1024;
  let rangeMatches = 0;
  for (let i = 0; i < 20; i++) {
    const start = Math.floor(((SIZE - RANGE_LEN) * (i + 1)) / 21);
    const end = start + RANGE_LEN - 1;
    const res = await realFetch(downloadUrl, {
      headers: { Cookie: sessionCookie, Range: `bytes=${start}-${end}` },
    });
    const chunk = Buffer.from(await res.arrayBuffer());
    if (
      res.status === 206 &&
      res.headers.get('content-range') === `bytes ${start}-${end}/${SIZE}` &&
      chunk.equals(diskSlice(fileFd, start, RANGE_LEN))
    ) {
      rangeMatches++;
    }
  }
  assert(rangeMatches === 20, '2GB 跨全文件 20 次 256KB Range 拖动字节与磁盘一致');

  // 3. 预览接口对同一 2GB 文件按 Range 读取
  const previewRange = await realFetch(contentUrl, {
    headers: { Cookie: sessionCookie, Range: `bytes=${SIZE - 65536}-${SIZE - 1}` },
  });
  const previewTail = Buffer.from(await previewRange.arrayBuffer());
  assert(
    previewRange.status === 206 &&
      previewTail.length === 65536 &&
      previewTail.subarray(65536 - FOOTER.length).equals(FOOTER),
    '预览 /content 对 2GB 文件尾部 64KB Range 读取正确',
  );

  await tick(600);
  sampling = false;
  await samplerPromise;
  const peak = rssSamples.length > 0 ? Math.max(...rssSamples) : null;
  const finalRss = await serverRssBytes();
  const peakDelta = baseline !== null && peak !== null ? peak - baseline : null;
  const finalDelta = baseline !== null && finalRss !== null ? finalRss - baseline : null;
  const limit = 100 * 1024 * 1024;
  assert(rssSamples.length >= 5, `2GB 下载期间完成足够 RSS 采样（${rssSamples.length} 次）`);
  assert(
    peakDelta !== null && peakDelta < limit,
    `2GB 下载与拖动期间后端 RSS 峰值增量 ${Math.round((peakDelta ?? 0) / 1024 / 1024)}MB < 100MB（采样 ${rssSamples.length} 次）`,
  );
  assert(
    finalDelta !== null && finalDelta < limit,
    `请求结束后后端 RSS 回落增量 ${Math.round((finalDelta ?? 0) / 1024 / 1024)}MB < 100MB，无明显泄漏`,
  );

  // 4. 静态核查无整文件读入路径
  const sources = [
    'apps/server/src/modules/download/download.service.ts',
    'apps/server/src/modules/preview/preview.service.ts',
    'apps/server/src/storage/local-storage.adapter.ts',
  ].map((rel) => readFileSync(join(ROOT, rel), 'utf8'));
  assert(
    sources.every((code) => !/\b(?:readFileSync|readFile)\s*\(/.test(code)),
    '下载/预览/存储适配层均无整文件读入 Buffer 路径',
  );

  console.log(
    'METRICS ' +
      JSON.stringify({
        fileSizeMB: 2048,
        fullDownloadMs: fullMs,
        fullDownloadBytes: received,
        rangeRequests: 20,
        rangeBytesEach: RANGE_LEN,
        rssBaselineMB: Math.round(((baseline ?? 0) / 1024 / 1024) * 10) / 10,
        rssPeakDeltaMB: peakDelta === null ? null : Math.round((peakDelta / 1024 / 1024) * 10) / 10,
        rssFinalDeltaMB: Math.round(((finalDelta ?? 0) / 1024 / 1024) * 10) / 10,
        samples: rssSamples.length,
      }),
  );
} catch (err) {
  sampling = false;
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  sampling = false;
  closeSync(fileFd);
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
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
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-10.3 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-10.3 探针全部通过（FR-44 / §6.3）');
}
