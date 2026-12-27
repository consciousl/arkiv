#!/usr/bin/env node
/**
 * T-7.10 秒传判定探针（FR-18 / FR-85 / §5.2 步骤 3 / §6.1）
 *
 * 覆盖：
 * - 直传链路：A 上传后 B 上传同一文件命中秒传，返回「已存在」并生成 B 的独立元数据行，
 *   与 A 共享同一物理文件（不落新文件、不重复写盘），B 的新落盘临时文件被清理；备注/上传者独立
 * - 分片链路：A 分片上传并合并后，B 以同一 file_key 初始化直接秒传（零分片传输、不建任务/临时目录），
 *   生成独立元数据行共享物理文件；A 再次初始化命中本人已有资源且不新增行
 * - 「正常资源」判定：物理文件缺失的异常资源不命中秒传，走正常上传流程
 * - 引用计数删除策略：删除 A 行（仍有 B 引用）不删物理文件、B 仍可命中秒传；删至最后一行才删物理文件
 * - 开关关闭（INSTANT_UPLOAD_ENABLED=false）：直传/分片均不走秒传、生成各自独立物理文件与记录，
 *   同上传者重复直传仍 409；分片初始化返回正常任务（零秒传引用）
 *
 * 用法：`node scripts/probe-instant-upload.mjs`（先 `npx tsc -p apps/server/tsconfig.build.json`）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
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
const port = 3139;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_inst_a_${probeId}`;
const userB = `__probe_inst_b_${probeId}`;
const userC = `__probe_inst_c_${probeId}`;
const userD = `__probe_inst_d_${probeId}`;
const userE = `__probe_inst_e_${probeId}`;
const password = 'ProbePass#2026';
const storageRoot = resolve(ROOT, 'temp', `probe-inst-storage-${probeId}`);
const tempRoot = resolve(ROOT, 'temp', `probe-inst-temp-${probeId}`);
const logRoot = resolve(ROOT, 'temp', `probe-inst-log-${probeId}`);
const logFile = join(logRoot, 'app.log');
const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const BIG_SIZE = 21 * MB;
const TOTAL_CHUNKS = 5;
const LAST_MODIFIED_SMALL = 1760000001000;
const LAST_MODIFIED_BIG = 1760000002000;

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
function makeFileKey(name, size, lastModified, contentHash) {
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

let conn;
let child = null;
let childExit = Promise.resolve();
let databaseService = null;
function spawnServer(extraEnv = {}) {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
      LOG_FILE: logFile,
      ...extraEnv,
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
async function makeSession(name) {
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
    body: JSON.stringify({ username: name, password }),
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
  for (const name of [userA, userB, userC, userD, userE]) {
    await conn.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [name, name, hash],
    );
  }

  // 服务级删除策略验证所需依赖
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
  const { LocalStorageAdapter } = require(
    join(ROOT, 'apps', 'server', 'dist', 'storage', 'local-storage.adapter.js'),
  );
  const { ResourcesService } = require(
    join(ROOT, 'apps', 'server', 'dist', 'modules', 'uploads', 'resources.service.js'),
  );
  const configService = AppConfigService.fromConfig(loadAppConfig());
  const serviceLogs = [];
  const fakeLogger = {
    info: (entry) => serviceLogs.push({ level: 'info', entry }),
    warn: (entry) => serviceLogs.push({ level: 'warn', entry }),
    error: (entry) => serviceLogs.push({ level: 'error', entry }),
  };
  databaseService = new DatabaseService(configService, fakeLogger);
  const transactions = new TransactionRunner(databaseService, configService);
  const storageAdapter = new LocalStorageAdapter(storageRoot);
  const resourceService = new ResourcesService(
    databaseService,
    null,
    configService,
    storageAdapter,
    fakeLogger,
    transactions,
  );

  spawnServer();
  await waitHealthy();
  const sessionA = await makeSession(userA);
  const sessionB = await makeSession(userB);
  const sessionC = await makeSession(userC);

  const directUpload = async (session, content, filename, lastModified, remark) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'application/pdf' }), filename);
    form.append('lastModified', String(lastModified));
    if (remark !== undefined) form.append('remark', remark);
    const res = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken },
      body: form,
    });
    return { status: res.status, body: await res.json() };
  };
  const reqJson = async (path, init = {}) => {
    const res = await realFetch(`${base}${path}`, init);
    return { status: res.status, body: await res.json() };
  };
  const initChunk = (session, body) =>
    reqJson(`/${apiPrefix}/uploads/init`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify(body),
    });
  const uploadChunk = (session, uploadId, content, hashes, index) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/chunks?index=${index}&hash=${hashes[index]}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Cookie: session.cookie,
        'X-CSRF-Token': session.csrfToken,
      },
      body: content.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    });
  const mergeChunk = (session, uploadId, fileHash) =>
    reqJson(`/${apiPrefix}/uploads/${uploadId}/merge`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify({ uploadId, fileHash }),
    });
  const resourceRows = async (fileKey) => {
    const [rows] = await conn.query(
      'SELECT id, uploader_id, original_name, stored_name, relative_path, size, content_hash, file_key, remark FROM resources WHERE file_key = ? ORDER BY created_at ASC',
      [fileKey],
    );
    return rows;
  };

  // ============ 场景 A：直传链路秒传引用 ============
  const smallContent = Buffer.from(
    '%PDF-1.4\n% T-7.10 instant probe\n' + 'S'.repeat(1024) + '\n%%EOF\n',
  );
  const smallName = 'T-7.10-small.pdf';
  const smallHash = sha256Hex(smallContent);
  const smallFileKey = makeFileKey(smallName, smallContent.length, LAST_MODIFIED_SMALL, smallHash);
  const aSmall = await directUpload(
    sessionA,
    smallContent,
    smallName,
    LAST_MODIFIED_SMALL,
    'A 的备注',
  );
  assert(
    aSmall.body.code === 0 &&
      aSmall.body.data.instantUpload === false &&
      aSmall.body.data.uploaderId === userA,
    '场景 A：A 首次直传成功，非秒传',
  );
  const storedNameA = aSmall.body.data.storedName;
  const filesAfterA = listFiles(storageRoot);
  const bSmall = await directUpload(
    sessionB,
    smallContent,
    smallName,
    LAST_MODIFIED_SMALL,
    'B 的备注',
  );
  assert(
    bSmall.body.code === 0 &&
      bSmall.body.data.instantUpload === true &&
      bSmall.body.data.uploaderId === userB &&
      bSmall.body.data.storedName === storedNameA &&
      bSmall.body.data.originalName === smallName &&
      bSmall.body.data.remark === 'B 的备注' &&
      bSmall.body.data.id !== aSmall.body.data.id,
    '场景 A：B 直传同一文件命中秒传，获得独立元数据行并复用同一物理文件',
  );
  const smallRows = await resourceRows(smallFileKey);
  assert(
    smallRows.length === 2 &&
      smallRows.filter((row) => row.stored_name === storedNameA).length === 2 &&
      smallRows.find((row) => row.uploader_id === userA)?.remark === 'A 的备注' &&
      smallRows.find((row) => row.uploader_id === userB)?.remark === 'B 的备注',
    '场景 A：A/B 两条独立元数据行共享同一 stored_name，各自备注独立保留',
  );
  assert(
    JSON.stringify(listFiles(storageRoot)) === JSON.stringify(filesAfterA),
    '场景 A：B 秒传后未新增/残留物理文件（B 新落盘文件已清理）',
  );
  assert(
    sha256Hex(readFileSync(join(storageRoot, storedNameA))) === smallHash,
    '场景 A：共享物理文件内容与摘要一致（下载字节一致基础）',
  );

  // ============ 场景 B：分片链路初始化秒传（零分片传输） ============
  const bigContent = makeBigContent('inst-big-');
  const bigName = 'T-7.10-big.pdf';
  const bigHash = sha256Hex(bigContent);
  const bigFileKey = makeFileKey(bigName, bigContent.length, LAST_MODIFIED_BIG, bigHash);
  const bigHashes = Array.from({ length: TOTAL_CHUNKS }, (_, index) =>
    sha256Hex(bigContent.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)),
  );
  const bigInitBody = {
    fileKey: bigFileKey,
    name: bigName,
    size: BIG_SIZE,
    mime: 'application/pdf',
    lastModified: LAST_MODIFIED_BIG,
    chunkSize: CHUNK_SIZE,
    totalChunks: TOTAL_CHUNKS,
    chunkHashes: bigHashes,
  };
  const aBigInit = await initChunk(sessionA, bigInitBody);
  assert(
    aBigInit.body.code === 0 && aBigInit.body.data.canInstantUpload === false,
    '场景 B：A 首次初始化创建正常分片任务',
  );
  const aBigUploadId = aBigInit.body.data.uploadId;
  for (let index = 0; index < TOTAL_CHUNKS; index += 1) {
    const res = await uploadChunk(sessionA, aBigUploadId, bigContent, bigHashes, index);
    if (res.body.code !== 0) throw new Error(`A 分片 ${index} 失败：${JSON.stringify(res.body)}`);
  }
  const aBigMerged = await mergeChunk(sessionA, aBigUploadId, bigHash);
  const storedNameBigA = aBigMerged.body.data?.resource?.storedName;
  assert(
    aBigMerged.body.code === 0 && Boolean(storedNameBigA),
    '场景 B：A 分片上传合并成功生成资源',
  );

  const tasksBeforeB = Number(
    (
      await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?', [userB])
    )[0][0].n,
  );
  const dirsBeforeB = existsSync(tempRoot) ? readdirSync(tempRoot).sort() : [];
  const filesBeforeB = listFiles(storageRoot);
  const bBigInit = await initChunk(sessionB, bigInitBody);
  assert(
    bBigInit.body.code === 0 &&
      bBigInit.body.data.canInstantUpload === true &&
      bBigInit.body.data.status === 'INSTANT' &&
      bBigInit.body.data.uploadId === '' &&
      bBigInit.body.data.resource?.instantUpload === true &&
      bBigInit.body.data.resource?.uploaderId === userB &&
      bBigInit.body.data.resource?.storedName === storedNameBigA &&
      bBigInit.body.data.resource?.sha256 === bigHash &&
      bBigInit.body.data.resource?.id !== aBigMerged.body.data.resource.id,
    '场景 B：B 初始化同一 file_key 直接秒传（零分片传输）并生成独立元数据行',
  );
  const bigRows = await resourceRows(bigFileKey);
  assert(
    bigRows.length === 2 &&
      bigRows.every((row) => row.stored_name === storedNameBigA) &&
      bigRows.some((row) => row.uploader_id === userB),
    '场景 B：分片秒传引用行与源资源共享同一物理文件',
  );
  const tasksAfterB = Number(
    (
      await conn.query('SELECT COUNT(*) AS n FROM upload_tasks WHERE uploader_id = ?', [userB])
    )[0][0].n,
  );
  const dirsAfterB = existsSync(tempRoot) ? readdirSync(tempRoot).sort() : [];
  assert(
    tasksAfterB === tasksBeforeB &&
      JSON.stringify(dirsAfterB) === JSON.stringify(dirsBeforeB) &&
      JSON.stringify(listFiles(storageRoot)) === JSON.stringify(filesBeforeB),
    '场景 B：分片秒传不创建任务、临时目录或物理文件',
  );
  assert(
    sha256Hex(readFileSync(join(storageRoot, storedNameBigA))) === bigHash,
    '场景 B：共享物理文件字节与整体摘要一致',
  );
  const aBigAgain = await initChunk(sessionA, bigInitBody);
  assert(
    aBigAgain.body.code === 0 &&
      aBigAgain.body.data.canInstantUpload === true &&
      aBigAgain.body.data.resource?.id === aBigMerged.body.data.resource.id &&
      (await resourceRows(bigFileKey)).length === 2,
    '场景 B：A 再次初始化命中本人已有资源，不新增元数据行',
  );

  // ============ 场景 C：异常资源（物理文件缺失）不命中秒传 ============
  const brokenContent = Buffer.from(
    '%PDF-1.4\n% T-7.10 broken candidate\n' + 'B'.repeat(512) + '\n%%EOF\n',
  );
  const brokenName = 'T-7.10-broken.pdf';
  const brokenHash = sha256Hex(brokenContent);
  const brokenFileKey = makeFileKey(
    brokenName,
    brokenContent.length,
    LAST_MODIFIED_SMALL,
    brokenHash,
  );
  const aBroken = await directUpload(sessionA, brokenContent, brokenName, LAST_MODIFIED_SMALL);
  const brokenStoredName = aBroken.body.data?.storedName;
  assert(aBroken.body.code === 0 && Boolean(brokenStoredName), '场景 C：A 上传资源用于异常候选');
  unlinkSync(join(storageRoot, brokenStoredName));
  const bBroken = await directUpload(sessionB, brokenContent, brokenName, LAST_MODIFIED_SMALL);
  assert(
    bBroken.body.code === 0 &&
      bBroken.body.data.instantUpload === false &&
      bBroken.body.data.storedName !== brokenStoredName &&
      bBroken.body.data.uploaderId === userB,
    '场景 C：源物理文件缺失时不命中秒传，B 走正常上传生成自己的物理文件',
  );
  assert(
    sha256Hex(readFileSync(join(storageRoot, bBroken.body.data.storedName))) === brokenHash &&
      (await resourceRows(brokenFileKey)).length === 2,
    '场景 C：正常上传后的新物理文件字节正确且新增独立元数据行',
  );

  // ============ 场景 D：引用计数删除策略 ============
  const aSmallId = aSmall.body.data.id;
  const bSmallId = bSmall.body.data.id;
  const removeA = await resourceService.removeResourceById(aSmallId);
  assert(
    removeA.deleted === true &&
      removeA.fileDeleted === false &&
      existsSync(join(storageRoot, storedNameA)) &&
      (await conn.query('SELECT COUNT(*) AS n FROM resources WHERE id = ?', [aSmallId]))[0][0].n ===
        0,
    '场景 D：删除源资源行但仍有秒传引用时保留物理文件',
  );
  // 仍有 B 引用，C 仍可命中秒传并共享物理文件
  const filesBeforeC = listFiles(storageRoot);
  const cSmall = await directUpload(sessionC, smallContent, smallName, LAST_MODIFIED_SMALL);
  assert(
    cSmall.body.code === 0 &&
      cSmall.body.data.instantUpload === true &&
      cSmall.body.data.storedName === storedNameA &&
      cSmall.body.data.uploaderId === userC &&
      JSON.stringify(listFiles(storageRoot)) === JSON.stringify(filesBeforeC),
    '场景 D：源行删除后剩余引用仍可命中秒传，物理文件继续复用',
  );
  const removeB = await resourceService.removeResourceById(bSmallId);
  const cSmallId = cSmall.body.data.id;
  assert(
    removeB.deleted === true &&
      removeB.fileDeleted === false &&
      existsSync(join(storageRoot, storedNameA)),
    '场景 D：删除中间引用行（仍有 C 引用）仍保留物理文件',
  );
  const removeC = await resourceService.removeResourceById(cSmallId);
  assert(
    removeC.deleted === true &&
      removeC.fileDeleted === true &&
      !existsSync(join(storageRoot, storedNameA)) &&
      (await resourceRows(smallFileKey)).length === 0,
    '场景 D：删除最后一条引用行后才删除物理文件',
  );
  assert(
    serviceLogs.some(
      (item) =>
        item.entry?.event === 'resource.deleted' &&
        item.entry?.resourceId === bSmallId &&
        item.entry?.remainingReferences === 1 &&
        item.entry?.physicalFileDeleted === false,
    ),
    '场景 D：结构化日志记录删除时的剩余引用数与物理文件保留',
  );

  // ============ 场景 E：开关关闭后走正常流程 ============
  const offContent = Buffer.from('%PDF-1.4\n% T-7.10 switch off\n' + 'O'.repeat(512) + '\n%%EOF\n');
  const offName = 'T-7.10-off.pdf';
  const offHash = sha256Hex(offContent);
  const offFileKey = makeFileKey(offName, offContent.length, LAST_MODIFIED_SMALL, offHash);
  const aOff = await directUpload(sessionA, offContent, offName, LAST_MODIFIED_SMALL);
  assert(
    aOff.body.code === 0 && aOff.body.data.instantUpload === false,
    '场景 E：开关关闭前 A 创建资源',
  );
  const offStoredA = aOff.body.data.storedName;
  await killServer('SIGKILL');
  spawnServer({ INSTANT_UPLOAD_ENABLED: 'false' });
  await waitHealthy();
  const sessionB2 = await makeSession(userB);
  const sessionD2 = await makeSession(userD);
  const sessionE2 = await makeSession(userE);

  // 关闭开关后直传：B 上传同一文件不命中秒传，生成独立物理文件与记录
  const bOff = await directUpload(sessionB2, offContent, offName, LAST_MODIFIED_SMALL);
  const offRows = await resourceRows(offFileKey);
  assert(
    bOff.body.code === 0 &&
      bOff.body.data.instantUpload === false &&
      bOff.body.data.uploaderId === userB &&
      bOff.body.data.storedName !== offStoredA &&
      offRows.length === 2 &&
      new Set(offRows.map((row) => row.stored_name)).size === 2 &&
      existsSync(join(storageRoot, bOff.body.data.storedName)),
    '场景 E：关闭开关后直传不走秒传，各自落盘独立物理文件',
  );
  const filesBeforeDup = listFiles(storageRoot);
  const bOffDup = await directUpload(sessionB2, offContent, offName, LAST_MODIFIED_SMALL);
  assert(
    bOffDup.status === 409 &&
      bOffDup.body.code === 409 &&
      JSON.stringify(listFiles(storageRoot)) === JSON.stringify(filesBeforeDup),
    '场景 E：关闭开关后同上传者重复直传仍 409 且无残留文件',
  );

  // 关闭开关后分片初始化：不走秒传，正常创建任务并完成分片上传合并
  const dInit = await initChunk(sessionD2, bigInitBody);
  assert(
    dInit.body.code === 0 &&
      dInit.body.data.canInstantUpload === false &&
      dInit.body.data.uploadId !== '' &&
      dInit.body.data.status === 'INIT',
    '场景 E：关闭开关后分片初始化返回正常任务（不走秒传）',
  );
  const dUploadId = dInit.body.data.uploadId;
  for (let index = 0; index < TOTAL_CHUNKS; index += 1) {
    const res = await uploadChunk(sessionD2, dUploadId, bigContent, bigHashes, index);
    if (res.body.code !== 0) throw new Error(`D 分片 ${index} 失败：${JSON.stringify(res.body)}`);
  }
  const dMerged = await mergeChunk(sessionD2, dUploadId, bigHash);
  const bigRowsAfterD = await resourceRows(bigFileKey);
  assert(
    dMerged.body.code === 0 &&
      dMerged.body.data.resource?.instantUpload === false &&
      dMerged.body.data.resource?.storedName !== storedNameBigA &&
      bigRowsAfterD.length === 3 &&
      new Set(bigRowsAfterD.map((row) => row.stored_name)).size === 2 &&
      sha256Hex(readFileSync(join(storageRoot, dMerged.body.data.resource.storedName))) === bigHash,
    '场景 E：关闭开关后分片走完整传输合并，生成独立物理文件与资源记录',
  );
  const eInit = await initChunk(sessionE2, bigInitBody);
  assert(
    eInit.body.code === 0 &&
      eInit.body.data.canInstantUpload === false &&
      eInit.body.data.uploadId !== '' &&
      eInit.body.data.status === 'INIT',
    '场景 E：关闭开关后其他上传者初始化仍走正常分片任务',
  );
  const eCancel = await reqJson(`/${apiPrefix}/uploads/${eInit.body.data.uploadId}/cancel`, {
    method: 'POST',
    headers: sessionE2.jsonHeaders,
    body: JSON.stringify({ uploadId: eInit.body.data.uploadId }),
  });
  assert(eCancel.body.code === 0, '场景 E：清理 E 的正常分片任务');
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
        ['__probe_inst_%'],
      )
      .catch(() => {});
    await cleanup
      .query('DELETE FROM upload_tasks WHERE uploader_id LIKE ?', ['__probe_inst_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM resources WHERE uploader_id LIKE ?', ['__probe_inst_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM audit_logs WHERE user_id LIKE ? OR actor LIKE ?', [
        '__probe_inst_%',
        '__probe_inst_%',
      ])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM sessions WHERE user_id LIKE ?', ['__probe_inst_%'])
      .catch(() => {});
    await cleanup
      .query('DELETE FROM users WHERE username LIKE ?', ['__probe_inst_%'])
      .catch(() => {});
    await cleanup.end().catch(() => {});
  }
}

if (failures.length) {
  console.error(
    `\nT-7.10 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-7.10 秒传判定探针全部通过。');
