#!/usr/bin/env node
/**
 * T-10.2 流式输出 + HTTP Range 探针（FR-44 / FR-32 / §6.3）
 *
 * 启动真实后端（3160），验证下载接口：
 * 1. 完整下载 200 与字节一致
 * 2. 单段 Range：bytes=start-end / bytes=start- / bytes=-suffix → 206 + Content-Range 且字节一致
 * 3. 越界 Range → 416 + Content-Range 为 bytes 星号斜杠 size
 * 4. ETag / If-Range 条件请求：匹配 206、不匹配（含 W/ 弱 ETag）200 全量
 * 5. 多段 Range 显式策略：忽略 Range 返回 200 全量；畸形 Range 400
 * 6. 0 字节文件 Range → 416；流式实现无整文件读入 Buffer
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-download-range.mjs`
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
const port = 3160;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_dlrange_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-download-range-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const SIZE = 32 * 1024 * 1024;
const content = Buffer.allocUnsafe(SIZE);
for (let i = 0; i < SIZE; i++) content[i] = (i * 31 + (i >>> 8)) & 0xff;
const hash = createHash('sha256').update(content).digest('hex');
const etag = `"${hash}"`;
const emptyContent = Buffer.alloc(0);
const emptyHash = createHash('sha256').update(emptyContent).digest('hex');

const fixtures = [
  {
    key: 'bin',
    name: '大文件.bin',
    ext: '.bin',
    mime: 'application/octet-stream',
    content,
    hash,
    id: `${userA}_bin`,
    storedName: `${suffix}-bin.bin`,
  },
  {
    key: 'empty',
    name: '空文件.txt',
    ext: '.txt',
    mime: 'text/plain',
    content: emptyContent,
    hash: emptyHash,
    id: `${userA}_empty`,
    storedName: `${suffix}-empty.txt`,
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
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, passwordHash],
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
  const url = `${base}/${apiPrefix}/resources/${fixtures[0].id}/download`;
  const get = (headers = {}) => realFetch(url, { headers: { Cookie: sessionCookie, ...headers } });

  // 1. 完整下载
  {
    const res = await get();
    const body = Buffer.from(await res.arrayBuffer());
    assert(
      res.status === 200 &&
        body.length === SIZE &&
        createHash('sha256').update(body).digest('hex') === hash &&
        res.headers.get('etag') === etag &&
        res.headers.get('accept-ranges') === 'bytes' &&
        res.headers.get('content-range') === null,
      '完整下载 200 且字节/ETag/Accept-Ranges 正确',
    );
  }

  // 2. 单段 Range 三种形态
  const rangeCases = [
    { header: 'bytes=0-1023', start: 0, end: 1023 },
    { header: `bytes=${SIZE - 4096}-`, start: SIZE - 4096, end: SIZE - 1 },
    { header: 'bytes=-8192', start: SIZE - 8192, end: SIZE - 1 },
  ];
  for (const item of rangeCases) {
    const res = await get({ Range: item.header });
    const body = Buffer.from(await res.arrayBuffer());
    assert(
      res.status === 206 &&
        res.headers.get('content-range') === `bytes ${item.start}-${item.end}/${SIZE}` &&
        res.headers.get('content-length') === String(item.end - item.start + 1) &&
        body.equals(content.subarray(item.start, item.end + 1)),
      `Range ${item.header} 返回 206 且字节与区间一致`,
    );
  }

  // 3. 越界 416
  {
    const res = await get({ Range: `bytes=${SIZE}-` });
    assert(
      res.status === 416 &&
        res.headers.get('content-range') === `bytes */${SIZE}` &&
        res.headers.get('accept-ranges') === 'bytes' &&
        res.headers.get('etag') === etag,
      '越界 Range 返回 416 且 Content-Range: bytes */size',
    );
  }

  // 4. ETag / If-Range
  {
    const match = await get({ Range: 'bytes=100-199', 'If-Range': etag });
    assert(
      match.status === 206 &&
        match.headers.get('content-range') === `bytes 100-199/${SIZE}` &&
        Buffer.from(await match.arrayBuffer()).equals(content.subarray(100, 200)),
      'If-Range 匹配强 ETag 时返回 206',
    );
    const mismatch = await get({ Range: 'bytes=100-199', 'If-Range': '"stale-etag"' });
    const mismatchBody = Buffer.from(await mismatch.arrayBuffer());
    assert(
      mismatch.status === 200 &&
        mismatch.headers.get('content-range') === null &&
        mismatchBody.length === SIZE,
      'If-Range 不匹配时忽略 Range 返回完整 200',
    );
    const weak = await get({ Range: 'bytes=100-199', 'If-Range': `W/${etag}` });
    assert(
      weak.status === 200 && Buffer.from(await weak.arrayBuffer()).length === SIZE,
      'If-Range 为弱 ETag 时忽略 Range 返回完整 200',
    );
  }

  // 5. 多段 Range 显式策略与畸形 Range
  {
    const multi = await get({ Range: 'bytes=0-99,200-299' });
    assert(
      multi.status === 200 &&
        multi.headers.get('content-range') === null &&
        Buffer.from(await multi.arrayBuffer()).length === SIZE,
      '多段 Range 策略：忽略 Range 返回完整 200',
    );
    const bad = await get({ Range: 'bytes=abc' });
    const badBody = await bad.json();
    assert(bad.status === 400 && badBody.code === 1001, '畸形 Range 返回 400 / 1001 统一错误体');
  }

  // 6. 0 字节文件 Range
  {
    const res = await realFetch(`${base}/${apiPrefix}/resources/${fixtures[1].id}/download`, {
      headers: { Cookie: sessionCookie, Range: 'bytes=0-10' },
    });
    assert(
      res.status === 416 &&
        res.headers.get('content-range') === 'bytes */0' &&
        res.headers.get('etag') === `"${emptyHash}"`,
      '0 字节文件 Range 返回 416 且 Content-Range: bytes */0',
    );
  }

  // 7. 流式实现静态核查
  const serviceSource = readFileSync(
    join(ROOT, 'apps/server/src/modules/download/download.service.ts'),
    'utf8',
  );
  assert(
    serviceSource.includes('readStream') && !/\b(?:readFileSync|readFile)\s*\(/.test(serviceSource),
    '下载服务仅使用 readStream，无整文件读入 Buffer 路径',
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
  console.error(`T-10.2 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-10.2 探针全部通过（FR-44 / FR-32 / §6.3）');
}
