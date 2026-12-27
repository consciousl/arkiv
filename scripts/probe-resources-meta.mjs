#!/usr/bin/env node
/**
 * T-4.4 元信息落库与唯一存储名探针（FR-15 / FR-16 / Q2）
 *
 * 自包含启动真实后端（3107），覆盖：
 * 1. 连续上传两个同名不同内容文件 → 两条资源记录、两个不同 UUID 存储文件、字节各自正确
 * 2. 数据库元信息完整（原始名/大小/类型/上传者/时间/备注/相对路径/摘要/file_key，group_id 未启用）
 * 3. file_key 与共享算法逐字一致；lastModified 参与计算
 * 4. 完全相同文件重复上传 → 409 冲突且无重复记录/磁盘残留
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-meta.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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
const storageRoot = resolve(ROOT, rawConfig.storage.root);
const port = 3107;
const base = `http://127.0.0.1:${port}`;
const username = `__probe_meta_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';
const storedFiles = [];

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

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name);
}

function pdfContent(tag) {
  return Buffer.from(`%PDF-1.4\n% ${tag}\n` + tag.repeat(64), 'utf8');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function expectedFileKey(name, size, lastModified, contentHash) {
  const input = [
    name.trim().toLowerCase(),
    Math.trunc(size),
    Math.trunc(lastModified),
    contentHash,
  ].join('|');
  return sha256Hex(input);
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  // T-4.4 验收重复上传 409；T-4.5 秒传开关默认开启，此处显式关闭保持稳定语义
  env: { ...process.env, SERVER_PORT: String(port), INSTANT_UPLOAD_ENABLED: 'false' },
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
  });
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  const cookieHeader = `${csrfCookie}; ${sessionCookie}`;

  const upload = (content, filename, lastModified, remark) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'application/pdf' }), filename);
    form.append('lastModified', String(lastModified));
    form.append('remark', remark);
    return realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrfToken },
      body: form,
    });
  };

  const contentA = pdfContent('ALPHA');
  const contentB = pdfContent('BRAVO');
  const lastModified = 1700000000000;

  const resA = await upload(contentA, '季度报告.pdf', lastModified, '第一版');
  const bodyA = await resA.json();
  const resB = await upload(contentB, '季度报告.pdf', lastModified, '第二版');
  const bodyB = await resB.json();
  const a = bodyA.data ?? {};
  const b = bodyB.data ?? {};
  if (a.storedName) storedFiles.push(a.storedName);
  if (b.storedName) storedFiles.push(b.storedName);

  const hashA = createHash('sha256').update(contentA).digest('hex');
  const hashB = createHash('sha256').update(contentB).digest('hex');

  assert(
    resA.status === 200 &&
      resB.status === 200 &&
      a.id &&
      b.id &&
      a.id !== b.id &&
      a.storedName !== b.storedName &&
      a.originalName === '季度报告.pdf' &&
      b.originalName === '季度报告.pdf',
    '两个同名不同内容文件上传成功，产生两条记录与两个不同存储名',
  );
  assert(
    a.sha256 === hashA &&
      b.sha256 === hashB &&
      a.fileKey === expectedFileKey('季度报告.pdf', contentA.length, lastModified, hashA) &&
      b.fileKey === expectedFileKey('季度报告.pdf', contentB.length, lastModified, hashB) &&
      a.fileKey !== b.fileKey,
    '整体摘要与 file_key 与共享算法一致且不同内容必不同',
  );
  assert(
    readFileSync(join(storageRoot, a.storedName)).equals(contentA) &&
      readFileSync(join(storageRoot, b.storedName)).equals(contentB),
    '两个存储文件字节内容各自正确（下载同源）',
  );

  const [rows] = await connection.execute(
    `SELECT id, original_name, stored_name, relative_path, size, mime, extension,
            file_key, content_hash, remark, uploader_id, group_id, created_at
       FROM resources WHERE id IN (?, ?)`,
    [a.id, b.id],
  );
  assert(rows.length === 2, 'resources 表存在两条对应记录');
  const rowA = rows.find((r) => r.id === a.id);
  const rowB = rows.find((r) => r.id === b.id);
  assert(
    rowA?.original_name === '季度报告.pdf' &&
      Number(rowA.size) === contentA.length &&
      rowA.mime === 'application/pdf' &&
      rowA.extension === '.pdf' &&
      rowA.uploader_id === username &&
      rowA.relative_path === a.storedName &&
      rowA.stored_name === a.storedName &&
      rowA.content_hash === hashA &&
      rowA.file_key === a.fileKey &&
      rowA.remark === '第一版' &&
      rowA.group_id === null &&
      rowA.created_at instanceof Date &&
      rowB?.remark === '第二版' &&
      rowB.relative_path === b.storedName,
    '元信息完整落库（含备注/相对路径/上传者/时间），group_id 预留未启用',
  );

  // 完全相同文件重复上传 → 409 且无重复记录/磁盘残留
  const beforeDuplicate = new Set(listFiles(storageRoot));
  const dup = await upload(contentA, '季度报告.pdf', lastModified, '重复');
  const dupBody = await dup.json();
  assert(
    dup.status === 409 && dupBody.code === 409,
    `完全相同文件重复上传返回 409（${dupBody.message}）`,
  );
  const addedAfterDup = listFiles(storageRoot).filter((f) => !beforeDuplicate.has(f));
  const [dupRows] = await connection.execute(
    'SELECT COUNT(*) AS cnt FROM resources WHERE uploader_id = ?',
    [username],
  );
  assert(
    addedAfterDup.length === 0 && Number(dupRows[0].cnt) === 2,
    '落库冲突后已落盘文件被清理，无重复资源记录',
  );

  // lastModified 参与 file_key
  const resC = await upload(contentA, '季度报告.pdf', lastModified + 1, '不同修改时间');
  const bodyC = await resC.json();
  if (bodyC.data?.storedName) storedFiles.push(bodyC.data.storedName);
  assert(
    resC.status === 200 &&
      bodyC.data?.fileKey ===
        expectedFileKey('季度报告.pdf', contentA.length, lastModified + 1, hashA) &&
      bodyC.data?.fileKey !== a.fileKey,
    'lastModified 参与 file_key 计算（同名同内容不同修改时间可共存）',
  );

  if (failures.length) {
    console.error(`T-4.4 元信息落库探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.4 元信息落库与唯一存储名探针全部通过（FR-15 / FR-16 / Q2）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  for (const file of storedFiles) {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(join(storageRoot, file));
    } catch {
      // 忽略清理失败
    }
  }
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
}
