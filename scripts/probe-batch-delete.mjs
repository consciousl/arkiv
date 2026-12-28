#!/usr/bin/env node
/**
 * T-11.3 批量删除接口探针（FR-55 / §6.2）
 *
 * 启动真实后端（3166，RATE_LIMIT_UPLOAD_MAX=5），验证：
 * 1. 未登录 401、缺 CSRF 403；非法 ids（空/超 100/非字符串）400
 * 2. 混合本人/他人/不存在 ID：只删本人的，逐条返回 deleted/forbidden/not_found 与原因
 * 3. 超管批量可删他人资源；重复 ID 去重；秒传共享引用计数
 * 4. 批量删除复用 upload 限流桶，超限 429 + Retry-After
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-batch-delete.mjs`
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
const port = 3166;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_bdel_a_${suffix}`;
const userB = `__probe_bdel_b_${suffix}`;
const userC = `__probe_bdel_c_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-batch-delete-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const content = Buffer.from(`ARKIV_BATCH_DELETE_${suffix}`);
const sharedContent = Buffer.from(`ARKIV_BATCH_SHARED_${suffix}`);
const fixtures = [
  {
    key: 'a1',
    name: 'A1.txt',
    id: `${userA}_a1`,
    storedName: `${suffix}-a1.txt`,
    uploaderId: userA,
    content,
  },
  {
    key: 'a2',
    name: 'A2.txt',
    id: `${userA}_a2`,
    storedName: `${suffix}-a2.txt`,
    uploaderId: userA,
    content,
  },
  {
    key: 'b1',
    name: 'B1.txt',
    id: `${userB}_b1`,
    storedName: `${suffix}-b1.txt`,
    uploaderId: userB,
    content,
  },
  {
    key: 'sharedA',
    name: '共享A.txt',
    id: `${userA}_shared`,
    storedName: `${suffix}-shared.txt`,
    uploaderId: userA,
    content: sharedContent,
  },
  {
    key: 'sharedB',
    name: '共享B.txt',
    id: `${userB}_shared`,
    storedName: `${suffix}-shared.txt`,
    uploaderId: userB,
    content: sharedContent,
  },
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
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
for (const item of fixtures) {
  writeFileSync(join(storageRoot, item.storedName), item.content);
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
    RATE_LIMIT_UPLOAD_MAX: '5',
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
  for (const [username, role] of [
    [userA, 'SUB_ADMIN'],
    [userB, 'SUB_ADMIN'],
    [userC, 'SUPER_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, passwordHash, role],
    );
  }
  for (const item of fixtures) {
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
      [
        item.id,
        item.name,
        item.storedName,
        item.storedName,
        item.content.length,
        'text/plain',
        '.txt',
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(item.content).digest('hex'),
        '',
        item.uploaderId,
      ],
    );
  }

  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const health = await realFetch(`${base}/health`);
      if (health.ok) break;
    } catch {
      // 启动中
    }
    await tick(100);
  }
  const csrfInit = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfInit.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfInit.headers.get('set-cookie')?.split(';')[0] ?? '';
  const login = async (username) => {
    const res = await realFetch(`${base}/${apiPrefix}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
        Cookie: csrfCookie,
      },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) throw new Error(`登录失败：${username}`);
    return `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
      cookieValue(
        res.headers.get('set-cookie'),
        process.env.SESSION_COOKIE_NAME || 'arkiv_session',
      ),
    )}`;
  };
  const cookieA = await login(userA);
  const cookieB = await login(userB);
  const cookieC = await login(userC);
  const batch = (ids, cookie, withCsrf = true) =>
    realFetch(`${base}/${apiPrefix}/resources/batch`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        ...(withCsrf ? { 'X-CSRF-Token': csrfToken } : {}),
        ...(cookie || withCsrf
          ? { Cookie: [cookie, withCsrf ? csrfCookie : ''].filter(Boolean).join('; ') }
          : {}),
      },
      body: JSON.stringify({ ids }),
    });
  const existsInDb = async (id) => {
    const [rows] = await connection.execute('SELECT id FROM resources WHERE id = ?', [id]);
    return rows.length > 0;
  };

  // 1. 认证与 CSRF
  const anon = await batch([fixtures[0].id], '');
  if (anon.status !== 401) console.error('匿名批量删除状态：', anon.status, await anon.text());
  assert(anon.status === 401, '未登录批量删除返回 401');
  const noCsrf = await batch([fixtures[0].id], cookieA, false);
  assert(noCsrf.status === 403, '缺少 CSRF token 的批量删除返回 403');

  // 2. 参数校验（消耗 A 的 3 次限流额度）
  const emptyIds = await batch([], cookieA);
  assert(emptyIds.status === 400 && (await emptyIds.json()).code === 1001, '空 ids 返回 400/1001');
  const tooMany = await batch(
    Array.from({ length: 101 }, (_, i) => `id-${i}`),
    cookieA,
  );
  assert(
    tooMany.status === 400 && (await tooMany.json()).code === 1001,
    '超过 100 条返回 400/1001',
  );
  const badType = await batch([123], cookieA);
  assert(
    badType.status === 400 && (await badType.json()).code === 1001,
    '非字符串 ID 返回 400/1001',
  );

  // 3. 混合本人/他人/不存在 ID（A 的第 4 次）
  const mixed = await batch(
    [fixtures[0].id, fixtures[2].id, fixtures[1].id, `${userA}_missing`, fixtures[0].id],
    cookieA,
  );
  const mixedBody = await mixed.json();
  assert(
    mixed.status === 200 &&
      mixedBody.data.total === 4 &&
      mixedBody.data.succeeded === 2 &&
      mixedBody.data.failed === 2,
    '混合批量请求去重后逐条统计成功/失败',
  );
  assert(
    mixedBody.data.items.map((item) => item.status).join(',') ===
      'deleted,forbidden,deleted,not_found',
    '逐条状态为 deleted/forbidden/deleted/not_found',
  );
  assert(
    !(await existsInDb(fixtures[0].id)) &&
      !existsSync(join(storageRoot, `${suffix}-a1.txt`)) &&
      !(await existsInDb(fixtures[1].id)) &&
      !existsSync(join(storageRoot, `${suffix}-a2.txt`)) &&
      (await existsInDb(fixtures[2].id)) &&
      existsSync(join(storageRoot, `${suffix}-b1.txt`)),
    '仅本人资源被删除，他人资源与磁盘文件完好',
  );

  // 4. 超管批量删除他人资源（独立限流桶）
  const byC = await batch([fixtures[2].id], cookieC);
  const byCBody = await byC.json();
  assert(
    byC.status === 200 &&
      byCBody.data.succeeded === 1 &&
      !(await existsInDb(fixtures[2].id)) &&
      !existsSync(join(storageRoot, `${suffix}-b1.txt`)),
    '超管批量删除 B 的资源成功且磁盘同步清理',
  );

  // 5. 共享物理文件引用计数（A 的第 5 次额度）
  const sharedPath = join(storageRoot, `${suffix}-shared.txt`);
  const sharedA = await batch([fixtures[3].id], cookieA);
  const sharedABody = await sharedA.json();
  assert(
    sharedA.status === 200 &&
      sharedABody.data.items[0].fileDeleted === false &&
      existsSync(sharedPath),
    '批量首条共享引用删除仅减引用，不删物理文件',
  );
  const sharedB = await batch([fixtures[4].id], cookieB);
  const sharedBBody = await sharedB.json();
  assert(
    sharedB.status === 200 &&
      sharedBBody.data.items[0].fileDeleted === true &&
      !existsSync(sharedPath),
    '批量最后一条共享引用删除后清理物理文件',
  );

  // 6. 限流：A 的第 6 次批量请求触发 429
  const limited = await batch([`${userA}_missing`], cookieA);
  assert(
    limited.status === 429 &&
      limited.headers.get('retry-after') &&
      (await limited.json()).code === 429,
    '批量删除超过 upload 桶上限返回 429 + Retry-After',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id IN (?, ?, ?)', [
        userA,
        userB,
        userC,
      ]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?, ?) OR actor IN (?, ?, ?)',
        [userA, userB, userC, userA, userB, userC],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?, ?)', [
        userA,
        userB,
        userC,
      ]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?, ?)', [userA, userB, userC]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-11.3 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-11.3 探针全部通过（FR-55 / §6.2）');
}
