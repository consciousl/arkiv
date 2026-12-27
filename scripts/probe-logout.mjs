#!/usr/bin/env node
/**
 * T-3.3 登出与闲置超时探针（FR-03 / FR-60 / §6.2 会话）
 *
 * 覆盖：未登录登出 401、CSRF 校验、主动登出清 cookie 与撤销 MySQL 会话、
 * 旧 cookie 重放无效、LOGOUT 操作日志；带 --idle 时 waits 超过 SESSION_IDLE_HOURS
 * 复现闲置自动失效（需以 SESSION_IDLE_HOURS=0.01 启动后端）。
 * 探针账号统一使用 __probe_logout_ 前缀，结束后清理自身数据，不触碰业务数据。
 *
 * 用法：后端启动后 `node scripts/probe-logout.mjs [--idle]`
 */
import { createHash } from 'node:crypto';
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
const idleHours = Number(process.env.SESSION_IDLE_HOURS || defaults.session?.idleHours || 8);
const rounds = Number(process.env.PASSWORD_HASH_ROUNDS || 12);
const checkIdle = process.argv.includes('--idle');

const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_logout_${suffix}`;
const password = 'ProbeLogout#2026';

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

function tokenHashOf(sessionCookie) {
  const token = decodeURIComponent(sessionCookie).split('.')[0];
  return createHash('sha256').update(token).digest('hex');
}

function cookieHeader(sessionCookie) {
  return `${cookieName}=${encodeURIComponent(sessionCookie)}`;
}

async function post(path, { body, csrfToken, csrfCookie, sessionCookie } = {}) {
  const res = await fetch(`${baseUrl}/${apiPrefix}${path}`, {
    method: 'POST',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(csrfCookie || sessionCookie
        ? {
            Cookie: [csrfCookie, sessionCookie ? cookieHeader(sessionCookie) : '']
              .filter(Boolean)
              .join('; '),
          }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json(), setCookie: res.headers.get('set-cookie') };
}

async function protectedProbe(sessionCookie) {
  const res = await fetch(`${baseUrl}/${apiPrefix}/__probe_unknown_route`, {
    method: 'GET',
    headers: sessionCookie ? { Cookie: cookieHeader(sessionCookie) } : {},
  });
  return res.status;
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
    [username, username, hash, 'SUB_ADMIN', 'ACTIVE', 0, new Date()],
  );

  const csrfRes = await fetch(`${baseUrl}/${apiPrefix}/auth/csrf`);
  const csrfBody = await csrfRes.json();
  const csrfToken = csrfBody?.data?.csrfToken;
  const csrfCookie = (csrfRes.headers.get('set-cookie') || '').split(';')[0];
  assert(csrfRes.status === 200 && typeof csrfToken === 'string', 'GET /api/auth/csrf 下发 token');

  // 1. 未登录调用登出被 401 拒绝
  const logoutAnonymous = await post('/auth/logout', { csrfToken, csrfCookie });
  assert(logoutAnonymous.status === 401, '未登录调用 POST /api/auth/logout 返回 401');

  // 2. 登录并校验会话可用
  const login = await post('/auth/login', {
    body: { username, password },
    csrfToken,
    csrfCookie,
  });
  const sessionCookie = cookieValue(login.setCookie, cookieName);
  assert(
    login.status === 200 && login.body.code === 0 && !!sessionCookie,
    '登录成功并下发签名会话 cookie',
  );
  assert(
    (await protectedProbe(sessionCookie)) === 404,
    '登出前会话 cookie 通过认证（404=路由未注册）',
  );
  const loggedOutHash = tokenHashOf(sessionCookie);

  // 3. 缺少 CSRF token 的登出被拒，会话仍有效
  const logoutNoCsrf = await post('/auth/logout', { sessionCookie });
  assert(logoutNoCsrf.status === 403, '无 CSRF token 的登出被 403 拒绝');
  assert((await protectedProbe(sessionCookie)) === 404, 'CSRF 失败未误撤销会话');

  // 4. 主动登出：立即撤销会话 + 清 cookie
  const logout = await post('/auth/logout', { csrfToken, csrfCookie, sessionCookie });
  assert(
    logout.status === 200 &&
      logout.body.code === 0 &&
      logout.body.data?.loggedOut === true &&
      logout.setCookie?.startsWith(`${cookieName}=;`) &&
      logout.setCookie?.includes('Max-Age=0') &&
      /HttpOnly/i.test(logout.setCookie ?? ''),
    `主动登出返回 200 且下发清 cookie 指令（status=${logout.status}）`,
  );
  assert(
    (await protectedProbe(sessionCookie)) === 401,
    '登出后旧 cookie 重放访问受保护 API 返回 401',
  );
  const [afterLogout] = await connection.query(
    'SELECT token_hash FROM sessions WHERE token_hash = ?',
    [loggedOutHash],
  );
  assert(afterLogout.length === 0, '登出后 MySQL 会话记录已删除');

  // 5. 操作日志
  const [logs] = await connection.query(
    'SELECT user_id, actor, action, ip, result FROM audit_logs WHERE actor LIKE ? ORDER BY created_at ASC',
    ['__probe_logout_%'],
  );
  const logoutLogs = logs.filter((l) => l.action === 'LOGOUT' && l.result === 'SUCCESS');
  assert(
    logoutLogs.length === 1 &&
      logoutLogs[0].user_id === username &&
      logoutLogs[0].actor === username &&
      logoutLogs[0].ip === '127.0.0.1',
    '登出写入 LOGOUT SUCCESS 操作日志（含 user_id/actor/ip）',
  );

  // 6. 闲置超时复现（需以 SESSION_IDLE_HOURS=0.01 启动，下限 36 秒）
  if (checkIdle) {
    assert(idleHours <= 0.01, `--idle 模式要求 SESSION_IDLE_HOURS <= 0.01（当前 ${idleHours}）`);
    const secondLogin = await post('/auth/login', {
      body: { username, password },
      csrfToken,
      csrfCookie,
    });
    const idleCookie = cookieValue(secondLogin.setCookie, cookieName);
    const idleHash = tokenHashOf(idleCookie);
    assert(secondLogin.status === 200 && !!idleCookie, '闲置超时用例：重新登录取得新会话');
    assert((await protectedProbe(idleCookie)) === 404, '闲置超时前会话有效');
    const waitMs = Math.ceil(idleHours * 3600_000) + 1500;
    console.log(`... 等待 ${waitMs}ms 复现闲置自动失效（SESSION_IDLE_HOURS=${idleHours}）`);
    await new Promise((r) => setTimeout(r, waitMs));
    assert((await protectedProbe(idleCookie)) === 401, '超过闲置时长后会话 cookie 返回 401');
    const [idleRows] = await connection.query(
      'SELECT token_hash FROM sessions WHERE token_hash = ?',
      [idleHash],
    );
    assert(idleRows.length === 0, '闲置超时后 MySQL 会话记录被清理');
  } else {
    console.log('SKIP 闲置超时复现（加 --idle 并以 SESSION_IDLE_HOURS=0.01 启动后端可验）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.message}`);
  failures.push('探针执行异常');
} finally {
  if (connection) {
    try {
      await connection.execute('DELETE FROM audit_logs WHERE actor LIKE ?', ['__probe_logout_%']);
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
    console.error(`T-3.3 登出探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-3.3 登出与闲置超时探针全部通过（FR-03 / FR-60）');
  }
}
