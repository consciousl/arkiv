#!/usr/bin/env node
/**
 * T-3.4 /auth/me 接口端到端探针（FR-02 / 附录 D）
 *
 * 覆盖：未登录 401、有效会话返回角色与改密标记、禁用账号会话实时失效、
 * 登出后 401、响应体不含密码哈希。探针账号统一 __probe_me_ 前缀并自动清理。
 *
 * 用法：后端启动后 `node scripts/probe-me.mjs`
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
const username = `__probe_me_${suffix}`;
const password = 'ProbeMe#2026';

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

async function post(path, { body, csrfToken, csrfCookie, sessionCookie } = {}) {
  const res = await fetch(`${baseUrl}/${apiPrefix}${path}`, {
    method: 'POST',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(csrfCookie || sessionCookie
        ? {
            Cookie: [
              csrfCookie,
              sessionCookie ? `${cookieName}=${encodeURIComponent(sessionCookie)}` : '',
            ]
              .filter(Boolean)
              .join('; '),
          }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json(), setCookie: res.headers.get('set-cookie') };
}

async function getMe(sessionCookie) {
  const res = await fetch(`${baseUrl}/${apiPrefix}/auth/me`, {
    method: 'GET',
    headers: sessionCookie ? { Cookie: `${cookieName}=${encodeURIComponent(sessionCookie)}` } : {},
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

  const hash = await bcrypt.hash(password, rounds);
  await connection.execute(
    'INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [username, username, hash, 'SUB_ADMIN', 'ACTIVE', 1, new Date()],
  );

  const anonymous = await getMe('');
  assert(
    anonymous.status === 401 && anonymous.body.code === 401,
    '未登录 GET /api/auth/me 返回 401',
  );

  const csrfRes = await fetch(`${baseUrl}/${apiPrefix}/auth/csrf`);
  const csrfBody = await csrfRes.json();
  const csrfToken = csrfBody?.data?.csrfToken;
  const csrfCookie = (csrfRes.headers.get('set-cookie') || '').split(';')[0];
  const login = await post('/auth/login', { body: { username, password }, csrfToken, csrfCookie });
  const sessionCookie = cookieValue(login.setCookie, cookieName);
  assert(login.status === 200 && !!sessionCookie, '登录取得会话 cookie');

  const me = await getMe(sessionCookie);
  const user = me.body?.data?.user;
  assert(
    me.status === 200 &&
      me.body.code === 0 &&
      user?.id === username &&
      user?.username === username &&
      user?.role === 'SUB_ADMIN' &&
      user?.mustChangePassword === true,
    'GET /api/auth/me 返回 id/username/role/mustChangePassword',
  );
  assert(
    !JSON.stringify(me.body).includes(hash) &&
      !JSON.stringify(me.body).includes('password_hash') &&
      !JSON.stringify(me.body).includes(password),
    '响应不含 passwordHash 或明文密码',
  );

  // 停用用户后，已存在的会话应立即失效（实时查库）
  await connection.execute('UPDATE users SET status = ? WHERE id = ?', ['DISABLED', username]);
  const disabled = await getMe(sessionCookie);
  assert(disabled.status === 401, '账号停用后已有会话调用 /auth/me 立即 401');
  await connection.execute('UPDATE users SET status = ? WHERE id = ?', ['ACTIVE', username]);

  // 重新登录并登出，再查 /auth/me
  const relogin = await post('/auth/login', {
    body: { username, password },
    csrfToken,
    csrfCookie,
  });
  const secondCookie = cookieValue(relogin.setCookie, cookieName);
  const logout = await post('/auth/logout', { csrfToken, csrfCookie, sessionCookie: secondCookie });
  assert(logout.status === 200, '登出成功');
  const afterLogout = await getMe(secondCookie);
  assert(afterLogout.status === 401, '登出后旧 cookie 调用 /auth/me 返回 401');
} catch (err) {
  console.error(`探针执行异常：${err.message}`);
  failures.push('探针执行异常');
} finally {
  if (connection) {
    try {
      await connection.execute('DELETE FROM audit_logs WHERE actor LIKE ?', ['__probe_me_%']);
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
    console.error(`T-3.4 /auth/me 探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-3.4 /auth/me 接口探针全部通过（FR-02）');
  }
}
