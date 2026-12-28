#!/usr/bin/env node
/**
 * T-13.4 统一错误响应不泄露信息探针（§6.2 / §6.4）
 *
 * 启动真实后端（3178），使用独立存储目录，逐类制造异常并核对响应：
 * 1. 参数校验失败：非法查询参数、畸形 JSON、缺字段初始化、非法合并摘要、未知路由、未登录
 * 2. DB 异常：临时重命名 resources 表触发 Prisma 未知表错误 → 统一 500 文案，堆栈仅进应用日志
 * 3. 存储异常：记录指向缺失物理文件 / 目录占位 → 统一 404 中文提示，不泄露磁盘路径
 * 4. 合并异常：任务不存在 403、缺失分片 409（仅允许 safe 业务明细 missingChunkIndexes）
 * 全部断言：响应体严格 { code, message, data } 三字段、中文可展示文案、无堆栈/SQL/磁盘路径/内部错误码；
 * 数据库异常的应用日志（stdout pino JSON）含 http.exception 与堆栈。
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-error-response.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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
  name: process.env.DB_NAME || dbDefaults.name,
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
};
const apiPrefix = rawConfig.server?.apiPrefix || 'api';
const sessionCookieName =
  process.env.SESSION_COOKIE_NAME || rawConfig.session?.cookieName || 'arkiv_session';
const csrfCookieName = rawConfig.security?.csrfCookieName || 'arkiv_csrf';
const csrfHeaderName = rawConfig.security?.csrfHeaderName || 'X-CSRF-Token';
const port = 3178;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_errresp_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-error-response-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const MB = 1024 * 1024;
const renamedTable = `resources__probe_err_${process.pid}`;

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

/** 响应不得包含堆栈、SQL、磁盘路径、底层错误码等内部信息 */
function leakPatterns() {
  return [
    /E:\\\\|E:\//i,
    /C:\\\\/i,
    /node_modules/i,
    /\.ts:\d+|\.js:\d+/,
    /(^|\n)\s+at\s+\S+/,
    /Prisma/i,
    /SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM/i,
    /ENOENT|EACCES|EISDIR|EEXIST|EPERM|ENOSPC|ER_/,
    /storage[\\/]|temp[\\/]/i,
    /stack/i,
  ];
}
function looksLikeChineseMessage(message) {
  return typeof message === 'string' && /[\u4e00-\u9fff]/.test(message) && message.length <= 300;
}

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });

let serverLogs = '';
const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
    LOG_LEVEL: 'info',
    LOG_FILE: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => {
  serverLogs += String(chunk);
  if (serverLogs.length > 400_000) serverLogs = serverLogs.slice(-200_000);
});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});
const childClosed = new Promise((resolveExit) => child.once('exit', resolveExit));

let connection;
let tableRenamed = false;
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
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, await bcrypt.hash(password, 8)],
  );

  let healthy = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(healthy, '后端启动并健康检查通过');

  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfSetCookie = csrfRes.headers.get('set-cookie') ?? '';
  const csrfCookie = csrfSetCookie.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: csrfToken,
      Cookie: csrfCookie,
      Origin: base,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionCookie = `${sessionCookieName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionCookieName),
  )}`;
  assert(
    loginRes.ok && csrfSetCookie.startsWith(`${csrfCookieName}=`) && csrfToken.length >= 32,
    '探针账号登录成功且 CSRF cookie/token 已下发',
  );
  const cookie = `${csrfCookie}; ${sessionCookie}`;

  /** 发起请求并核对统一错误响应 */
  async function expectError(label, request, options) {
    const { status, code, message, allowObjectData = false, dataCheck } = options;
    let res;
    try {
      res = await request();
    } catch (err) {
      console.error(`FAIL ${label}（请求异常：${err.message}）`);
      failures.push(label);
      return { res: null, body: null, text: '' };
    }
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // 非 JSON 响应按失败处理
    }
    const keys = body && typeof body === 'object' ? Object.keys(body).sort().join(',') : '';
    const noLeak = leakPatterns().every((re) => !re.test(text));
    const dataOk = allowObjectData
      ? body?.data !== null &&
        typeof body?.data === 'object' &&
        Object.keys(body.data).every((key) => ['missingChunkIndexes'].includes(key))
      : body?.data === null;
    const codeOk = code === undefined || body?.code === code;
    const messageOk =
      looksLikeChineseMessage(body?.message) &&
      (message === undefined || body?.message === message);
    const dataCheckOk = dataCheck ? dataCheck(body) : true;
    const ok =
      Boolean(body) &&
      res.status === status &&
      keys === 'code,data,message' &&
      body.code !== 0 &&
      codeOk &&
      messageOk &&
      dataOk &&
      dataCheckOk &&
      noLeak &&
      (res.headers.get('content-type') ?? '').startsWith('application/json');
    if (ok) {
      console.log(`OK  ${label}（HTTP ${res.status} / code ${body.code} / ${body.message}）`);
    } else {
      console.error(
        `FAIL ${label} — HTTP ${res.status} keys=${keys} noLeak=${noLeak} dataOk=${dataOk} code=${body?.code} body=${text.slice(0, 300)}`,
      );
      failures.push(label);
    }
    return { res, body, text };
  }

  const jsonHeaders = {
    Cookie: cookie,
    [csrfHeaderName]: csrfToken,
    Origin: base,
  };

  // ── 1. 参数校验失败 / 统一路由与认证错误 ────────────────────────────────
  await expectError(
    '非法分页参数 pageSize=abc → 400 统一错误体',
    () => realFetch(`${base}/${apiPrefix}/resources?pageSize=abc`, { headers: { Cookie: cookie } }),
    {
      status: 400,
      code: 1001,
    },
  );
  await expectError(
    '非法排序字段 sortBy=evil → 400 统一错误体',
    () => realFetch(`${base}/${apiPrefix}/resources?sortBy=evil`, { headers: { Cookie: cookie } }),
    {
      status: 400,
      code: 1001,
    },
  );
  await expectError(
    '畸形 JSON 请求体 → 400 统一错误体',
    () =>
      realFetch(`${base}/${apiPrefix}/auth/login`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
        body: '{bad json',
      }),
    { status: 400, code: 1001 },
  );
  await expectError(
    '初始化上传缺字段 → 400 统一错误体',
    () =>
      realFetch(`${base}/${apiPrefix}/uploads/init`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      }),
    { status: 400, code: 1001 },
  );
  const randomUploadId = randomUUID();
  await expectError(
    '合并接口非法整体摘要 → 400 统一错误体',
    () =>
      realFetch(`${base}/${apiPrefix}/uploads/${randomUploadId}/merge`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileHash: 'not-a-sha256' }),
      }),
    { status: 400, code: 1001 },
  );
  await expectError(
    '未知路由（已登录）→ 404 统一错误体',
    () => realFetch(`${base}/${apiPrefix}/no-such-route`, { headers: { Cookie: cookie } }),
    {
      status: 404,
      code: 404,
    },
  );
  await expectError(
    '未登录访问业务接口 → 401 统一错误体',
    () => realFetch(`${base}/${apiPrefix}/resources`, {}),
    {
      status: 401,
      code: 401,
    },
  );

  // ── 2. DB 异常：临时重命名 resources 表触发未知表错误 ────────────────────
  await connection.execute(`RENAME TABLE resources TO ${renamedTable}`);
  tableRenamed = true;
  let dbErrorResult = null;
  try {
    dbErrorResult = await expectError(
      'DB 异常（表不可用）→ 500 统一中文提示且不泄露 SQL/堆栈',
      () =>
        realFetch(`${base}/${apiPrefix}/resources?pageSize=10`, { headers: { Cookie: cookie } }),
      { status: 500, code: 500, message: '服务器内部错误，请稍后重试' },
    );
  } finally {
    await connection.execute(`RENAME TABLE ${renamedTable} TO resources`);
    tableRenamed = false;
  }
  const dbMessageOk = dbErrorResult?.body?.message === '服务器内部错误，请稍后重试';
  assert(dbMessageOk, 'DB 异常响应文案固定为「服务器内部错误，请稍后重试」');
  let logHasException = false;
  for (let attempt = 0; attempt < 20 && !logHasException; attempt++) {
    logHasException =
      serverLogs.includes('"event":"http.exception"') &&
      serverLogs.includes('"stack"') &&
      (serverLogs.includes(renamedTable) ||
        serverLogs.includes('Prisma') ||
        serverLogs.includes('does not exist'));
    if (!logHasException) await tick(50);
  }
  assert(logHasException, 'DB 异常堆栈与底层原因仅写入应用日志（pino http.exception）');

  // ── 3. 存储异常：记录存在但物理文件缺失 / 被目录占位 ─────────────────────
  const missingStored = `${randomUUID()}.txt`;
  const missingId = `${username}_missing`;
  const missingKey = createHash('sha256').update(`missing-${suffix}`).digest('hex');
  await connection.execute(
    `INSERT INTO resources
      (id, original_name, stored_name, relative_path, size, mime, extension, file_key, content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      missingId,
      '缺失文件.txt',
      missingStored,
      missingStored,
      12,
      'text/plain',
      '.txt',
      missingKey,
      missingKey,
      '',
      username,
    ],
  );
  await expectError(
    '存储异常（物理文件缺失）下载 → 404 中文提示无路径',
    () =>
      realFetch(`${base}/${apiPrefix}/resources/${missingId}/download`, {
        headers: { Cookie: cookie },
      }),
    {
      status: 404,
      code: 1012,
      message: '文件不存在或已被删除',
    },
  );
  await expectError(
    '存储异常（物理文件缺失）预览内容 → 404 中文提示无路径',
    () =>
      realFetch(`${base}/${apiPrefix}/resources/${missingId}/content`, {
        headers: { Cookie: cookie },
      }),
    {
      status: 404,
      code: 1012,
      message: '文件不存在或已被删除',
    },
  );

  const dirStored = `${randomUUID()}.txt`;
  mkdirSync(join(storageRoot, dirStored), { recursive: true });
  const dirId = `${username}_dir`;
  const dirKey = createHash('sha256').update(`dir-${suffix}`).digest('hex');
  await connection.execute(
    `INSERT INTO resources
      (id, original_name, stored_name, relative_path, size, mime, extension, file_key, content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      dirId,
      '目录占位.txt',
      dirStored,
      dirStored,
      12,
      'text/plain',
      '.txt',
      dirKey,
      dirKey,
      '',
      username,
    ],
  );
  await expectError(
    '存储异常（路径被目录占位）下载 → 404 中文提示无路径',
    () =>
      realFetch(`${base}/${apiPrefix}/resources/${dirId}/download`, {
        headers: { Cookie: cookie },
      }),
    {
      status: 404,
      code: 1012,
      message: '文件不存在或已被删除',
    },
  );

  // ── 4. 合并异常 ────────────────────────────────────────────────────────
  await expectError(
    '合并异常（任务不存在/非本人）→ 403 统一错误不泄露存在性',
    () =>
      realFetch(`${base}/${apiPrefix}/uploads/${randomUUID()}/merge`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileHash: createHash('sha256').update('x').digest('hex') }),
      }),
    { status: 403, code: 403 },
  );

  const chunkSize = 5 * MB;
  const totalChunks = 5;
  const size = 21 * MB;
  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileKey: createHash('sha256').update(`merge-err-${suffix}`).digest('hex'),
      name: '合并异常.pdf',
      size,
      mime: 'application/pdf',
      chunkSize,
      totalChunks,
      chunkHashes: Array.from({ length: totalChunks }, (_, i) =>
        createHash('sha256').update(`chunk-${i}`).digest('hex'),
      ),
      lastModified: 0,
    }),
  });
  const initBody = await initRes.json();
  const uploadId = initBody.data?.uploadId;
  assert(
    initRes.status === 200 && initBody.code === 0 && typeof uploadId === 'string',
    '合并异常前置：初始化上传任务成功',
  );

  // 先传第 0 片把任务推进到 UPLOADING（INIT 状态合并会先命中 1010 状态冲突）
  const firstChunk = Buffer.alloc(chunkSize, 0x61);
  const firstChunkHash = createHash('sha256').update(firstChunk).digest('hex');
  const chunkRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${uploadId}/chunks?index=0&hash=${firstChunkHash}`,
    {
      method: 'POST',
      headers: {
        Cookie: cookie,
        [csrfHeaderName]: csrfToken,
        Origin: base,
        'Content-Type': 'application/octet-stream',
      },
      body: firstChunk,
    },
  );
  const chunkBody = await chunkRes.json();
  assert(
    chunkRes.status === 200 && chunkBody.code === 0,
    '合并异常前置：上传第 0 片后任务进入 UPLOADING',
  );

  const expectedMissing = '1,2,3,4';
  const missingMerge = await expectError(
    '合并异常（缺失分片）→ 409 + 仅安全业务明细 missingChunkIndexes',
    () =>
      realFetch(`${base}/${apiPrefix}/uploads/${uploadId}/merge`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileHash: createHash('sha256').update('overall').digest('hex') }),
      }),
    {
      status: 409,
      code: 1005,
      allowObjectData: true,
      dataCheck: (body) =>
        Array.isArray(body?.data?.missingChunkIndexes) &&
        body.data.missingChunkIndexes.join(',') === expectedMissing,
    },
  );
  assert(
    missingMerge?.body?.data?.missingChunkIndexes?.join(',') === expectedMissing &&
      /[\u4e00-\u9fff]/.test(missingMerge?.body?.message ?? ''),
    '缺失分片列表为精确升序索引且提示为中文可操作文案',
  );
  const [resAfterMergeErr] = await connection.execute(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(Number(resAfterMergeErr[0].c) === 2, '合并异常未产生新资源记录（仅保留两条存储异常夹具）');

  console.log(
    `T-13.4 统一错误响应不泄露信息探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.2 / §6.4）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (connection) {
    if (tableRenamed) {
      try {
        await connection.execute(`RENAME TABLE ${renamedTable} TO resources`);
      } catch (err) {
        console.error(`恢复 resources 表失败：${err.message}`);
      }
    }
    try {
      await connection.execute(
        'DELETE uc FROM upload_chunks uc JOIN upload_tasks ut ON uc.upload_id = ut.id WHERE ut.uploader_id = ?',
        [username],
      );
      await connection.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  if (!child.killed) child.kill('SIGTERM');
  await Promise.race([childClosed, new Promise((r) => setTimeout(r, 3000))]);
  try {
    rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.error(`清理隔离存储目录失败：${err.message}`);
  }
}
