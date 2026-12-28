#!/usr/bin/env node
/**
 * T-10.4 下载行为写操作日志探针（FR-43 / FR-60）
 *
 * 启动真实后端（3162），验证：
 * 1. 完整下载成功写入 DOWNLOAD_SUCCESS（操作人、资源名、IP、结果）
 * 2. 连续 20 次 Range 拖动在 30 秒窗口内合并，仅新增 1 条成功日志
 * 3. 416 越界与 404 不存在均写入 DOWNLOAD_FAIL，且 416 重复请求不刷屏
 * 4. 不同用户下载同一资源各自记录（去重键含 userId）
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-download-audit.mjs`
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
const port = 3162;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_dlaudit_a_${suffix}`;
const userB = `__probe_dlaudit_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-download-audit-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const content = Buffer.from('ARKIV_DOWNLOAD_AUDIT_CONTENT_2026\n'.repeat(64));
const fixtures = [
  {
    key: 'own',
    name: '报告.txt',
    id: `${userA}_own`,
    storedName: `${suffix}-own.txt`,
    uploaderId: userA,
  },
  {
    key: 'other',
    name: '他人资料.txt',
    id: `${userB}_other`,
    storedName: `${suffix}-other.txt`,
    uploaderId: userB,
  },
  {
    key: 'range',
    name: '拖动测试.mp4',
    id: `${userA}_range`,
    storedName: `${suffix}-range.mp4`,
    uploaderId: userA,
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

async function login(username) {
  const csrfInit = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfInit.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfInit.headers.get('set-cookie')?.split(';')[0] ?? '';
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
    cookieValue(res.headers.get('set-cookie'), process.env.SESSION_COOKIE_NAME || 'arkiv_session'),
  )}`;
}

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
for (const item of fixtures) writeFileSync(join(storageRoot, item.storedName), content);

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
child.stdout.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text && /write_failed|error|warn/i.test(text)) console.error(`[server:${port}] ${text}`);
});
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
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, passwordHash],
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
        content.length,
        item.key === 'range' ? 'video/mp4' : 'text/plain',
        item.key === 'range' ? '.mp4' : '.txt',
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(content).digest('hex'),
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
  const cookieA = await login(userA);
  const cookieB = await login(userB);
  const downloadUrl = (id) => `${base}/${apiPrefix}/resources/${id}/download`;
  const readAudit = async (userId) => {
    const [rows] = await connection.execute(
      `SELECT user_id, actor, action, resource_name, ip, result, detail
       FROM audit_logs
       WHERE (user_id = ? OR actor = ?) AND action IN ('DOWNLOAD_SUCCESS', 'DOWNLOAD_FAIL')
       ORDER BY id ASC`,
      [userId, userId],
    );
    return rows;
  };
  const waitForAudit = async (userId, count) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rows = await readAudit(userId);
      if (rows.length >= count) return rows;
      await tick(30);
    }
    return readAudit(userId);
  };

  // 1. 完整下载成功
  const full = await realFetch(downloadUrl(fixtures[0].id), { headers: { Cookie: cookieA } });
  await full.arrayBuffer();
  let rowsA = await waitForAudit(userA, 1);
  assert(full.status === 200 && rowsA.length === 1, '完整下载写入 1 条 DOWNLOAD_SUCCESS');
  assert(
    rowsA[0].user_id === userA &&
      rowsA[0].actor === userA &&
      rowsA[0].resource_name === '报告.txt' &&
      rowsA[0].ip &&
      rowsA[0].result === 'SUCCESS' &&
      rowsA[0].action === 'DOWNLOAD_SUCCESS',
    '成功日志包含操作人、资源名、IP、结果',
  );

  // 2. 连续 20 次 Range 拖动合并记录（换用独立资源，避免与完整下载同窗口合并）
  for (let i = 0; i < 20; i++) {
    const start = i * 16;
    const res = await realFetch(downloadUrl(fixtures[2].id), {
      headers: { Cookie: cookieA, Range: `bytes=${start}-${start + 15}` },
    });
    await res.arrayBuffer();
  }
  rowsA = await waitForAudit(userA, 2);
  assert(
    rowsA.length === 2 &&
      rowsA[1].action === 'DOWNLOAD_SUCCESS' &&
      rowsA[1].resource_name === '拖动测试.mp4' &&
      rowsA[1].detail.includes('Range'),
    '20 次 Range 拖动仅新增 1 条合并成功日志，不刷屏',
  );

  // 3. 416 越界与 404 不存在写失败日志
  for (let i = 0; i < 5; i++) {
    const res = await realFetch(downloadUrl(fixtures[0].id), {
      headers: { Cookie: cookieA, Range: `bytes=${content.length + 100}-` },
    });
    assert(i === 0 ? res.status === 416 : true, '越界 Range 返回 416');
  }
  const missing = await realFetch(downloadUrl(`${userA}_missing`), {
    headers: { Cookie: cookieA },
  });
  assert(missing.status === 404, '不存在资源下载返回 404');
  rowsA = await waitForAudit(userA, 4);
  const failRows = rowsA.filter((row) => row.action === 'DOWNLOAD_FAIL');
  assert(
    failRows.length === 2 &&
      failRows.some((row) => row.detail.includes('416')) &&
      failRows.some((row) => row.detail.includes('1012')),
    '416 与 404 失败均记录 DOWNLOAD_FAIL，且 5 次 416 合并为 1 条',
  );

  // 4. 不同用户下载同一资源分别记录
  const byB = await realFetch(downloadUrl(fixtures[0].id), { headers: { Cookie: cookieB } });
  await byB.arrayBuffer();
  const rowsB = await waitForAudit(userB, 1);
  assert(
    byB.status === 200 &&
      rowsB.length === 1 &&
      rowsB[0].user_id === userB &&
      rowsB[0].actor === userB &&
      rowsB[0].resource_name === '报告.txt',
    '用户 B 下载 A 的资源独立写入 B 的成功日志',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id IN (?, ?)', [userA, userB]);
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?)',
        [userA, userB, userA, userB],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [userA, userB]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}

if (failures.length || process.exitCode) {
  console.error(`T-10.4 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-10.4 探针全部通过（FR-43 / FR-60）');
}
