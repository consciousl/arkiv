#!/usr/bin/env node
/**
 * T-13.1 全接口鉴权与归属校验批量探测（§6.2 / §3 / §8.13）
 *
 * 启动真实后端（3175），对全部 26 个路由做矩阵探测：
 * 1. 3 个公开路由（/health、/auth/csrf、/auth/login）按设计放行
 * 2. 22 个需登录路由匿名请求全部 401（写请求带 CSRF，避免先命中 CSRF 403）
 * 3. 子管理员越权访问超管归属资源/上传任务、超管专属接口全部 403；批量删除逐条 forbidden
 * 4. 篡改签名 cookie 返回 401
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-route-auth-matrix.mjs`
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
const port = 3175;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_matrix_s_${suffix}`;
const subUser = `__probe_matrix_u_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-route-auth-matrix-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const fileContent = Buffer.from('ROUTE AUTH MATRIX CONTENT\n');
const storedName = `${suffix}-matrix.txt`;
const resourceId = `${superUser}_res`;
const uploadId = `${suffix}-1111-4111-8111-111111111111`;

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
    [superUser, 'SUPER_ADMIN'],
    [subUser, 'SUB_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
    );
  }
  await connection.execute(
    `INSERT INTO resources
      (id, original_name, stored_name, relative_path, size, mime, extension,
       file_key, content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      resourceId,
      '归属矩阵.txt',
      storedName,
      storedName,
      fileContent.length,
      'text/plain',
      '.txt',
      createHash('sha256').update(`${suffix}|res`).digest('hex'),
      createHash('sha256').update(fileContent).digest('hex'),
      '',
      superUser,
    ],
  );
  await connection.execute(
    `INSERT INTO upload_tasks
      (id, uploader_id, file_key, original_name, mime, size, chunk_size, total_chunks,
       relative_target_path, temp_dir, status, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INIT', DATE_ADD(NOW(3), INTERVAL 24 HOUR), NOW(3), NOW(3))`,
    [
      uploadId,
      superUser,
      createHash('sha256').update(`${suffix}|task`).digest('hex'),
      '归属任务.pdf',
      'application/pdf',
      21 * 1024 * 1024,
      5 * 1024 * 1024,
      5,
      storedName,
      uploadId,
    ],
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
  async function call(method, path, { body, form, csrfInfo, cookie, rawCookie } = {}) {
    const headers = {};
    if (csrfInfo) {
      headers['X-CSRF-Token'] = csrfInfo.token;
      headers.Cookie = cookie ? `${csrfInfo.cookie}; ${cookie}` : csrfInfo.cookie;
    } else if (cookie) {
      headers.Cookie = cookie;
    } else if (rawCookie) {
      headers.Cookie = rawCookie;
    }
    if (body) headers['Content-Type'] = 'application/json';
    const res = await realFetch(`${base}/${apiPrefix}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : form,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  // 用真实 fetch 拿登录 session（保留 set-cookie）
  async function loginFull(username) {
    const info = await csrf();
    const res = await realFetch(`${base}/${apiPrefix}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': info.token,
        Cookie: info.cookie,
        Origin: base,
      },
      body: JSON.stringify({ username, password }),
    });
    const session = `${cookieName}=${encodeURIComponent(cookieValue(res.headers.get('set-cookie'), cookieName))}`;
    return { status: res.status, cookie: session, csrf: info };
  }

  const csrfInfo = await csrf();
  const health = await realFetch(`${base}/health`);
  assert(health.status === 200, '公开 /health 放行');
  assert((await csrf()).token.length > 0, '公开 /api/auth/csrf 放行');
  const badLogin = await call('POST', '/auth/login', {
    body: { username: superUser, password: 'wrong' },
    csrfInfo,
  });
  assert(badLogin.status === 401, '公开 /api/auth/login 按凭证校验返回 401');

  // 24 个需登录路由匿名探测（写请求带 CSRF，确保命中 AuthGuard 而非 CSRF）
  const protectedRoutes = [
    ['GET', '/auth/me'],
    [
      'POST',
      '/auth/change-password',
      { body: { oldPassword: 'a', newPassword: 'b', confirmPassword: 'b' } },
    ],
    ['POST', '/auth/logout'],
    ['GET', '/resources'],
    ['GET', '/resources/uploaders'],
    ['GET', `/resources/${resourceId}/preview`],
    ['GET', `/resources/${resourceId}/content`],
    ['GET', `/resources/${resourceId}/download`],
    ['DELETE', `/resources/${resourceId}`],
    ['DELETE', '/resources/batch', { body: { ids: [resourceId] } }],
    ['GET', '/uploads/config'],
    ['POST', '/uploads/init', { body: {} }],
    ['POST', `/uploads/${uploadId}/chunks`],
    ['POST', `/uploads/${uploadId}/merge`, { body: {} }],
    ['POST', `/uploads/${uploadId}/cancel`],
    ['GET', `/uploads/${uploadId}/progress`],
    ['POST', '/uploads/direct'],
    ['GET', '/audit/logs'],
    ['GET', '/admin/users'],
    ['POST', '/admin/users', { body: { username: 'any' } }],
    ['PATCH', `/admin/users/${subUser}/status`, { body: { status: 'DISABLED' } }],
    ['POST', `/admin/users/${subUser}/reset-password`],
    ['DELETE', `/admin/users/${subUser}`],
  ];
  const unauthorized = [];
  for (const [method, path, opts = {}] of protectedRoutes) {
    const res = await call(method, path, { ...opts, csrfInfo });
    if (res.status !== 401) unauthorized.push(`${method} ${path} -> ${res.status}`);
  }
  assert(
    unauthorized.length === 0,
    `${protectedRoutes.length} 个需登录路由匿名请求全部 401${unauthorized.length ? `：${unauthorized.join('; ')}` : ''}`,
  );

  const sub = await loginFull(subUser);
  assert(sub.status === 200, '子管理员登录成功');
  const tampered = `${sub.cookie.slice(0, -3)}xxx`;
  const tamperedRes = await call('GET', '/auth/me', { rawCookie: tampered });
  assert(tamperedRes.status === 401, '篡改签名 cookie 返回 401');

  const adminOnly = [
    ['GET', '/audit/logs'],
    ['GET', '/admin/users'],
    ['POST', '/admin/users', { body: { username: 'forbidden_user' } }],
    ['PATCH', `/admin/users/${superUser}/status`, { body: { status: 'DISABLED' } }],
    ['POST', `/admin/users/${superUser}/reset-password`],
    ['DELETE', `/admin/users/${superUser}`],
  ];
  const forbidden = [];
  for (const [method, path, opts = {}] of adminOnly) {
    const res = await call(method, path, { ...opts, csrfInfo: sub.csrf, cookie: sub.cookie });
    if (res.status !== 403) forbidden.push(`${method} ${path} -> ${res.status}`);
  }
  assert(
    forbidden.length === 0,
    `${adminOnly.length} 个超管专属接口子管理员全部 403${forbidden.length ? `：${forbidden.join('; ')}` : ''}`,
  );

  const ownershipRoutes = [
    ['DELETE', `/resources/${resourceId}`, {}],
    ['POST', `/uploads/${uploadId}/chunks`, {}],
    ['POST', `/uploads/${uploadId}/merge`, { body: { fileHash: 'a'.repeat(64) } }],
    ['POST', `/uploads/${uploadId}/cancel`, {}],
    ['GET', `/uploads/${uploadId}/progress`, {}],
  ];
  const ownershipFailures = [];
  for (const [method, path, opts = {}] of ownershipRoutes) {
    const res = await call(method, path, { ...opts, csrfInfo: sub.csrf, cookie: sub.cookie });
    if (res.status !== 403) ownershipFailures.push(`${method} ${path} -> ${res.status}`);
  }
  assert(
    ownershipFailures.length === 0,
    `${ownershipRoutes.length} 个归属敏感接口子管理员全部 403${ownershipFailures.length ? `：${ownershipFailures.join('; ')}` : ''}`,
  );

  const batchRes = await call('DELETE', '/resources/batch', {
    body: { ids: [resourceId] },
    csrfInfo: sub.csrf,
    cookie: sub.cookie,
  });
  assert(
    batchRes.status === 200 &&
      batchRes.body?.data?.items?.[0]?.status === 'forbidden' &&
      batchRes.body?.data?.succeeded === 0,
    '批量删除他人资源逐条 forbidden 且 succeeded=0',
  );

  const [residual] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    resourceId,
  ]);
  const [taskResidual] = await connection.execute('SELECT id FROM upload_tasks WHERE id = ?', [
    uploadId,
  ]);
  assert(
    residual.length === 1 && taskResidual.length === 1 && existsSync(join(storageRoot, storedName)),
    '越权探测未修改任何资源、任务与磁盘文件',
  );

  console.log(
    `T-13.1 全接口鉴权走查探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.2 / §3 / §8.13）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM upload_chunks WHERE upload_id = ?', [uploadId]);
      await connection.execute('DELETE FROM upload_tasks WHERE id = ?', [uploadId]);
      await connection.execute('DELETE FROM resources WHERE id = ?', [resourceId]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?)',
        [superUser, subUser, superUser, subUser],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [
        superUser,
        subUser,
      ]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [superUser, subUser]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
