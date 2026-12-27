#!/usr/bin/env node
/**
 * T-7.11 上传中断不产生脏数据探针（§5.3 第 11 行 / §6.4）
 *
 * 真实后端（3140）+ MySQL + 独立存储/临时根目录，覆盖：
 * 1. 直传中途断开：无资源记录、无最终文件、无 .part 残留，巡检脚本干净
 * 2. 分片上传中途断开：已收分片保留可续传、中断分片无登记无文件无 .part，未合并前不写 resources
 * 3. 合并中断（模拟进程崩溃残留 MERGING 与半截最终文件）：重启恢复回退 UPLOADING 并清理半截文件，
 *    不产生资源记录；后续补传分片合并成功
 * 4. 取消进行中任务：任务与临时目录清理干净，不影响已有资源
 * 每个阶段后调用 `scripts/check-consistency.mjs --json` 校验「记录数 / 最终文件数 / 临时分片数」一致
 *
 * 用法：`node scripts/probe-no-dirty-data.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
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
const port = 3140;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_dirty_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-dirty-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-dirty-temp-${probeId}`);
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const BIG_SIZE = 21 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000011000;

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function computeFileKey(name, size, lastModified, contentHash) {
  return sha256Hex(`${name.trim().toLowerCase()}|${size}|${lastModified}|${contentHash}`);
}
function makeBigContent(tag) {
  const buffer = Buffer.alloc(BIG_SIZE);
  for (let offset = 0; offset < BIG_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}
function listDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function runConsistency() {
  const result = spawnSync(
    process.execPath,
    [join(ROOT, 'scripts', 'check-consistency.mjs'), '--json'],
    {
      cwd: ROOT,
      env: { ...process.env, STORAGE_ROOT: storageRoot, STORAGE_TEMP_DIR: tempRoot },
      encoding: 'utf8',
    },
  );
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }
  return { status: result.status, report, stderr: result.stderr ?? '' };
}

let conn;
let child = null;
function spawnServer() {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      RATE_LIMIT_LOGIN_MAX: '200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
}
async function waitHealthy() {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await tick(250);
  }
  throw new Error('后端未在预期时间内就绪');
}
function killServer() {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGKILL');
  child = null;
}

/** 发送声明完整长度的 HTTP 请求，写入部分字节后强制断开连接，模拟上传中途中断 */
function abortMidway(path, headers, partial) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
      res.resume();
      done();
    });
    req.on('error', done);
    req.write(partial, () => {
      setTimeout(() => {
        req.destroy();
        done();
      }, 80);
    });
  });
}

let conn_for_cleanup = null;
try {
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });
  conn = await mysql.createConnection(db);
  conn_for_cleanup = conn;
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );
  spawnServer();
  await waitHealthy();

  async function login() {
    const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
    const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
    const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: csrfCookie,
        Origin: base,
      },
      body: JSON.stringify({ username, password }),
    });
    const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    const part = setCookie.split(';')[0];
    const sessionCookie = part.startsWith(`${sessionName}=`)
      ? part
      : `${sessionName}=${encodeURIComponent(part.slice(part.indexOf('=') + 1))}`;
    return { csrfToken, cookie: `${sessionCookie}; ${csrfCookie}` };
  }
  const auth = await login();

  async function postJson(path, body) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: auth.cookie,
        'X-CSRF-Token': auth.csrfToken,
        Origin: base,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  async function getProgress(uploadId) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/progress`,
      { headers: { Cookie: auth.cookie } },
    );
    return { status: res.status, body: await res.json() };
  }
  async function uploadChunk(uploadId, index, data) {
    const res = await realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=${index}&hash=${sha256Hex(data)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: auth.cookie,
          'X-CSRF-Token': auth.csrfToken,
          Origin: base,
        },
        body: data,
      },
    );
    return { status: res.status, body: await res.json() };
  }
  async function resourceCount() {
    const [rows] = await conn.execute('SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?', [
      username,
    ]);
    return Number(rows[0].n);
  }
  async function assertConsistencyClean(label, expected) {
    const res = runConsistency();
    const report = res.report;
    const counts = report?.counts ?? {};
    const ok =
      res.status === 0 &&
      report !== null &&
      report.anomalies.length === 0 &&
      Object.entries(expected ?? {}).every(([key, value]) => counts[key] === value);
    assert(
      ok,
      `${label}：一致性巡检无异常${ok ? '' : `（status=${res.status}, anomalies=${JSON.stringify(report?.anomalies?.slice(0, 3))}, counts=${JSON.stringify(counts)}）`}`,
    );
    return report;
  }

  // 0. 基线
  assert(
    (await resourceCount()) === 0 && listFiles(storageRoot).length === 0,
    '基线：无资源记录与最终文件',
  );
  await assertConsistencyClean('基线', {
    resourceRecords: 0,
    finalFilesOnDisk: 0,
    uploadTasks: 0,
    chunkRegistrations: 0,
    diskChunkFiles: 0,
  });

  // ============ 场景 1：直传中途断开 ============
  const boundary = `----probeDirty${probeId}`;
  const pdfBytes = Buffer.alloc(3 * MB);
  pdfBytes.write('%PDF-1.4\n% T-7.11 direct abort\n', 0, 'utf8');
  const directHead = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="T-7.11-abort.pdf"\r\n` +
      'Content-Type: application/pdf\r\n\r\n',
  );
  const directTail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const directTotal = directHead.length + pdfBytes.length + directTail.length;
  await abortMidway(
    `/${apiPrefix}/uploads/direct`,
    {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(directTotal),
      Cookie: auth.cookie,
      'X-CSRF-Token': auth.csrfToken,
      Origin: base,
    },
    Buffer.concat([directHead, pdfBytes.subarray(0, 512 * 1024)]),
  );
  await tick(700);
  assert(
    (await resourceCount()) === 0 &&
      listFiles(storageRoot).length === 0 &&
      listFiles(join(storageRoot, 'direct')).length === 0 &&
      listDirs(tempRoot).length === 0,
    '场景 1：直传中途断开后无资源记录、无最终文件、无 .part 残留',
  );
  await assertConsistencyClean('场景 1 后巡检', {
    resourceRecords: 0,
    finalFilesOnDisk: 0,
    directPartFiles: 0,
  });

  // ============ 场景 2：分片上传中断 → 崩溃恢复 → 完成合并 ============
  const bigContent = makeBigContent('T7.11TAG');
  const chunkHashes = [];
  for (let index = 0; index < TOTAL_CHUNKS; index++) {
    const start = index * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, BIG_SIZE);
    chunkHashes.push(sha256Hex(bigContent.subarray(start, end)));
  }
  const overallHash = sha256Hex(bigContent);
  const fileName = 'T-7.11-dirty.pdf';
  const fileKey = computeFileKey(fileName, BIG_SIZE, LAST_MODIFIED, overallHash);
  const init = await postJson('/uploads/init', {
    fileKey,
    name: fileName,
    size: BIG_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  });
  const uploadId = init.body.data?.uploadId;
  assert(
    init.body.code === 0 && typeof uploadId === 'string' && uploadId.length > 0,
    '场景 2：分片初始化成功创建任务',
  );
  assert(
    (await resourceCount()) === 0 && listFiles(storageRoot).length === 0,
    '场景 2：初始化后未合并前不写 resources、无最终文件',
  );
  await assertConsistencyClean('场景 2 初始化后巡检', {
    resourceRecords: 0,
    uploadTasks: 1,
    activeTasks: 1,
    chunkRegistrations: 0,
    diskChunkFiles: 0,
  });

  // 2.1 正常上传分片 0、1
  const chunk0 = bigContent.subarray(0, CHUNK_SIZE);
  const chunk1 = bigContent.subarray(CHUNK_SIZE, 2 * CHUNK_SIZE);
  const chunk2 = bigContent.subarray(2 * CHUNK_SIZE, 3 * CHUNK_SIZE);
  const up0 = await uploadChunk(uploadId, 0, chunk0);
  const up1 = await uploadChunk(uploadId, 1, chunk1);
  assert(up0.body.code === 0 && up1.body.code === 0, '场景 2：分片 0、1 上传成功');
  assert(
    (await resourceCount()) === 0 &&
      listFiles(storageRoot).length === 0 &&
      JSON.stringify(listFiles(join(tempRoot, uploadId))) === JSON.stringify(['0', '1']),
    '场景 2：已传 2 片时仍无资源记录与最终文件（列表不可见），临时分片可追踪',
  );
  await assertConsistencyClean('场景 2 正常传 2 片后巡检', {
    resourceRecords: 0,
    uploadTasks: 1,
    activeTasks: 1,
    chunkRegistrations: 2,
    diskChunkFiles: 2,
    orphanFinalFiles: 0,
  });

  // 2.2 分片 2 上传中途断开
  await abortMidway(
    `/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=2&hash=${chunkHashes[2]}`,
    {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(chunk2.length),
      Cookie: auth.cookie,
      'X-CSRF-Token': auth.csrfToken,
      Origin: base,
    },
    chunk2.subarray(0, 256 * 1024),
  );
  await tick(700);
  const progressAfterAbort = await getProgress(uploadId);
  const [chunkRows] = await conn.execute(
    'SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  assert(
    JSON.stringify(chunkRows.map((row) => Number(row.chunk_index))) === JSON.stringify([0, 1]) &&
      JSON.stringify(progressAfterAbort.body.data?.uploadedChunkIndexes) ===
        JSON.stringify([0, 1]) &&
      JSON.stringify(listFiles(join(tempRoot, uploadId))) === JSON.stringify(['0', '1']) &&
      (await resourceCount()) === 0 &&
      listFiles(storageRoot).length === 0,
    '场景 2：分片 2 中途断开后仅保留已收 [0,1]，无半截文件/无登记，仍不可见（resources 为 0）',
  );
  await assertConsistencyClean('场景 2 中断分片后巡检', {
    resourceRecords: 0,
    uploadTasks: 1,
    chunkRegistrations: 2,
    diskChunkFiles: 2,
    chunkPartFiles: 0,
  });

  // 2.3 模拟合并中途进程崩溃：MERGING 残留 + 半截最终文件 → 重启自动恢复
  const [taskRows] = await conn.execute(
    'SELECT relative_target_path FROM upload_tasks WHERE id = ?',
    [uploadId],
  );
  const targetPath = String(taskRows[0].relative_target_path);
  killServer();
  await tick(2400);
  await conn.execute("UPDATE upload_tasks SET status = 'MERGING', lock_at = NOW(3) WHERE id = ?", [
    uploadId,
  ]);
  writeFileSync(join(storageRoot, targetPath), Buffer.alloc(2 * MB, 0x5a));
  spawnServer();
  await waitHealthy();
  await tick(400);
  const [recoveredRows] = await conn.execute(
    'SELECT status, lock_at FROM upload_tasks WHERE id = ?',
    [uploadId],
  );
  assert(
    recoveredRows[0].status === 'UPLOADING' &&
      recoveredRows[0].lock_at === null &&
      !existsSync(join(storageRoot, targetPath)) &&
      (await resourceCount()) === 0 &&
      JSON.stringify(listFiles(join(tempRoot, uploadId))) === JSON.stringify(['0', '1']),
    '场景 2：合并崩溃重启后回退 UPLOADING、清理半截最终文件、分片保留可续传且无资源记录',
  );
  await assertConsistencyClean('场景 2 恢复后巡检', {
    resourceRecords: 0,
    finalFilesOnDisk: 0,
    orphanFinalFiles: 0,
    uploadTasks: 1,
    activeTasks: 1,
    chunkRegistrations: 2,
    diskChunkFiles: 2,
  });

  // 2.4 补传分片 2、3、4（合并前仍无资源记录）
  const chunk3 = bigContent.subarray(3 * CHUNK_SIZE, 4 * CHUNK_SIZE);
  const chunk4 = bigContent.subarray(4 * CHUNK_SIZE, BIG_SIZE);
  const up2 = await uploadChunk(uploadId, 2, chunk2);
  const up3 = await uploadChunk(uploadId, 3, chunk3);
  const up4 = await uploadChunk(uploadId, 4, chunk4);
  assert(
    up2.body.code === 0 && up3.body.code === 0 && up4.body.code === 0,
    '场景 2：补传分片 2、3、4 成功',
  );
  assert(
    (await resourceCount()) === 0 && listFiles(storageRoot).length === 0,
    '场景 2：全部分片到齐但未合并前仍不写 resources、无最终文件',
  );
  await assertConsistencyClean('场景 2 分片齐全后巡检', {
    resourceRecords: 0,
    uploadTasks: 1,
    chunkRegistrations: 5,
    diskChunkFiles: 5,
  });

  // 2.5 合并完成：资源与文件一一对应，临时分片清空
  const merged = await postJson(`/uploads/${encodeURIComponent(uploadId)}/merge`, {
    fileHash: overallHash,
    remark: 'T-7.11 巡检',
  });
  const resource = merged.body.data?.resource;
  const storedName = resource?.storedName;
  const finalPath = storedName ? join(storageRoot, storedName) : '';
  assert(
    merged.body.code === 0 &&
      typeof storedName === 'string' &&
      existsSync(finalPath) &&
      readFileSync(finalPath).length === BIG_SIZE &&
      sha256Hex(readFileSync(finalPath)) === overallHash,
    '场景 2：合并成功后生成资源记录且最终文件字节与摘要一致',
  );
  assert(
    (await resourceCount()) === 1 &&
      JSON.stringify(listFiles(storageRoot)) === JSON.stringify([storedName]) &&
      !existsSync(join(tempRoot, uploadId)) &&
      listFiles(tempRoot).length === 0,
    '场景 2：合并后临时目录已清理，磁盘仅 1 个最终文件',
  );
  await assertConsistencyClean('场景 2 合并完成后巡检', {
    resourceRecords: 1,
    finalFilesOnDisk: 1,
    orphanFinalFiles: 0,
    missingFinalFiles: 0,
    uploadTasks: 1,
    chunkRegistrations: 0,
    diskChunkFiles: 0,
    terminalTaskResiduals: 0,
  });

  // ============ 场景 3：取消进行中的分片任务 ============
  const fileName2 = 'T-7.11-cancel.pdf';
  const fileKey2 = computeFileKey(fileName2, BIG_SIZE, LAST_MODIFIED + 1, overallHash);
  const init2 = await postJson('/uploads/init', {
    fileKey: fileKey2,
    name: fileName2,
    size: BIG_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED + 1,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  });
  const uploadId2 = init2.body.data?.uploadId;
  assert(init2.body.code === 0, '场景 3：创建第二个分片任务');
  const up20 = await uploadChunk(uploadId2, 0, chunk0);
  assert(
    up20.body.code === 0 && existsSync(join(tempRoot, uploadId2)),
    '场景 3：上传分片 0 后临时目录存在',
  );
  const cancelled = await postJson(`/uploads/${encodeURIComponent(uploadId2)}/cancel`, {});
  const [task2Rows] = await conn.execute('SELECT COUNT(*) AS n FROM upload_tasks WHERE id = ?', [
    uploadId2,
  ]);
  const [chunk2Rows] = await conn.execute(
    'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ?',
    [uploadId2],
  );
  assert(
    cancelled.body.code === 0 &&
      Number(task2Rows[0].n) === 0 &&
      Number(chunk2Rows[0].n) === 0 &&
      !existsSync(join(tempRoot, uploadId2)) &&
      listFiles(tempRoot).length === 0 &&
      (await resourceCount()) === 1 &&
      JSON.stringify(listFiles(storageRoot)) === JSON.stringify([storedName]),
    '场景 3：取消后任务与分片登记删除、临时目录清理、不影响已有资源与最终文件',
  );
  await assertConsistencyClean('场景 3 取消后巡检', {
    resourceRecords: 1,
    finalFilesOnDisk: 1,
    orphanFinalFiles: 0,
    chunkRegistrations: 0,
    diskChunkFiles: 0,
    terminalTaskResiduals: 0,
  });

  if (failures.length) {
    console.error(`T-7.11 上传中断不产生脏数据探针未通过：${failures.length} 项`);
    for (const label of failures) console.error(`  - ${label}`);
    process.exitCode = 1;
  } else {
    console.log('T-7.11 上传中断不产生脏数据探针全部通过（§5.3 第 11 行 / §6.4）。');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  killServer();
  if (conn_for_cleanup) {
    try {
      await conn_for_cleanup.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await conn_for_cleanup.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [username]);
      await conn_for_cleanup.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await conn_for_cleanup.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await conn_for_cleanup.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await conn_for_cleanup.end().catch(() => {});
  }
  try {
    rmSync(storageRoot, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // 忽略临时目录清理失败
  }
}
