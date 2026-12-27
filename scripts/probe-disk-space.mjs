#!/usr/bin/env node
/**
 * T-7.9 磁盘空间不足探针（§5.3 第 10 行）
 *
 * 通过包装 StorageAdapter 模拟「限额目录 / 小分区」的可用空间不足与写入中途 ENOSPC：
 * - 初始化阶段：可用空间预检不足、创建临时目录 ENOSPC 均返回 1007（中文明确提示），
 *   不创建任务记录与临时目录（磁盘干净）
 * - 分片写入阶段：流式写入中途 ENOSPC → 返回 1007 中文提示，自动删除半截 .part 文件，
 *   不新增分片登记、任务状态不变；释放空间后可通过真实 HTTP 正常重传该分片
 * - 写入成功但登记事务失败：自动回滚已提交的分片文件，数据库无幽灵登记；随后可正常重传
 * - 容错后继续完成剩余分片合并，资源与最终文件一致、临时目录清理
 *
 * 用法：`node scripts/probe-disk-space.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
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
const port = 3138;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const username = `__probe_disk_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-disk-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-disk-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-disk-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const FILE_SIZE = 21 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED = 1760000000000;

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
function makeContent(tag) {
  const buffer = Buffer.alloc(FILE_SIZE);
  for (let offset = 0; offset < FILE_SIZE; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    buffer.write(tag, offset + 8, 'ascii');
  }
  return buffer;
}
function listEntries(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/**
 * 包装真实 LocalStorageAdapter，按需模拟小分区/限额目录：
 * - freeSpaceBytes：覆盖可用空间查询
 * - failEnsureDir：创建目录时抛 ENOSPC
 * - failAfterBytes：写入流累计超过该字节数时先落盘部分数据再以 ENOSPC 拒绝
 */
function faultyAdapter(inner, { freeSpaceBytes, failEnsureDir = false, failAfterBytes } = {}) {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'freeSpace' && freeSpaceBytes !== undefined) {
        return async () => freeSpaceBytes;
      }
      if (prop === 'ensureDir' && failEnsureDir) {
        return async () => {
          const err = new Error('no space left on device');
          err.code = 'ENOSPC';
          throw err;
        };
      }
      if (prop === 'writeStream' && failAfterBytes !== undefined) {
        return async (relativePath, options = {}) => {
          const fileStream = await target.writeStream(relativePath, options);
          let written = 0;
          let failed = false;
          return new Writable({
            write(chunk, _encoding, cb) {
              if (failed) {
                cb(new Error('stream already failed'));
                return;
              }
              if (written + chunk.length > failAfterBytes) {
                const remaining = Math.max(0, failAfterBytes - written);
                if (remaining > 0) fileStream.write(chunk.subarray(0, remaining));
                written += remaining;
                failed = true;
                fileStream.once('close', () => {
                  const err = new Error('no space left on device');
                  err.code = 'ENOSPC';
                  cb(err);
                });
                fileStream.end();
                return;
              }
              written += chunk.length;
              if (fileStream.write(chunk)) cb();
              else fileStream.once('drain', () => cb());
            },
            final(cb) {
              fileStream.end(() => cb());
            },
            destroy(err, cb) {
              if (!fileStream.destroyed) fileStream.destroy();
              cb(err);
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
function fakeChunkRequest(buffer) {
  const stream = Readable.from([buffer]);
  stream.headers = { 'content-type': 'application/octet-stream' };
  return stream;
}

let conn;
let child = null;
let childExit = Promise.resolve();
let databaseService = null;
function spawnServer() {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      LOG_FILE: logFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  childExit = new Promise((resolveExit) => child.once('exit', resolveExit));
}
async function killServer(signal = 'SIGKILL') {
  if (!child || child.exitCode !== null) return;
  child.kill(signal);
  await Promise.race([childExit, tick(5000)]);
}
async function waitHealthy() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await tick(250);
  }
  throw new Error('服务端启动超时');
}
async function makeSession() {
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
  return {
    cookie,
    csrfToken,
    jsonHeaders: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
    },
  };
}

try {
  conn = await mysql.createConnection(db);
  const hash = await bcrypt.hash(password, 8);
  await conn.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );

  // 探针进程加载同一套配置（路径/数据库指向本次隔离目录）供服务级故障注入使用
  process.env.STORAGE_ROOT = storageRoot;
  process.env.STORAGE_TEMP_DIR = tempRoot;
  process.env.LOG_FILE = logFile;
  const { loadAppConfig } = require(
    join(ROOT, 'apps', 'server', 'dist', 'config', 'config-loader.js'),
  );
  const { AppConfigService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'config', 'config.service.js'),
  );
  const { DatabaseService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'database', 'database.service.js'),
  );
  const { TransactionRunner } = require(
    join(ROOT, 'apps', 'server', 'dist', 'database', 'transaction.util.js'),
  );
  const { FileSafetyService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'common', 'security', 'file-safety.js'),
  );
  const { LocalStorageAdapter } = require(
    join(ROOT, 'apps', 'server', 'dist', 'storage', 'local-storage.adapter.js'),
  );
  const { UploadTempPaths } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-temp-paths.js'),
  );
  const { UploadConfigService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-config.service.js'),
  );
  const { UploadTaskChunkSync } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-task-chunks.js'),
  );
  const { UploadInitService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-init.service.js'),
  );
  const { UploadChunkService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'upload-chunk.service.js'),
  );

  const configService = AppConfigService.fromConfig(loadAppConfig());
  const logs = [];
  const fakeLogger = {
    info: (entry) => logs.push({ level: 'info', entry }),
    warn: (entry) => logs.push({ level: 'warn', entry }),
    error: (entry) => logs.push({ level: 'error', entry }),
  };
  databaseService = new DatabaseService(configService, fakeLogger);
  const transactions = new TransactionRunner(databaseService, configService);
  const fileSafety = new FileSafetyService(configService);
  const uploadConfig = new UploadConfigService(configService, fileSafety);
  const normalTemp = new LocalStorageAdapter(tempRoot);
  const finalStorage = new LocalStorageAdapter(storageRoot);
  const normalPaths = new UploadTempPaths(normalTemp, finalStorage, fileSafety);
  const chunkSync = new UploadTaskChunkSync(databaseService, normalPaths);

  spawnServer();
  await waitHealthy();
  const session = await makeSession();

  const content = makeContent('disk-a--');
  const overallHash = sha256Hex(content);
  const chunkHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
    sha256Hex(content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const initBodyFor = (name) => ({
    fileKey: sha256Hex(`${name}|${FILE_SIZE}|${LAST_MODIFIED}|${overallHash}`.toLowerCase()),
    name,
    size: FILE_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes,
  });
  const taskCountFor = async (fileKey) => {
    const [[row]] = await conn.query(
      'SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ? AND file_key = ?',
      [username, fileKey],
    );
    return Number(row.n);
  };
  const reqJson = async (path, init = {}) => {
    const res = await realFetch(`${base}${path}`, init);
    return { status: res.status, body: await res.json() };
  };
  const initViaHttp = async (body) => {
    const res = await reqJson(`/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify(body),
    });
    if (res.body.code !== 0) throw new Error(`HTTP 初始化失败：${JSON.stringify(res.body)}`);
    return res.body.data.uploadId;
  };
  const uploadViaHttp = (uploadId, index) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/chunks?index=${index}&hash=${chunkHashes[index]}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Cookie: session.cookie,
        'X-CSRF-Token': session.csrfToken,
      },
      body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    });

  // ============ 场景 A：初始化阶段空间不足 ============
  const tasksBefore = await taskCountFor(initBodyFor('T-7.9-Pre.pdf').fileKey);
  const dirsBefore = listEntries(tempRoot);
  const noSpacePaths = new UploadTempPaths(
    faultyAdapter(normalTemp, { freeSpaceBytes: 1024 }),
    finalStorage,
    fileSafety,
  );
  const noInstantHit = { resolveInstantUpload: async () => null };
  const initNoSpace = new UploadInitService(
    databaseService,
    configService,
    fileSafety,
    uploadConfig,
    noInstantHit,
    noSpacePaths,
    chunkSync,
    fakeLogger,
  );
  const preflightBody = initBodyFor('T-7.9-Pre.pdf');
  let preflightErr = null;
  try {
    await initNoSpace.init(preflightBody, username);
  } catch (err) {
    preflightErr = err;
  }
  assert(
    preflightErr?.code === 1007 &&
      preflightErr?.httpStatus === 507 &&
      /可用空间不足/.test(preflightErr?.exposeMessage ?? ''),
    '场景 A1：初始化可用空间预检不足返回 1007 与明确中文提示',
  );
  assert(
    (await taskCountFor(preflightBody.fileKey)) === tasksBefore &&
      JSON.stringify(listEntries(tempRoot)) === JSON.stringify(dirsBefore),
    '场景 A1：空间不足未创建任务记录或临时目录（磁盘干净）',
  );

  const mkdirPaths = new UploadTempPaths(
    faultyAdapter(normalTemp, { failEnsureDir: true }),
    finalStorage,
    fileSafety,
  );
  const initMkdirFail = new UploadInitService(
    databaseService,
    configService,
    fileSafety,
    uploadConfig,
    noInstantHit,
    mkdirPaths,
    chunkSync,
    fakeLogger,
  );
  const mkdirBody = initBodyFor('T-7.9-Mkdir.pdf');
  let mkdirErr = null;
  try {
    await initMkdirFail.init(mkdirBody, username);
  } catch (err) {
    mkdirErr = err;
  }
  assert(
    mkdirErr?.code === 1007 &&
      mkdirErr?.httpStatus === 507 &&
      /磁盘空间不足/.test(mkdirErr?.exposeMessage ?? ''),
    '场景 A2：初始化创建临时目录 ENOSPC 返回 1007 与明确中文提示',
  );
  assert(
    (await taskCountFor(mkdirBody.fileKey)) === 0 &&
      JSON.stringify(listEntries(tempRoot)) === JSON.stringify(dirsBefore),
    '场景 A2：创建目录失败无任务记录与目录残留',
  );
  assert(
    logs.some(
      (item) => item.entry?.event === 'upload.disk_full' && item.entry?.stage === 'init_dir',
    ),
    '场景 A2：结构化日志记录 init_dir 阶段磁盘满',
  );

  // ============ 场景 B：分片写入中途空间不足 ============
  const taskBody = initBodyFor('T-7.9-A.pdf');
  const uploadId = await initViaHttp(taskBody);
  assert((await uploadViaHttp(uploadId, 0)).body.code === 0, '场景 B：正常上传分片 0 成功');
  const chunk0FailedPaths = new UploadTempPaths(
    faultyAdapter(normalTemp, { failAfterBytes: 1 * MB }),
    finalStorage,
    fileSafety,
  );
  const chunkNoSpace = new UploadChunkService(
    databaseService,
    transactions,
    chunk0FailedPaths,
    fakeLogger,
  );
  let chunkErr = null;
  try {
    await chunkNoSpace.handle(
      fakeChunkRequest(content.subarray(1 * CHUNK_SIZE, 2 * CHUNK_SIZE)),
      uploadId,
      '1',
      chunkHashes[1],
      { userId: username, role: 'SUB_ADMIN' },
    );
  } catch (err) {
    chunkErr = err;
  }
  assert(
    chunkErr?.code === 1007 &&
      chunkErr?.httpStatus === 507 &&
      /磁盘空间不足/.test(chunkErr?.exposeMessage ?? ''),
    '场景 B：分片流式写入中途 ENOSPC 返回 1007 与明确中文提示',
  );
  const [[taskRowAfterErr]] = await conn.query('SELECT status FROM upload_tasks WHERE id = ?', [
    uploadId,
  ]);
  const [chunkRowsAfterErr] = await conn.query(
    'SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  const dirAfterErr = listEntries(join(tempRoot, uploadId));
  assert(
    chunkRowsAfterErr.length === 1 &&
      chunkRowsAfterErr[0].chunk_index === 0 &&
      taskRowAfterErr.status === 'UPLOADING',
    '场景 B：写入中断不新增分片登记且任务状态不变',
  );
  assert(
    JSON.stringify(dirAfterErr) === JSON.stringify(['0']),
    `场景 B：半截 .part 文件被清理，无孤儿残留（实际 ${dirAfterErr.join(',')}）`,
  );
  assert(
    logs.some(
      (item) =>
        item.entry?.event === 'upload.disk_full' &&
        item.entry?.stage === 'chunk' &&
        item.entry?.uploadId === uploadId,
    ),
    '场景 B：结构化日志记录分片阶段磁盘满',
  );
  const retry1 = await uploadViaHttp(uploadId, 1);
  assert(retry1.body.code === 0, '场景 B：释放空间后重传分片 1 正常成功');
  assert(
    JSON.stringify(listEntries(join(tempRoot, uploadId))) === JSON.stringify(['0', '1']),
    '场景 B：重传后目录仅含已提交分片 0、1',
  );

  // ============ 场景 C：写入成功但登记失败需回滚文件 ============
  const failingTx = {
    run: async () => {
      throw new Error('模拟登记事务失败');
    },
  };
  const chunkRecordFail = new UploadChunkService(
    databaseService,
    failingTx,
    normalPaths,
    fakeLogger,
  );
  let recordErr = null;
  try {
    await chunkRecordFail.handle(
      fakeChunkRequest(content.subarray(2 * CHUNK_SIZE, 3 * CHUNK_SIZE)),
      uploadId,
      '2',
      chunkHashes[2],
      { userId: username, role: 'SUB_ADMIN' },
    );
  } catch (err) {
    recordErr = err;
  }
  const [chunkRowsAfterRecordErr] = await conn.query(
    'SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
  assert(recordErr instanceof Error, '场景 C：登记事务失败导致分片上传报错');
  assert(
    chunkRowsAfterRecordErr.map((row) => row.chunk_index).join(',') === '0,1' &&
      JSON.stringify(listEntries(join(tempRoot, uploadId))) === JSON.stringify(['0', '1']),
    '场景 C：已提交分片文件被回滚删除，数据库无幽灵登记',
  );
  const retry2 = await uploadViaHttp(uploadId, 2);
  assert(retry2.body.code === 0, '场景 C：回滚后重传分片 2 正常成功');

  // ============ 收尾：继续完成上传并合并，确认无脏数据 ============
  for (const index of [3, 4]) {
    const res = await uploadViaHttp(uploadId, index);
    if (res.body.code !== 0) throw new Error(`分片 ${index} 上传失败：${JSON.stringify(res.body)}`);
  }
  const merged = await reqJson(`/${apiPrefix}/uploads/${uploadId}/merge`, {
    method: 'POST',
    headers: session.jsonHeaders,
    body: JSON.stringify({ uploadId, fileHash: overallHash }),
  });
  const [[resource]] = await conn.query(
    'SELECT relative_path FROM resources WHERE uploader_id = ? AND file_key = ?',
    [username, taskBody.fileKey],
  );
  assert(
    merged.body.code === 0 &&
      merged.body.data?.sha256 === overallHash &&
      resource &&
      sha256Hex(readFileSync(join(storageRoot, resource.relative_path))) === overallHash,
    '容错后完成剩余分片并合并，最终文件字节一致',
  );
  assert(
    JSON.stringify(listEntries(tempRoot)) === JSON.stringify([]),
    '合并后临时根目录为空，无孤儿目录或半截分片',
  );
  // 临时目录内不应出现任何 .part 残留
  const allTemp = existsSync(tempRoot) ? readdirSync(tempRoot, { recursive: true }) : [];
  const partLeft = allTemp.filter((name) => String(name).includes('.part-'));
  assert(partLeft.length === 0, '临时根目录无 .part 残留');
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  failures.push('探针执行异常');
} finally {
  await killServer('SIGKILL');
  if (databaseService) await databaseService.client.$disconnect().catch(() => {});
  if (conn) await conn.end().catch(() => {});
  for (const target of [storageRoot, tempRoot, logRoot]) {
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
        ['__probe_disk_%'],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', ['__probe_disk_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', ['__probe_disk_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        '__probe_disk_%',
        '__probe_disk_%',
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', ['__probe_disk_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', ['__probe_disk_%'])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.9 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.9 磁盘空间不足探针全部通过。');
