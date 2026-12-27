#!/usr/bin/env node
/**
 * T-3.6 修改自己的密码端到端探针（FR-06 / §6.2 敏感操作）
 *
 * 覆盖：CSRF、原密码错误、两次输入不一致、弱密码、新旧密码相同、
 * 成功改密后旧口令失效/新口令可用、清 must_change_password、
 * 其他会话失效但当前会话保留、操作日志成功/失败与明文不落库。
 * 探针账号统一 __probe_chpwd_ 前缀，结束后清理自身数据。
 *
 * 用法：后端启动后 `node scripts/probe-change-password.mjs`
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const baseUrl = `http://${process.env.SERVER_HOST || '127.0.0.1'}:${process.env.SERVER_PORT || 3000}`;
const apiPrefix = process.env.API_PREFIX || defaults.server?.apiPrefix || 'api';
const cookieName =
  process.env.SESSION_COOKIE_NAME || defaults.session?.cookieName || 'arkiv_session';
const rounds = Number(process.env.PASSWORD_HASH_ROUNDS || 12);

const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_chpwd_${suffix}`;
const initialPassword = 'InitialPass#2026';
const newPassword = 'RenewedPass#2026';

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

async function post(path, { body, csrfToken, cookies = [] } = {}) {
  const res = await fetch(`${baseUrl}/${apiPrefix}${path}`, {
    method: 'POST',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json(), setCookie: res.headers.get('set-cookie') };
}

async function getMe(sessionCookie) {
  const res = await fetch(`${baseUrl}/${apiPrefix}/auth/me`, {
    headers: { Cookie: `${cookieName}=${encodeURIComponent(sessionCookie)}` },
  });
  return { status: res.status, body: await res.json() };
}

let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    allowPublicKeyRetrieval: true,
  });

  const initialHash = await bcrypt.hash(initialPassword, rounds);
  await connection.execute(
    'INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [username, username, initialHash, 'SUB_ADMIN', 'ACTIVE', 1, new Date()],
  );

  const csrfRes = await fetch(`${baseUrl}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json())?.data?.csrfToken;
  const csrfCookie = (csrfRes.headers.get('set-cookie') || '').split(';')[0];

  const loginA = await post('/auth/login', {
    body: { username, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const cookieA = cookieValue(loginA.setCookie, cookieName);
  const loginB = await post('/auth/login', {
    body: { username, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const cookieB = cookieValue(loginB.setCookie, cookieName);
  assert(
    loginA.status === 200 && loginB.status === 200 && cookieA !== cookieB,
    '建立两个独立会话 A/B',
  );

  const sessionCookieA = `${cookieName}=${encodeURIComponent(cookieA)}`;
  const payload = {
    oldPassword: initialPassword,
    newPassword,
    confirmPassword: newPassword,
  };

  // 1. CSRF 校验
  const noCsrf = await post('/auth/change-password', {
    body: payload,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(noCsrf.status === 403, '无 CSRF token 的改密被 403 拒绝');
  assert((await getMe(cookieA)).status === 200, 'CSRF 失败未误撤销会话');

  // 2. 原密码错误
  const wrongOld = await post('/auth/change-password', {
    body: { ...payload, oldPassword: 'WrongOld#2026' },
    csrfToken,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(
    wrongOld.status === 400 && wrongOld.body.message === '原密码错误',
    '原密码错误被拒且提示明确',
  );

  // 3. 两次输入不一致
  const mismatch = await post('/auth/change-password', {
    body: { ...payload, confirmPassword: 'Another#2026' },
    csrfToken,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(
    mismatch.status === 400 && mismatch.body.message.includes('不一致'),
    '两次新密码不一致被拒',
  );

  // 4. 弱密码
  const weak = await post('/auth/change-password', {
    body: { ...payload, newPassword: 'weak', confirmPassword: 'weak' },
    csrfToken,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(weak.status === 400, '不符合强度策略的新密码被拒');

  // 5. 新旧密码相同
  const same = await post('/auth/change-password', {
    body: {
      oldPassword: initialPassword,
      newPassword: initialPassword,
      confirmPassword: initialPassword,
    },
    csrfToken,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(
    same.status === 400 && same.body.message.includes('不能与原密码相同'),
    '新密码与原密码相同被拒',
  );

  // 6. 正确改密
  const success = await post('/auth/change-password', {
    body: payload,
    csrfToken,
    cookies: [csrfCookie, sessionCookieA],
  });
  assert(
    success.status === 200 && success.body.code === 0 && success.body.data?.changed === true,
    '改密成功返回 200',
  );

  const [userRows] = await connection.query(
    'SELECT password_hash, must_change_password FROM users WHERE id = ?',
    [username],
  );
  assert(
    userRows[0]?.password_hash !== initialHash &&
      (await bcrypt.compare(newPassword, userRows[0].password_hash)) &&
      userRows[0]?.must_change_password === 0,
    '库中密码哈希已更新且 must_change_password=0',
  );

  // 7. 旧口令不可登录，新口令可登录
  const loginOld = await post('/auth/login', {
    body: { username, password: initialPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  const loginNew = await post('/auth/login', {
    body: { username, password: newPassword },
    csrfToken,
    cookies: [csrfCookie],
  });
  assert(loginOld.status === 401 && loginNew.status === 200, '旧口令无法登录、新口令可登录');

  // 8. 其他会话失效，当前会话保留
  assert((await getMe(cookieA)).status === 200, '当前会话 A 保留（改密后不立即掉线）');
  assert((await getMe(cookieB)).status === 401, '其他会话 B 立即失效');

  // 9. 操作日志
  const [logs] = await connection.query(
    'SELECT action, result, detail FROM audit_logs WHERE actor LIKE ?',
    ['__probe_chpwd_%'],
  );
  const failLogs = logs.filter((l) => l.action === 'CHANGE_PASSWORD' && l.result === 'FAIL');
  const okLogs = logs.filter((l) => l.action === 'CHANGE_PASSWORD' && l.result === 'SUCCESS');
  assert(
    failLogs.length >= 1 &&
      okLogs.length === 1 &&
      !JSON.stringify(logs).includes(initialPassword) &&
      !JSON.stringify(logs).includes(newPassword),
    'CHANGE_PASSWORD 成功/失败均写操作日志且不含明文密码',
  );
} catch (err) {
  console.error(`探针执行异常：${err.message}`);
  failures.push('探针执行异常');
} finally {
  if (connection) {
    try {
      await connection.execute('DELETE FROM audit_logs WHERE actor LIKE ?', ['__probe_chpwd_%']);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
      console.log('OK  探针数据已清理（audit_logs / sessions / users）');
    } catch (err) {
      console.error(`探针清理失败：${err.message}`);
      failures.push('探针清理失败');
    }
    await connection.end().catch(() => {});
  }
  if (failures.length) {
    console.error(`T-3.6 改密探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-3.6 修改自己的密码探针全部通过（FR-06 / §6.2）');
  }
}
