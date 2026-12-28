#!/usr/bin/env node
/**
 * T-12.2 日志字段完整性探针（FR-61 / §6.1）
 *
 * 启动真实后端（3171），触发多类审计事件后：
 * 1. 随机抽查 10 条记录，核对时间、操作人、操作类型、资源名、IP、结果六字段齐全且值正确
 * 2. 核对 UPLOAD_COMPLETE 含操作人用户名与资源名
 * 3. 伪造 X-Forwarded-For，确认 IP 取可信 socket 来源而非伪造头
 * 4. 核对 audit_logs 索引与 §6.1 一致（created_at / user_id / action）
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-audit-fields.mjs`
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
const port = 3171;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_afields_s_${suffix}`;
const createdUser = `__probe_afields_c_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-audit-fields-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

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
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [superUser, superUser, hash],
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

  async function csrf() {
    const res = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
    const token = (await res.json()).data?.csrfToken ?? '';
    const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    return { token, cookie };
  }

  async function call(
    path,
    { method = 'GET', body, form, csrfInfo, sessionCookie, headers = {} } = {},
  ) {
    const reqHeaders = { ...headers };
    if (csrfInfo) {
      reqHeaders['X-CSRF-Token'] = csrfInfo.token;
      reqHeaders.Cookie = sessionCookie ? `${csrfInfo.cookie}; ${sessionCookie}` : csrfInfo.cookie;
    } else if (sessionCookie) {
      reqHeaders.Cookie = sessionCookie;
    }
    if (body) reqHeaders['Content-Type'] = 'application/json';
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method,
      headers: reqHeaders,
      body: body ? JSON.stringify(body) : form,
    });
    return { status: res.status, body: await res.json(), setCookie: res.headers.get('set-cookie') };
  }

  async function login(username, pwd) {
    const info = await csrf();
    return call('/auth/login', {
      method: 'POST',
      body: { username, password: pwd },
      csrfInfo: info,
    });
  }
  function sessionOf(loginRes) {
    return `${cookieName}=${encodeURIComponent(cookieValue(loginRes.setCookie, cookieName))}`;
  }

  const okLogin = await login(superUser, password);
  const superCookie = sessionOf(okLogin);
  const csrfInfo = await csrf();

  const created = await call('/admin/users', {
    method: 'POST',
    body: { username: createdUser },
    csrfInfo,
    sessionCookie: superCookie,
  });
  const initialPassword = created.body?.data?.initialPassword;
  assert(created.status === 201, '创建子管理员成功');

  await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'DISABLED' },
    csrfInfo,
    sessionCookie: superCookie,
  });
  await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'ACTIVE' },
    csrfInfo,
    sessionCookie: superCookie,
  });
  const subLogin = await login(createdUser, initialPassword);
  const newPassword = 'ProbeChanged#2026';
  await call('/auth/change-password', {
    method: 'POST',
    body: { oldPassword: initialPassword, newPassword, confirmPassword: newPassword },
    csrfInfo,
    sessionCookie: sessionOf(subLogin),
  });
  await call(`/admin/users/${createdUser}/reset-password`, {
    method: 'POST',
    csrfInfo,
    sessionCookie: superCookie,
  });

  // 直传携带伪造 X-Forwarded-For，验证 IP 不被伪造头污染
  const content = Buffer.from('AUDIT FIELDS CONTENT\n', 'utf8');
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), '字段核查.txt');
  const uploaded = await call('/uploads/direct', {
    method: 'POST',
    form,
    csrfInfo,
    sessionCookie: superCookie,
    headers: { 'X-Forwarded-For': '203.0.113.99' },
  });
  const resourceId = uploaded.body?.data?.id;
  assert(
    uploaded.status === 200 &&
      uploaded.body?.data?.sha256 === createHash('sha256').update(content).digest('hex'),
    '直传完成并校验字节一致',
  );

  const downloadRes = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/download`, {
    headers: { Cookie: superCookie, 'X-Forwarded-For': '203.0.113.99' },
  });
  await downloadRes.arrayBuffer();
  assert(downloadRes.status === 200, '鉴权下载成功');

  await call(`/resources/${resourceId}`, {
    method: 'DELETE',
    csrfInfo,
    sessionCookie: superCookie,
    headers: { 'X-Forwarded-For': '203.0.113.99' },
  });
  await call('/auth/logout', { method: 'POST', csrfInfo, sessionCookie: superCookie });

  const readRows = async () => {
    const [rows] = await connection.execute(
      `SELECT created_at, user_id, actor, action, resource_name, ip, result
       FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?) ORDER BY created_at, id`,
      [superUser, createdUser, superUser, createdUser],
    );
    return rows;
  };
  let rows = await readRows();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && rows.length < 10) {
    await tick(30);
    rows = await readRows();
  }
  assert(rows.length >= 10, `累计审计记录 ${rows.length} 条，可供随机抽查 10 条`);

  // 确定性伪随机抽取 10 条（按行序做固定步长采样）
  const step = Math.max(1, Math.floor(rows.length / 10));
  const sample = [];
  for (let i = 0; i < rows.length && sample.length < 10; i += step) sample.push(rows[i]);
  const validActions = new Set([
    'LOGIN_SUCCESS',
    'LOGIN_FAIL',
    'LOGOUT',
    'CHANGE_PASSWORD',
    'USER_CREATE',
    'USER_STATUS_UPDATE',
    'USER_PASSWORD_RESET',
    'UPLOAD_COMPLETE',
    'DOWNLOAD_SUCCESS',
    'DOWNLOAD_FAIL',
    'RESOURCE_DELETE',
  ]);
  const validActors = new Set([superUser, createdUser]);
  const resourceActions = new Set(['UPLOAD_COMPLETE', 'DOWNLOAD_SUCCESS', 'RESOURCE_DELETE']);
  const allFieldsOk = sample.every(
    (r) =>
      r.created_at instanceof Date &&
      typeof r.actor === 'string' &&
      r.actor.length > 0 &&
      validActors.has(r.actor) &&
      typeof r.action === 'string' &&
      validActions.has(r.action) &&
      (!resourceActions.has(r.action) ||
        (typeof r.resource_name === 'string' && r.resource_name.length > 0)) &&
      r.ip === '127.0.0.1' &&
      (r.result === 'SUCCESS' || r.result === 'FAIL'),
  );
  assert(allFieldsOk, `随机抽查 ${sample.length} 条记录，六字段齐全且值正确`);

  const uploadRows = rows.filter((r) => r.action === 'UPLOAD_COMPLETE');
  assert(
    uploadRows.length === 1 &&
      uploadRows[0].actor === superUser &&
      uploadRows[0].resource_name === '字段核查.txt' &&
      uploadRows[0].ip === '127.0.0.1' &&
      uploadRows[0].result === 'SUCCESS',
    'UPLOAD_COMPLETE 含操作人用户名、原始文件名与可信 IP',
  );
  assert(
    rows.every((r) => r.ip !== '203.0.113.99'),
    '伪造 X-Forwarded-For 未写入审计 IP',
  );

  const [indexRows] = await connection.execute('SHOW INDEX FROM audit_logs');
  const indexed = new Set(indexRows.map((r) => r.Column_name));
  assert(
    indexed.has('created_at') && indexed.has('user_id') && indexed.has('action'),
    'audit_logs 索引覆盖 created_at / user_id / action（§6.1）',
  );

  console.log(
    `T-12.2 日志字段完整性探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-61 / §6.1）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id IN (?, ?)', [
        superUser,
        createdUser,
      ]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?)',
        [superUser, createdUser, superUser, createdUser],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [
        superUser,
        createdUser,
      ]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [superUser, createdUser]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
