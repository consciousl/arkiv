#!/usr/bin/env node
/**
 * T-8.3 筛选：类型 / 上传者 / 时间范围探针（FR-21）
 *
 * 自包含启动真实后端（3143），在隔离存储目录与测试账号下覆盖：
 * 1. 类型分类、上传者、时间范围单条件与任意组合筛选，total 与结果一致
 * 2. GET /api/resources/uploaders 来自 users 且仅返回 id/username
 * 3. 筛选条件与游标分页叠加不漏项不越界
 * 4. 非法分类/时间/反向时间范围返回 400；EXPLAIN 时间范围走 created_at 索引
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-filters.mjs`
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
const port = 3143;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_filter_a_${suffix}`;
const userB = `__probe_filter_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-filters-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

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

const fixtures = {
  pdf: {
    name: 'a.pdf',
    ext: '.pdf',
    mime: 'application/pdf',
    content: Buffer.from('%PDF-1.4\n% filter\n', 'utf8'),
  },
  png: {
    name: 'a.png',
    ext: '.png',
    mime: 'image/png',
    content: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16, 0x21),
    ]),
  },
  txt: {
    name: 'a.txt',
    ext: '.txt',
    mime: 'text/plain',
    content: Buffer.from('filter text\n', 'utf8'),
  },
  zip: {
    name: 'a.zip',
    ext: '.zip',
    mime: 'application/zip',
    content: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(16, 0x30)]),
  },
};
for (const fixture of Object.values(fixtures)) {
  writeFileSync(join(storageRoot, fixture.name), fixture.content);
}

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
    // 与 Prisma 的 UTC 解释保持一致，避免 MySQL SYSTEM(+8) 导致 created_at 偏移 8 小时
    timezone: 'Z',
  });
  const hash = await bcrypt.hash(password, 8);
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, hash],
    );
  }

  const times = [0, 1, 2, 3, 4, 5].map((i) => new Date(1790000000000 + i * 60_000));
  const rows = [
    ['pdf_a', userA, 'pdf', times[0]],
    ['png_a', userA, 'png', times[1]],
    ['txt_a', userA, 'txt', times[2]],
    ['pdf_b', userB, 'pdf', times[3]],
    ['zip_b', userB, 'zip', times[4]],
    ['zip_a', userA, 'zip', times[5]],
  ];
  for (const [key, uploader, kind, createdAt] of rows) {
    const fixture = fixtures[kind];
    const contentHash = createHash('sha256').update(fixture.content).digest('hex');
    const fileKey = createHash('sha256').update(`${suffix}|${key}`).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${userA}_${key}`,
        `测试_${key}${fixture.ext}`,
        fixture.name,
        fixture.name,
        fixture.content.length,
        fixture.mime,
        fixture.ext,
        fileKey,
        contentHash,
        key,
        uploader,
        createdAt,
      ],
    );
  }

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

  const [explainTime] = await connection.query(
    'EXPLAIN SELECT id, created_at FROM resources WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 10',
    [times[1], times[3]],
  );
  assert(
    ['resources_created_at_idx', 'resources_created_at_id_idx'].includes(explainTime[0].key) &&
      !String(explainTime[0].Extra ?? '').includes('Using filesort'),
    `EXPLAIN 时间范围排序命中 ${explainTime[0].key} 且无 filesort`,
  );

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
    body: JSON.stringify({ username: userA, password }),
  });
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  const cookie = `${csrfCookie}; ${sessionCookie}`;

  async function list(query) {
    const res = await realFetch(`${base}/${apiPrefix}/resources?${query}`, {
      headers: { Cookie: cookie },
    });
    const body = await res.json();
    return { status: res.status, body };
  }

  const keysOf = (body) => (body.data?.items ?? []).map((item) => item.id).sort();

  const byCategory = await list('category=pdf');
  assert(
    byCategory.status === 200 &&
      byCategory.body.data?.total === 2 &&
      JSON.stringify(keysOf(byCategory.body)) ===
        JSON.stringify([`${userA}_pdf_a`, `${userA}_pdf_b`].sort()),
    '类型筛选 category=pdf 返回 2 条且 total 一致',
  );

  const byImage = await list('category=image');
  assert(
    byImage.body.data?.total === 1 && keysOf(byImage.body)[0] === `${userA}_png_a`,
    '类型筛选 category=image 映射 .png',
  );

  const byUploader = await list(`uploaderId=${userB}`);
  assert(
    byUploader.body.data?.total === 2 &&
      JSON.stringify(keysOf(byUploader.body)) ===
        JSON.stringify([`${userA}_pdf_b`, `${userA}_zip_b`].sort()),
    '上传者筛选返回指定用户全部资源',
  );

  const byTime = await list(
    `from=${encodeURIComponent(times[1].toISOString())}&to=${encodeURIComponent(times[3].toISOString())}`,
  );
  assert(
    byTime.body.data?.total === 3 &&
      JSON.stringify(keysOf(byTime.body)) ===
        JSON.stringify([`${userA}_png_a`, `${userA}_txt_a`, `${userA}_pdf_b`].sort()),
    '时间范围筛选包含端点且结果正确',
  );

  const combined = await list(
    `category=pdf&uploaderId=${userA}&from=${encodeURIComponent(times[0].toISOString())}&to=${encodeURIComponent(times[1].toISOString())}`,
  );
  assert(
    combined.body.data?.total === 1 && keysOf(combined.body)[0] === `${userA}_pdf_a`,
    '类型 + 上传者 + 时间范围三条件组合筛选正确',
  );

  const other = await list('category=OTHER');
  assert(other.body.data?.total === 0, 'OTHER 分类不误命中已知白名单扩展名');

  let cursor = (await list('category=pdf&pageSize=1')).body.data?.nextCursor;
  const pagedIds = [`${userA}_pdf_b`];
  while (cursor) {
    const page = await list(`category=pdf&pageSize=1&cursor=${encodeURIComponent(cursor)}`);
    pagedIds.push(...keysOf(page.body));
    cursor = page.body.data?.nextCursor;
  }
  assert(
    pagedIds.length === 2 && new Set(pagedIds).size === 2 && pagedIds.includes(`${userA}_pdf_a`),
    '筛选与游标分页叠加覆盖全部匹配项且不越界',
  );

  const uploadersRes = await realFetch(`${base}/${apiPrefix}/resources/uploaders`, {
    headers: { Cookie: cookie },
  });
  const uploaders = await uploadersRes.json();
  assert(
    uploadersRes.status === 200 &&
      uploaders.data.length >= 2 &&
      [userA, userB].every((name) =>
        uploaders.data.some((item) => item.id === name && item.username === name),
      ) &&
      uploaders.data.every((item) => Object.keys(item).sort().join(',') === 'id,username'),
    '上传者下拉来自 users 且仅包含 id / username',
  );
  const unauthUploaders = await realFetch(`${base}/${apiPrefix}/resources/uploaders`);
  assert(unauthUploaders.status === 401, '上传者下拉接口受认证保护');

  for (const bad of [
    'category=unknown',
    'from=not-a-date',
    `from=${encodeURIComponent(times[5].toISOString())}&to=${encodeURIComponent(times[0].toISOString())}`,
    'uploaderId=',
  ]) {
    const response = await list(bad);
    assert(
      response.status === 400 && response.body.code === 1001,
      `非法筛选参数返回 400：${bad.slice(0, 40)}`,
    );
  }

  console.log(
    `T-8.3 筛选探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-21）'}`,
  );
  if (failures.length) process.exitCode = 1;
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
