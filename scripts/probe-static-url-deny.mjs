#!/usr/bin/env node
/**
 * T-10.5 静态 URL 不可访问验证（FR-41 / §8.13 / T-0.8）
 *
 * 启动真实后端（3163），放置含特征标记的隔离文件与真实资源，验证：
 * 1. 常见静态路径猜测（storage/temp/uploads/files/static/public/assets/media 等）均 404/401，响应体不含文件内容
 * 2. 真实存储名、相对路径与 URL 编码穿越均无法绕过登录取到文件
 * 3. 未登录访问 /download 与 /content 返回 401；已登录访问未注册 /api 路由返回 404
 * 4. 源码静态核查：未挂载 express.static / serveStatic / useStaticAssets
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-static-url-deny.mjs`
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
const port = 3163;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_static_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-static-url-deny-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const SECRET = 'ARKIV_STATIC_SECRET_2026_DO_NOT_EXPOSE';
const storedName = `${suffix}-secret.txt`;
const resourceId = `${userA}_secret`;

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

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, storedName), SECRET);
writeFileSync(join(tempDir, `${suffix}-chunk-0`), SECRET);

const guesses = [
  `/${storedName}`,
  `/storage/${storedName}`,
  `/storage/direct/${storedName}`,
  `/api/storage/${storedName}`,
  `/api/files/${storedName}`,
  `/api/uploads/${storedName}`,
  `/api/download/${storedName}`,
  `/uploads/${storedName}`,
  `/files/${storedName}`,
  `/static/${storedName}`,
  `/public/${storedName}`,
  `/assets/${storedName}`,
  `/media/${storedName}`,
  `/temp/${suffix}-chunk-0`,
  `/api/temp/${suffix}-chunk-0`,
  `/api/resources/${encodeURIComponent(storedName)}/download`,
  `/api/resources/${encodeURIComponent('../storage/' + storedName)}/download`,
  `/api/resources/${encodeURIComponent('%2e%2e/storage/' + storedName)}/download`,
  `/api/resources/${encodeURIComponent(resourceId)}/download/../../storage/${storedName}`,
];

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
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, passwordHash],
  );
  await connection.execute(
    `INSERT INTO resources
     (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
      content_hash, remark, uploader_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [
      resourceId,
      '秘密.txt',
      storedName,
      storedName,
      Buffer.byteLength(SECRET),
      'text/plain',
      '.txt',
      createHash('sha256').update(resourceId).digest('hex'),
      createHash('sha256').update(SECRET).digest('hex'),
      '',
      userA,
    ],
  );

  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const health = await realFetch(`${base}/health`);
      if (health.ok) break;
    } catch {
      // 启动中
    }
    await tick(100);
  }

  // 1. 匿名访问：所有猜测路径均不得返回文件内容
  let blocked = 0;
  for (const path of guesses) {
    const res = await realFetch(`${base}${path}`);
    const body = await res.text();
    if ((res.status === 401 || res.status === 404) && !body.includes(SECRET)) blocked++;
    else console.error(`未拦截：${path} → ${res.status}`);
  }
  assert(blocked === guesses.length, `匿名访问 ${guesses.length} 条静态/绕过猜测路径全部拦截`);

  // 2. 已登录访问猜测路径仍不得通过静态 URL 取到文件
  const csrfInit = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfInit.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfInit.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username: userA, password }),
  });
  assert(loginRes.ok, '探针账号登录成功');
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  let blockedAuthed = 0;
  for (const path of guesses) {
    const res = await realFetch(`${base}${path}`, { headers: { Cookie: sessionCookie } });
    const body = await res.text();
    if ((res.status === 401 || res.status === 404) && !body.includes(SECRET)) blockedAuthed++;
    else console.error(`已登录仍未拦截：${path} → ${res.status}`);
  }
  assert(
    blockedAuthed === guesses.length,
    `已登录访问 ${guesses.length} 条猜测路径全部 404 且不泄露文件内容`,
  );

  // 3. 匿名访问真实鉴权接口 401；已登录走 /download 可正常获取
  const anonDownload = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/download`);
  const anonContent = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/content`);
  assert(
    anonDownload.status === 401 && anonContent.status === 401,
    '未登录访问 /download 与 /content 均 401',
  );
  const okDownload = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/download`, {
    headers: { Cookie: sessionCookie },
  });
  assert(
    okDownload.status === 200 && (await okDownload.text()) === SECRET,
    '仅经鉴权 /download 可获取原始字节',
  );

  // 4. 源码静态核查
  const sources = [
    'apps/server/src/main.ts',
    'apps/server/src/app.module.ts',
    'apps/server/src/common/security/register-security.middleware.ts',
  ].map((rel) => readFileSync(join(ROOT, rel), 'utf8'));
  assert(
    sources.every(
      (code) => !/\b(?:express\.static|useStaticAssets|serveStatic|serve-static)\b/.test(code),
    ),
    '服务端未挂载任何静态目录托管中间件',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        userA,
        userA,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [userA]);
      await connection.execute('DELETE FROM users WHERE id = ?', [userA]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-10.5 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-10.5 探针全部通过（FR-41 / §8.13）');
}
