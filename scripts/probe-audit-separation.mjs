#!/usr/bin/env node
/**
 * T-12.5 操作日志与应用日志分离核查探针（FR-63 / §6.4）
 *
 * 启动真实后端（3174），LOG_FILE 指向隔离 app.log：
 * 1. 制造一次分片摘要异常，确认 pino 应用日志含 requestId 与错误堆栈
 * 2. 确认同一请求的异常未写入 audit_logs，业务日志无堆栈/SQL/路径噪音
 * 3. 确认正常业务动作（登录）仍写入 audit_logs 且两入口物理分离
 * 4. 静态核查 AuditService 与 AppLoggerService 职责不混用
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-audit-separation.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const apiPrefix = defaults.server?.apiPrefix || 'api';
const cookieName =
  process.env.SESSION_COOKIE_NAME || defaults.session?.cookieName || 'arkiv_session';
const port = 3174;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_sep_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-audit-separation-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const appLogFile = join(isolatedRoot, 'app.log');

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
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
    LOG_FILE: appLogFile,
    LOG_LEVEL: 'info',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

let connection;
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
  assert(loginRes.ok, '探针超管登录成功');
  const cookie = `${csrfCookie}; ${cookieName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), cookieName),
  )}`;

  // 初始化分片任务并制造一次摘要不符异常
  const chunkSize = 5 * 1024 * 1024;
  const totalChunks = 5;
  const size = chunkSize * totalChunks;
  const chunk = Buffer.alloc(chunkSize, 0x41);
  const chunkHash = sha256Hex(chunk);
  const contentHash = sha256Hex(Buffer.alloc(size, 0x41));
  const name = '异常分离测试.pdf';
  const lastModified = 1700000000000;
  const fileKey = sha256Hex(`${name.toLowerCase()}|${size}|${lastModified}|${contentHash}`);
  const initRes = await realFetch(`${base}/${apiPrefix}/uploads/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({
      fileKey,
      name,
      size,
      mime: 'application/pdf',
      lastModified,
      chunkSize,
      totalChunks,
      chunkHashes: Array.from({ length: totalChunks }, () => chunkHash),
    }),
  }).then((r) => r.json());
  assert(initRes.code === 0 && typeof initRes.data?.uploadId === 'string', '分片任务初始化成功');
  if (initRes.code !== 0) throw new Error(`初始化失败：${JSON.stringify(initRes)}`);

  const wrongHash = sha256Hex(Buffer.from('wrong-chunk-content'));
  const badChunkRes = await realFetch(
    `${base}/${apiPrefix}/uploads/${initRes.data.uploadId}/chunks?index=0&hash=${wrongHash}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: chunk,
    },
  );
  const badChunkBody = await badChunkRes.json();
  assert(
    badChunkRes.status >= 400 && badChunkBody.code === 1006,
    `分片摘要异常被拒（HTTP ${badChunkRes.status} / code=${badChunkBody.code}）`,
  );
  const requestId = badChunkRes.headers.get('x-request-id') ?? '';

  // pino 异步写盘，轮询等待异常日志落盘
  let logText = '';
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (existsSync(appLogFile)) logText = readFileSync(appLogFile, 'utf8');
    if (logText.includes('http.exception') && logText.includes('stack')) break;
    await tick(30);
  }
  const exceptionLines = logText
    .split('\n')
    .filter((line) => line.includes('http.exception'))
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const matchingLine = exceptionLines.find((line) => !requestId || line.requestId === requestId);
  assert(
    exceptionLines.length > 0 &&
      typeof matchingLine?.stack === 'string' &&
      matchingLine.stack.includes('AppError'),
    '应用日志含 http.exception 与错误堆栈（AppError）',
  );
  assert(
    Boolean(requestId) && matchingLine?.requestId === requestId,
    '应用日志可用 requestId 串联该异常请求',
  );

  const [auditRows] = await connection.execute(
    'SELECT action, result, detail FROM audit_logs WHERE user_id = ? OR actor = ?',
    [username, username],
  );
  const actions = auditRows.map((r) => r.action);
  assert(actions.includes('LOGIN_SUCCESS'), '正常业务动作（登录成功）仍写入 audit_logs');
  assert(
    !actions.some((action) => /chunk|upload|exception|error/i.test(action)) &&
      auditRows.every((r) => !String(r.detail ?? '').includes('AppError:')),
    '分片异常未写入 audit_logs（无异常噪音）',
  );
  assert(
    auditRows.every(
      (r) =>
        !String(r.detail ?? '').includes('at async') &&
        !String(r.detail ?? '').includes('SELECT ') &&
        !String(r.detail ?? '').includes('E:\\'),
    ),
    '操作日志不含堆栈、SQL 或磁盘路径',
  );

  const auditSource = readFileSync(
    join(ROOT, 'apps', 'server', 'src', 'modules', 'audit', 'audit.service.ts'),
    'utf8',
  );
  const loggerSource = readFileSync(
    join(ROOT, 'apps', 'server', 'src', 'common', 'logging', 'app-logger.service.ts'),
    'utf8',
  );
  const codeLines = (source) =>
    source
      .split('\n')
      .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'));
  const auditCode = codeLines(auditSource);
  const loggerCode = codeLines(loggerSource);
  assert(
    auditCode.some((line) => line.includes('auditLog.create')) &&
      !auditCode.some((line) => /\bpino\b/.test(line)),
    'AuditService 仅写 audit_logs，不写 pino 应用日志',
  );
  assert(
    loggerCode.some((line) => /\bpino\b/.test(line)) &&
      !loggerCode.some((line) => line.includes('auditLog')),
    'AppLoggerService 仅写 pino 应用日志，不写 audit_logs',
  );
  assert(
    existsSync(appLogFile) && readFileSync(appLogFile, 'utf8').includes('"app":"arkiv"'),
    '两类日志检索入口物理分离：应用日志落文件、操作日志落 MySQL',
  );

  console.log(
    `T-12.5 操作日志与应用日志分离核查探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-63 / §6.4）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
        [username],
      );
      await connection.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [username]);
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
  rmSync(isolatedRoot, { recursive: true, force: true });
}
