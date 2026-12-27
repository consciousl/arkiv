#!/usr/bin/env node
/**
 * T-3.2 登录接口端到端探针（FR-01 / FR-60 / §6.2 限流）
 *
 * 覆盖：CSRF 校验、账号不存在/停用/密码错返回一致性、响应耗时量级、
 * 正确登录与签名 cookie、登录限流 429、audit_logs 写入与敏感信息不落库/日志。
 * 探针账号统一使用 __probe_login_ 前缀，结束后清理自身数据，不触碰业务数据。
 *
 * 用法：后端启动后 `node scripts/probe-login.mjs`（失败退出码 1）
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

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8')).database;
const db = {
  host: process.env.DB_HOST || defaults.host,
  port: Number(process.env.DB_PORT || defaults.port),
  name: process.env.DB_NAME || defaults.name,
  user: process.env.DB_USER || defaults.user,
  password: process.env.DB_PASSWORD || defaults.password,
};
const baseUrl = `http://${process.env.SERVER_HOST || '127.0.0.1'}:${process.env.SERVER_PORT || 3000}`;
const apiPrefix = process.env.API_PREFIX || defaults.apiPrefix || 'api';
const rounds = Number(process.env.PASSWORD_HASH_ROUNDS || 12);
const loginMax = Number(process.env.RATE_LIMIT_LOGIN_MAX || 10);

const suffix = `${Date.now()}_${process.pid}`;
const activeUser = `__probe_login_active_${suffix}`;
const disabledUser = `__probe_login_disabled_${suffix}`;
const unknownUser = `__probe_login_unknown_${suffix}`;
const password = 'ProbePass#2026';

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

async function login(payload, csrfToken, csrfCookie, extraHeaders = {}) {
  const started = performance.now();
  const res = await fetch(`${baseUrl}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...(csrfCookie ? { Cookie: csrfCookie } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  const elapsedMs = performance.now() - started;
  const body = await res.json();
  return { status: res.status, body, elapsedMs, setCookie: res.headers.get('set-cookie') };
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
    [activeUser, activeUser, hash, 'SUB_ADMIN', 'ACTIVE', 1, new Date()],
  );
  await connection.execute(
    'INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [disabledUser, disabledUser, hash, 'SUB_ADMIN', 'DISABLED', 1, new Date()],
  );

  const csrfRes = await fetch(`${baseUrl}/${apiPrefix}/auth/csrf`);
  const csrfBody = await csrfRes.json();
  const csrfToken = csrfBody?.data?.csrfToken;
  const csrfCookie = (csrfRes.headers.get('set-cookie') || '').split(';')[0];
  assert(
    csrfRes.status === 200 && typeof csrfToken === 'string' && csrfToken.length >= 32,
    'GET /api/auth/csrf 下发 token',
  );

  // 1. CSRF 缺失被拒，且不消耗登录限流桶
  const noCsrf = await login({ username: activeUser, password }, '', csrfCookie);
  assert(noCsrf.status === 403 && noCsrf.body.code === 403, '无 CSRF token 的登录被 403 拒绝');

  // 2. 三类失败返回完全一致
  const failUnknown = await login({ username: unknownUser, password }, csrfToken, csrfCookie);
  const failWrong = await login(
    { username: activeUser, password: 'WrongPass#2026' },
    csrfToken,
    csrfCookie,
  );
  const failDisabled = await login({ username: disabledUser, password }, csrfToken, csrfCookie);
  const sameBody = (r) =>
    r.status === 401 &&
    r.body.code === 1011 &&
    r.body.message === '账号或密码错误' &&
    r.body.data === null;
  assert(
    sameBody(failUnknown) && sameBody(failWrong) && sameBody(failDisabled),
    '账号不存在 / 密码错误 / 已停用：401 + 相同错误码与提示',
  );
  assert(
    JSON.stringify([failUnknown.body, failWrong.body, failDisabled.body]) ===
      JSON.stringify([failUnknown.body, failUnknown.body, failUnknown.body]),
    '三类失败响应体逐字节一致（不泄露账号存在性）',
  );

  // 3. 耗时量级一致（Dummy 哈希已预热，各采样 2 次）
  const timesUnknown = [];
  const timesWrong = [];
  for (let i = 0; i < 2; i += 1) {
    timesUnknown.push(
      (await login({ username: unknownUser, password }, csrfToken, csrfCookie)).elapsedMs,
    );
    timesWrong.push(
      (await login({ username: activeUser, password: 'WrongPass#2026' }, csrfToken, csrfCookie))
        .elapsedMs,
    );
  }
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const mu = avg(timesUnknown);
  const mw = avg(timesWrong);
  const ratio = Math.max(mu, mw) / Math.max(1, Math.min(mu, mw));
  assert(
    ratio < 2,
    `耗时量级一致：不存在 ${mu.toFixed(1)}ms / 密码错 ${mw.toFixed(1)}ms（比值 ${ratio.toFixed(2)}）`,
  );

  // 4. 正确登录：下发签名 cookie、不返回哈希、last_login_at 更新
  const success = await login({ username: activeUser, password }, csrfToken, csrfCookie);
  const sessionCookie = cookieValue(success.setCookie, 'arkiv_session');
  assert(
    success.status === 200 &&
      success.body.code === 0 &&
      success.body.data?.user?.username === activeUser &&
      success.body.data?.user?.role === 'SUB_ADMIN' &&
      success.setCookie?.includes('HttpOnly') &&
      /SameSite=Lax/i.test(success.setCookie ?? '') &&
      decodeURIComponent(sessionCookie).split('.').length === 2,
    `正确登录返回 200 + 用户信息 + HttpOnly/SameSite 签名 cookie（status=${success.status}, setCookie=${success.setCookie ?? 'null'}）`,
  );
  assert(
    !JSON.stringify(success.body).includes(hash) &&
      !JSON.stringify(success.body).includes(password),
    '响应不含密码或哈希',
  );

  // 5. 会话 cookie 通过认证，无 cookie 被 401
  const [userRow] = await connection.query('SELECT last_login_at FROM users WHERE id = ?', [
    activeUser,
  ]);
  assert(userRow[0]?.last_login_at instanceof Date, '登录成功更新 last_login_at');

  const protectedNoCookie = await fetch(`${baseUrl}/${apiPrefix}/__probe_unknown_route`, {
    method: 'GET',
  });
  const protectedWithCookie = await fetch(`${baseUrl}/${apiPrefix}/__probe_unknown_route`, {
    method: 'GET',
    headers: { Cookie: `arkiv_session=${sessionCookie}` },
  });
  assert(protectedNoCookie.status === 401, '未登录访问受保护 API 返回 401');
  const [sessionRows] = await connection.query(
    'SELECT token_hash, expires_at FROM sessions WHERE user_id = ?',
    [activeUser],
  );
  const cookieToken = decodeURIComponent(sessionCookie).split('.')[0];
  const cookieHash = createHash('sha256').update(cookieToken).digest('hex');
  assert(
    protectedWithCookie.status === 404,
    `携带登录 cookie 访问受保护 API 通过认证（实际 ${protectedWithCookie.status}，sessions=${sessionRows.length}，hashMatch=${sessionRows.some((r) => r.token_hash === cookieHash)}）`,
  );

  // 6. 登录限流：累计达到 loginMax 后返回 429 + Retry-After
  let rateLimited = null;
  for (let i = 0; i < loginMax + 2; i += 1) {
    const res = await login({ username: unknownUser, password }, csrfToken, csrfCookie);
    if (res.status === 429) {
      rateLimited = res;
      break;
    }
  }
  assert(
    rateLimited !== null && rateLimited.body.code === 429,
    `连续失败登录触发 429 限流（阈值 ${loginMax}）`,
  );

  // 7. 操作日志：成功/失败均落库，字段完整，不含明文密码
  const [logs] = await connection.query(
    'SELECT user_id, actor, action, ip, result, detail FROM audit_logs WHERE actor LIKE ? ORDER BY created_at ASC',
    ['__probe_login_%'],
  );
  const successLogs = logs.filter((l) => l.action === 'LOGIN_SUCCESS' && l.result === 'SUCCESS');
  const failLogs = logs.filter((l) => l.action === 'LOGIN_FAIL' && l.result === 'FAIL');
  assert(
    successLogs.length === 1 && successLogs[0].user_id === activeUser,
    '成功登录写入 LOGIN_SUCCESS 操作日志',
  );
  assert(failLogs.length >= 3, `失败登录写入 ${failLogs.length} 条 LOGIN_FAIL 操作日志`);
  assert(
    failLogs.some((l) => l.user_id === null && l.actor === unknownUser && l.ip === '127.0.0.1') &&
      failLogs.some((l) => l.user_id === disabledUser),
    '未知账号 user_id 为 null 且用 actor 记录；停用账号关联 user_id；IP 已记录',
  );
  assert(!JSON.stringify(logs).includes(password), '操作日志不含明文密码');
} catch (err) {
  console.error(`探针执行异常：${err.message}`);
  failures.push('探针执行异常');
} finally {
  if (connection) {
    try {
      await connection.execute('DELETE FROM audit_logs WHERE actor LIKE ?', ['__probe_login_%']);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [activeUser]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [activeUser, disabledUser]);
      console.log('OK  探针数据已清理（audit_logs / sessions / users）');
    } catch (err) {
      console.error(`探针清理失败：${err.message}`);
      failures.push('探针清理失败');
    }
    await connection.end().catch(() => {});
  }
  if (failures.length) {
    console.error(`T-3.2 登录探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-3.2 登录接口探针全部通过（FR-01 / FR-60 / §6.2）');
  }
}
