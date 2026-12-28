#!/usr/bin/env node
/**
 * T-10.1 下载接口与原始文件名还原探针（FR-40 / FR-41 / FR-38）
 *
 * 启动真实后端（3159），验证：
 * 1. 未登录下载 401；不存在资源 404 且响应体统一
 * 2. 中文/空格/特殊字符/emoji 文件名的 Content-Disposition 正确编码且无响应头注入
 * 3. 下载字节与源文件 SHA-256 完全一致、Content-Type 正确、流式响应头齐全
 * 4. DB 大小与磁盘不一致时 409 且不泄露磁盘路径
 * 5. 前端集中下载入口指向 /api/resources/:id/download
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-download-filename.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
const port = 3159;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_dlname_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-download-filename-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const fixtures = [
  {
    key: 'cn',
    name: '中文 文件名 (v1) #标签%.txt',
    ext: '.txt',
    mime: 'text/plain',
    content: randomBytes(64 * 1024),
  },
  {
    key: 'pdf',
    name: 'report_2026-12-28.pdf',
    ext: '.pdf',
    mime: 'application/pdf',
    content: randomBytes(96 * 1024),
  },
  {
    key: 'special',
    name: 'a"b\\c 表格.csv',
    ext: '.csv',
    mime: 'text/csv',
    content: randomBytes(32 * 1024),
  },
  {
    key: 'emoji',
    name: 'emoji🎉数据.csv',
    ext: '.csv',
    mime: 'text/csv',
    content: randomBytes(16 * 1024),
  },
].map((item) => ({
  ...item,
  id: `${userA}_${item.key}`,
  storedName: `${suffix}-${item.key}${item.ext}`,
  hash: createHash('sha256').update(item.content).digest('hex'),
}));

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
for (const item of fixtures) writeFileSync(join(storageRoot, item.storedName), item.content);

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
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, hash],
  );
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
        item.mime,
        item.ext,
        createHash('sha256').update(item.id).digest('hex'),
        item.hash,
        '',
        userA,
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

  // 1. 未登录 401
  const anonymous = await realFetch(`${base}/${apiPrefix}/resources/${fixtures[0].id}/download`);
  assert(anonymous.status === 401, '未登录下载返回 401');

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

  // 2. 逐文件下载还原原始文件名与字节
  for (const item of fixtures) {
    const res = await realFetch(`${base}/${apiPrefix}/resources/${item.id}/download`, {
      headers: { Cookie: sessionCookie },
    });
    const body = Buffer.from(await res.arrayBuffer());
    const disposition = res.headers.get('content-disposition') ?? '';
    const expectedStar = `filename*=UTF-8''${encodeURIComponent(item.name)}`;
    assert(
      res.status === 200 &&
        disposition.startsWith('attachment;') &&
        disposition.includes(expectedStar) &&
        !/[\r\n]/.test(disposition),
      `${item.key}：Content-Disposition 正确还原原始文件名且不注入响应头`,
    );
    assert(
      body.length === item.content.length &&
        createHash('sha256').update(body).digest('hex') === item.hash,
      `${item.key}：下载字节与源文件 SHA-256 一致（${body.length} B）`,
    );
    assert(
      res.headers.get('content-type') === item.mime &&
        res.headers.get('content-length') === String(item.content.length),
      `${item.key}：Content-Type / Content-Length 正确`,
    );
    assert(
      res.headers.get('accept-ranges') === 'bytes' &&
        res.headers.get('cache-control') === 'private, no-store' &&
        res.headers.get('etag') === `"${item.hash}"`,
      `${item.key}：流式响应头（Accept-Ranges / Cache-Control / ETag）齐全`,
    );
  }

  // 3. 不存在资源与大小不一致
  const missing = await realFetch(`${base}/${apiPrefix}/resources/${userA}_missing/download`, {
    headers: { Cookie: sessionCookie },
  });
  const missingBody = await missing.json();
  assert(
    missing.status === 404 && missingBody.code === 1012 && missingBody.data === null,
    '不存在资源返回统一 404 与 1012 错误体',
  );
  await connection.execute('UPDATE resources SET size = size + 1 WHERE id = ?', [fixtures[0].id]);
  const mismatch = await realFetch(`${base}/${apiPrefix}/resources/${fixtures[0].id}/download`, {
    headers: { Cookie: sessionCookie },
  });
  const mismatchBody = await mismatch.json();
  assert(
    mismatch.status === 409 &&
      mismatchBody.code === 409 &&
      !JSON.stringify(mismatchBody).includes(storageRoot),
    'DB 大小与磁盘不一致返回 409 且不泄露磁盘路径',
  );

  // 4. 前端集中入口
  const apiSource = readFileSync(join(ROOT, 'apps/web/src/api/preview.ts'), 'utf8');
  const pageSource = readFileSync(join(ROOT, 'apps/web/src/pages/ResourcesPage.tsx'), 'utf8');
  assert(
    apiSource.includes('/api/resources/${encodeURIComponent(id)}/download') &&
      pageSource.includes('resourceDownloadUrl(row.id)'),
    '前端预览页与列表页统一下载入口指向 /download',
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
  console.error(`T-10.1 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-10.1 探针全部通过（FR-40 / FR-41 / FR-38）');
}
