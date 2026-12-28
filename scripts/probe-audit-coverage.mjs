#!/usr/bin/env node
/**
 * T-12.1 日志写入服务统一埋点覆盖探针（FR-60）
 *
 * 启动真实后端（3170），逐个触发 6 类业务事件并核对 audit_logs：
 * 1. 登录/登出：LOGIN_SUCCESS / LOGIN_FAIL / LOGOUT
 * 2. 上传完成：UPLOAD_COMPLETE（直传）
 * 3. 下载：DOWNLOAD_SUCCESS
 * 4. 删除：RESOURCE_DELETE
 * 5. 账号变更：USER_CREATE / USER_STATUS_UPDATE / USER_PASSWORD_RESET / CHANGE_PASSWORD
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-audit-coverage.mjs`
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
const port = 3170;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_auditcov_s_${suffix}`;
const createdUser = `__probe_auditcov_c_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-audit-coverage-${suffix}`);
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

  async function call(path, { method = 'GET', body, form, csrfInfo, sessionCookie } = {}) {
    const headers = {};
    if (csrfInfo) {
      headers['X-CSRF-Token'] = csrfInfo.token;
      headers.Cookie = sessionCookie ? `${csrfInfo.cookie}; ${sessionCookie}` : csrfInfo.cookie;
    } else if (sessionCookie) {
      headers.Cookie = sessionCookie;
    }
    if (body) headers['Content-Type'] = 'application/json';
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method,
      headers,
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

  // 1. 登录失败 / 登录成功
  const badLogin = await login(superUser, 'WrongPassword#2026');
  const okLogin = await login(superUser, password);
  assert(badLogin.status === 401 && okLogin.status === 200, '登录失败与登录成功均触发');
  const superCookie = sessionOf(okLogin);
  const csrfInfo = await csrf();

  // 2. 账号变更：创建子管理员、停用、启用、改密、重置密码
  const created = await call('/admin/users', {
    method: 'POST',
    body: { username: createdUser },
    csrfInfo,
    sessionCookie: superCookie,
  });
  const initialPassword = created.body?.data?.initialPassword;
  assert(created.status === 201 && typeof initialPassword === 'string', '创建子管理员成功');

  const disable = await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'DISABLED' },
    csrfInfo,
    sessionCookie: superCookie,
  });
  const enable = await call(`/admin/users/${createdUser}/status`, {
    method: 'PATCH',
    body: { status: 'ACTIVE' },
    csrfInfo,
    sessionCookie: superCookie,
  });
  assert(disable.status === 200 && enable.status === 200, '停用与启用子管理员成功');

  const subLogin = await login(createdUser, initialPassword);
  const subCookie = sessionOf(subLogin);
  const newPassword = 'ProbeChanged#2026';
  const changePwd = await call('/auth/change-password', {
    method: 'POST',
    body: { oldPassword: initialPassword, newPassword, confirmPassword: newPassword },
    csrfInfo,
    sessionCookie: subCookie,
  });
  assert(changePwd.status === 200, '子管理员修改自己密码成功');

  const resetPwd = await call(`/admin/users/${createdUser}/reset-password`, {
    method: 'POST',
    csrfInfo,
    sessionCookie: superCookie,
  });
  assert(resetPwd.status === 200, '超管重置子管理员密码成功');

  // 3. 上传完成（直传）
  const content = Buffer.from('AUDIT COVERAGE CONTENT\n', 'utf8');
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), '审计覆盖.txt');
  const uploaded = await call('/uploads/direct', {
    method: 'POST',
    form,
    csrfInfo,
    sessionCookie: superCookie,
  });
  const resourceId = uploaded.body?.data?.id;
  assert(
    uploaded.status === 200 &&
      uploaded.body?.data?.sha256 === createHash('sha256').update(content).digest('hex'),
    '小文件直传完成并校验字节一致',
  );

  // 4. 下载
  const downloadRes = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/download`, {
    headers: { Cookie: superCookie },
  });
  const downloaded = Buffer.from(await downloadRes.arrayBuffer());
  assert(downloadRes.status === 200 && downloaded.equals(content), '鉴权下载字节一致');

  // 5. 删除
  const deleted = await call(`/resources/${resourceId}`, {
    method: 'DELETE',
    csrfInfo,
    sessionCookie: superCookie,
  });
  assert(deleted.status === 200 && deleted.body?.data?.deleted === true, '资源删除成功');

  // 6. 登出
  const logout = await call('/auth/logout', {
    method: 'POST',
    csrfInfo,
    sessionCookie: superCookie,
  });
  assert(logout.status === 200, '登出成功');

  // 核对 6 类事件对应的 10 个 action 均有记录
  const expectedActions = [
    'LOGIN_FAIL',
    'LOGIN_SUCCESS',
    'USER_CREATE',
    'USER_STATUS_UPDATE',
    'CHANGE_PASSWORD',
    'USER_PASSWORD_RESET',
    'UPLOAD_COMPLETE',
    'DOWNLOAD_SUCCESS',
    'RESOURCE_DELETE',
    'LOGOUT',
  ];
  const readCounts = async () => {
    const [rows] = await connection.execute(
      `SELECT action, COUNT(*) AS cnt FROM audit_logs
       WHERE user_id IN (?, ?) OR actor IN (?, ?) GROUP BY action`,
      [superUser, createdUser, superUser, createdUser],
    );
    return Object.fromEntries(rows.map((r) => [r.action, Number(r.cnt)]));
  };
  let counts = await readCounts();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && expectedActions.some((action) => !counts[action])) {
    await tick(30);
    counts = await readCounts();
  }
  for (const action of expectedActions) {
    assert((counts[action] ?? 0) > 0, `审计覆盖 ${action}（${counts[action] ?? 0} 条）`);
  }
  console.log(`审计事件覆盖统计：${JSON.stringify(counts)}`);

  console.log(
    `T-12.1 统一埋点覆盖探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-60 六类事件）'}`,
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
