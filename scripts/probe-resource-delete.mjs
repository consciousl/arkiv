#!/usr/bin/env node
/**
 * T-11.1 单条删除接口与服务端归属校验探针（FR-54 / §3 P04/P05）
 *
 * 启动真实后端（3164），验证：
 * 1. 未登录 DELETE 401；缺 CSRF token 403
 * 2. 子管理员 B 删除 A 的资源返回 403 统一错误体，DB 与磁盘均保留
 * 3. 超管 C 可删除 A 的资源，DB 记录与磁盘文件同步清理
 * 4. 子管理员 A 删除本人资源成功；删除他人资源 403；不存在资源 404/1012
 * 5. 秒传共享引用的物理文件：删一条仅减引用，最后一条删除才删物理文件
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resource-delete.mjs`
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
const port = 3164;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_del_a_${suffix}`;
const userB = `__probe_del_b_${suffix}`;
const userC = `__probe_del_c_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-resource-delete-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const contentA = Buffer.from(`ARKIV_DELETE_A_${suffix}`);
const contentB = Buffer.from(`ARKIV_DELETE_B_${suffix}`);
const sharedContent = Buffer.from(`ARKIV_DELETE_SHARED_${suffix}`);
const fixtures = [
  {
    key: 'a1',
    name: 'A资源1.txt',
    id: `${userA}_a1`,
    storedName: `${suffix}-a1.txt`,
    uploaderId: userA,
    content: contentA,
  },
  {
    key: 'a2',
    name: 'A资源2.txt',
    id: `${userA}_a2`,
    storedName: `${suffix}-a2.txt`,
    uploaderId: userA,
    content: contentB,
  },
  {
    key: 'b1',
    name: 'B资源1.txt',
    id: `${userB}_b1`,
    storedName: `${suffix}-b1.txt`,
    uploaderId: userB,
    content: contentB,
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
writeFileSync(join(storageRoot, `${suffix}-a1.txt`), contentA);
writeFileSync(join(storageRoot, `${suffix}-a2.txt`), contentB);
writeFileSync(join(storageRoot, `${suffix}-b1.txt`), contentB);
writeFileSync(join(storageRoot, `${suffix}-shared.txt`), sharedContent);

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
  const del = (id, cookie, withCsrf = true) =>
    realFetch(`${base}/${apiPrefix}/resources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(withCsrf ? { 'X-CSRF-Token': csrfToken, Cookie: `${cookie}; ${csrfCookie}` } : {}),
      },
    });
  const existsInDb = async (id) => {
    const [rows] = await connection.execute('SELECT id FROM resources WHERE id = ?', [id]);
    return rows.length > 0;
  };

  // 1. 认证与 CSRF
  const anon = await del(fixtures[0].id, '');
  assert(anon.status === 401, '未登录 DELETE 返回 401');
  const noCsrf = await del(fixtures[0].id, cookieA, false);
  assert(noCsrf.status === 403, '缺少 CSRF token 的 DELETE 返回 403');

  // 2. 越权校验
  const bDeleteA = await del(fixtures[0].id, cookieB);
  const bBody = await bDeleteA.json();
  assert(
    bDeleteA.status === 403 && bBody.code === 403 && bBody.data === null,
    '子管理员 B 删除 A 的资源返回 403 统一错误体',
  );
  assert(
    (await existsInDb(fixtures[0].id)) && existsSync(join(storageRoot, `${suffix}-a1.txt`)),
    '越权删除后资源记录与物理文件均保留',
  );

  // 3. 超管可删任意资源
  const cDeleteA = await del(fixtures[0].id, cookieC);
  const cBody = await cDeleteA.json();
  assert(
    cDeleteA.status === 200 &&
      cBody.code === 0 &&
      cBody.data.deleted === true &&
      cBody.data.fileDeleted === true &&
      cBody.data.originalName === 'A资源1.txt',
    '超管删除 A 的资源成功且返回删除结果',
  );
  assert(
    !(await existsInDb(fixtures[0].id)) && !existsSync(join(storageRoot, `${suffix}-a1.txt`)),
    '超管删除后 DB 记录与磁盘文件同步清理',
  );

  // 4. 子管理员删除本人资源；删除他人资源拒绝；不存在 404
  const aDeleteOwn = await del(fixtures[1].id, cookieA);
  assert(
    aDeleteOwn.status === 200 &&
      !(await existsInDb(fixtures[1].id)) &&
      !existsSync(join(storageRoot, `${suffix}-a2.txt`)),
    '子管理员删除本人资源成功且磁盘同步清理',
  );
  const aDeleteB = await del(fixtures[2].id, cookieA);
  assert(
    aDeleteB.status === 403 && (await existsInDb(fixtures[2].id)),
    '子管理员删除他人资源被拒且资源仍在',
  );
  const missing = await del(`${userA}_missing`, cookieA);
  const missingBody = await missing.json();
  assert(missing.status === 404 && missingBody.code === 1012, '删除不存在资源返回 404 / 1012');

  // 5. 秒传共享引用计数
  const sharedPath = join(storageRoot, `${suffix}-shared.txt`);
  const delSharedA = await del(fixtures[3].id, cookieA);
  const delSharedARes = await delSharedA.json();
  assert(
    delSharedA.status === 200 && delSharedARes.data.fileDeleted === false && existsSync(sharedPath),
    '共享物理文件第一条删除仅减引用，不删物理文件',
  );
  const delSharedB = await del(fixtures[4].id, cookieB);
  const delSharedBRes = await delSharedB.json();
  assert(
    delSharedB.status === 200 && delSharedBRes.data.fileDeleted === true && !existsSync(sharedPath),
    '最后一条引用删除后清理共享物理文件',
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
  console.error(`T-11.1 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-11.1 探针全部通过（FR-54 / §3 P04/P05）');
}
