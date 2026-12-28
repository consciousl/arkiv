#!/usr/bin/env node
/**
 * T-11.6 删除写操作日志与状态反馈探针（FR-60 / §6.6）
 *
 * 启动真实后端（3169），验证：
 * 1. 单条删除成功 / 越权失败 / 批量部分失败 / 批量全成功 / 超管删除均写 RESOURCE_DELETE 日志
 * 2. 日志包含时间、操作人、操作类型、资源名、IP、结果与逐条摘要
 * 3. 前端 confirmDelete 三态反馈（成功/部分成功/全失败）对齐逐条结果
 * 4. 隔离目录一致性巡检异常数 0
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-delete-audit.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3169;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_delaud_a_${suffix}`;
const userB = `__probe_delaud_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-delete-audit-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const fileContent = Buffer.from('DELETE_AUDIT_CONTENT\n');
const contentHash = createHash('sha256').update(fileContent).digest('hex');
const storedName = `${suffix}-shared.txt`;
const fixtures = [
  { id: `${userA}_a1`, name: 'A1.txt', uploaderId: userA },
  { id: `${userA}_a2`, name: 'A2.txt', uploaderId: userA },
  { id: `${userB}_b1`, name: 'B1.txt', uploaderId: userB },
  { id: `${userB}_b2`, name: 'B2.txt', uploaderId: userB },
];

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
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, storedName), fileContent);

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
  const hash = await bcrypt.hash(password, 8);
  for (const [username, role] of [
    [userA, 'SUB_ADMIN'],
    [userB, 'SUPER_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
    );
  }
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < fixtures.length; i++) {
    const f = fixtures[i];
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        f.id,
        f.name,
        storedName,
        storedName,
        fileContent.length,
        'text/plain',
        '.txt',
        createHash('sha256').update(`${suffix}|${f.id}`).digest('hex'),
        contentHash,
        '',
        f.uploaderId,
        new Date(baseTime + i * 1000),
      ],
    );
  }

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

  async function login(username) {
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
    const sessionCookie = `${sessionName}=${encodeURIComponent(
      cookieValue(loginRes.headers.get('set-cookie'), sessionName),
    )}`;
    assert(loginRes.ok, `${username} 登录成功`);
    return { cookie: `${sessionCookie}; ${csrfCookie}`, csrfToken };
  }

  async function deleteRequest(path, auth, body) {
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'DELETE',
      headers: {
        Cookie: auth.cookie,
        'X-CSRF-Token': auth.csrfToken,
        Origin: base,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }

  async function readAudit(userId) {
    const [rows] = await connection.execute(
      `SELECT created_at, user_id, actor, action, resource_name, ip, result, detail
       FROM audit_logs WHERE action = 'RESOURCE_DELETE' AND user_id = ? ORDER BY created_at, id`,
      [userId],
    );
    return rows;
  }
  async function waitForAudit(userId, count) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rows = await readAudit(userId);
      if (rows.length >= count) return rows;
      await tick(30);
    }
    return readAudit(userId);
  }

  const authA = await login(userA);
  const authB = await login(userB);

  // 1. 单条删除成功
  const single = await deleteRequest(`/resources/${userA}_a1`, authA);
  let rowsA = await waitForAudit(userA, 1);
  assert(single.status === 200 && rowsA.length === 1, '单条删除写入 1 条 RESOURCE_DELETE 日志');
  assert(
    rowsA[0].created_at &&
      rowsA[0].user_id === userA &&
      rowsA[0].actor === userA &&
      rowsA[0].action === 'RESOURCE_DELETE' &&
      rowsA[0].resource_name === 'A1.txt' &&
      rowsA[0].ip &&
      rowsA[0].result === 'SUCCESS',
    '成功日志包含时间、操作人、操作类型、资源名、IP、结果',
  );

  // 2. 越权删除失败（需记录资源名与失败结果）
  const forbidden = await deleteRequest(`/resources/${userB}_b1`, authA);
  rowsA = await waitForAudit(userA, 2);
  assert(
    forbidden.status === 403 &&
      rowsA.length === 2 &&
      rowsA[1].result === 'FAIL' &&
      rowsA[1].resource_name === 'B1.txt' &&
      rowsA[1].detail.includes('code=403'),
    '越权删除写入 FAIL 日志并含资源名与错误码',
  );

  // 3. 批量混合：部分成功、部分失败
  const mixed = await deleteRequest('/resources/batch', authA, {
    ids: [`${userA}_a2`, `${userB}_b1`, 'missing-id'],
  });
  rowsA = await waitForAudit(userA, 3);
  assert(
    mixed.status === 200 &&
      rowsA.length === 3 &&
      rowsA[2].result === 'FAIL' &&
      rowsA[2].resource_name === 'A2.txt' &&
      rowsA[2].detail.includes('成功 1 项，失败 2 项') &&
      rowsA[2].detail.includes('forbidden') &&
      rowsA[2].detail.includes('not_found'),
    '批量删除写入汇总日志并含逐条结果与已删资源名',
  );

  // 4. 超管批量全成功
  const batchOk = await deleteRequest('/resources/batch', authB, { ids: [`${userB}_b2`] });
  const rowsB = await waitForAudit(userB, 1);
  assert(
    batchOk.status === 200 &&
      rowsB.length === 1 &&
      rowsB[0].result === 'SUCCESS' &&
      rowsB[0].actor === userB &&
      rowsB[0].resource_name === 'B2.txt' &&
      rowsB[0].detail.includes('成功 1 项，失败 0 项'),
    '超管批量全成功写入 SUCCESS 日志',
  );

  // 5. 超管单条删除他人资源
  const adminSingle = await deleteRequest(`/resources/${userB}_b1`, authB);
  const rowsBAfter = await waitForAudit(userB, 2);
  assert(
    adminSingle.status === 200 &&
      rowsBAfter.length === 2 &&
      rowsBAfter[1].result === 'SUCCESS' &&
      rowsBAfter[1].resource_name === 'B1.txt',
    '超管删除写入 SUCCESS 日志并含资源名',
  );

  // 6. 前端三态反馈与逐条结果对齐（静态核查）
  const pageSource = readFileSync(
    join(ROOT, 'apps', 'web', 'src', 'pages', 'ResourcesPage.tsx'),
    'utf8',
  );
  const confirmFn = pageSource.slice(
    pageSource.indexOf('async function confirmDelete'),
    pageSource.indexOf('const selectedItems'),
  );
  assert(
    confirmFn.includes('message.success') &&
      confirmFn.includes('message.warning') &&
      confirmFn.includes('message.error') &&
      confirmFn.includes('result.succeeded') &&
      confirmFn.includes('result.failed') &&
      confirmFn.includes('item.message'),
    '前端成功/部分成功/全失败提示与逐条结果一致',
  );

  // 7. 一致性巡检
  const consistency = spawn(
    process.execPath,
    [join(ROOT, 'scripts', 'check-consistency.mjs'), '--json'],
    {
      cwd: ROOT,
      env: { ...process.env, STORAGE_ROOT: storageRoot, STORAGE_TEMP_DIR: tempDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let checkOut = '';
  consistency.stdout.on('data', (chunk) => {
    checkOut += String(chunk);
  });
  const checkCode = await new Promise((resolveCode) => consistency.on('close', resolveCode));
  const report = JSON.parse(checkOut);
  assert(checkCode === 0 && report.anomalies.length === 0, '隔离目录一致性巡检异常数 0');

  console.log(
    `T-11.6 删除写操作日志与状态反馈探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-60 / §6.6）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id IN (?, ?)', [userA, userB]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?)',
        [userA, userB, userA, userB],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [userA, userB]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
