#!/usr/bin/env node
/**
 * T-8.5 排序：上传时间 / 文件名 / 大小探针（FR-23）
 *
 * 自包含启动真实后端（3145），隔离存储目录与测试账号，覆盖：
 * 1. 三字段 × 升降序共 6 种组合，结果与数据库 ORDER BY 逐字一致
 * 2. 含重复排序值时按 id 稳定 tie-break，游标分页不重复/不漏项
 * 3. 各排序字段 EXPLAIN 命中对应复合索引且无 filesort
 * 4. 跨排序参数复用游标返回 400；非法 sortBy/order 返回 400
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-sort.mjs`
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
const port = 3145;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const user = `__probe_sort_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-sort-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% sort probe\n', 'utf8');
const contentHash = createHash('sha256').update(fileContent).digest('hex');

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
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [user, user, hash],
  );

  // 12 条记录：name 与 size 刻意设重复值，用于验证 id 稳定 tie-break
  const rows = [
    ['M_file.pdf', 300, 0],
    ['A_file.pdf', 100, 1],
    ['C_file.pdf', 200, 2],
    ['B_file.pdf', 100, 3],
    ['D_file.pdf', 200, 4],
    ['E_file.pdf', 300, 5],
    ['F_file.pdf', 100, 6],
    ['G_file.pdf', 200, 7],
    ['H_file.pdf', 300, 8],
    ['I_file.pdf', 100, 9],
    ['J_file.pdf', 200, 10],
    ['K_file.pdf', 300, 11],
  ];
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < rows.length; i++) {
    const [name, size, offset] = rows[i];
    const fileKey = createHash('sha256').update(`${suffix}|${i}`).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${user}_${String(i).padStart(3, '0')}`,
        name,
        storedName,
        storedName,
        size,
        'application/pdf',
        '.pdf',
        fileKey,
        contentHash,
        '',
        user,
        new Date(baseTime + offset * 1000),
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
    body: JSON.stringify({ username: user, password }),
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
    return { status: res.status, body: await res.json() };
  }

  const dbColumn = { createdAt: 'created_at', originalName: 'original_name', size: 'size' };
  const expectedIndexes = {
    createdAt: ['resources_created_at_idx', 'resources_created_at_id_idx'],
    originalName: ['resources_original_name_id_idx'],
    size: ['resources_size_id_idx'],
  };

  for (const sortBy of ['createdAt', 'originalName', 'size']) {
    for (const order of ['asc', 'desc']) {
      const label = `${sortBy} ${order}`;
      const [dbRows] = await connection.query(
        `SELECT id FROM resources WHERE uploader_id = ? ORDER BY ${dbColumn[sortBy]} ${order}, id ${order}`,
        [user],
      );
      const expected = dbRows.map((r) => r.id);

      const first = await list(`sortBy=${sortBy}&order=${order}&pageSize=3`);
      const ids = (first.body.data?.items ?? []).map((item) => item.id);
      let cursor = first.body.data?.nextCursor;
      while (cursor) {
        const page = await list(
          `sortBy=${sortBy}&order=${order}&pageSize=3&cursor=${encodeURIComponent(cursor)}`,
        );
        ids.push(...(page.body.data?.items ?? []).map((item) => item.id));
        cursor = page.body.data?.nextCursor;
      }
      assert(
        first.status === 200 &&
          first.body.data?.total === rows.length &&
          JSON.stringify(ids) === JSON.stringify(expected),
        `排序 ${label} 与数据库 ORDER BY 一致且游标分页无重复/漏项`,
      );

      const [plan] = await connection.query(
        `EXPLAIN SELECT id, ${dbColumn[sortBy]} FROM resources
         WHERE ${dbColumn[sortBy]} ${order === 'desc' ? '<' : '>'} ?
            OR (${dbColumn[sortBy]} = ? AND id ${order === 'desc' ? '<' : '>'} ?)
         ORDER BY ${dbColumn[sortBy]} ${order}, id ${order} LIMIT 10`,
        [
          sortBy === 'size'
            ? 200
            : sortBy === 'originalName'
              ? 'G_file.pdf'
              : new Date(baseTime + 5 * 1000),
          sortBy === 'size'
            ? 200
            : sortBy === 'originalName'
              ? 'G_file.pdf'
              : new Date(baseTime + 5 * 1000),
          `${user}_006`,
        ],
      );
      assert(
        expectedIndexes[sortBy].includes(plan[0].key) &&
          !String(plan[0].Extra ?? '').includes('Using filesort'),
        `排序 ${label} EXPLAIN 命中 ${plan[0].key} 且无 filesort`,
      );
    }
  }

  const sizeCursor = (await list('sortBy=size&order=asc&pageSize=2')).body.data?.nextCursor;
  const mismatch = await list(
    `sortBy=originalName&order=asc&pageSize=2&cursor=${encodeURIComponent(sizeCursor)}`,
  );
  assert(mismatch.status === 400 && mismatch.body.code === 1001, '跨排序参数复用游标返回 400');

  for (const bad of ['sortBy=unknown', 'order=sideways']) {
    const response = await list(bad);
    assert(response.status === 400 && response.body.code === 1001, `非法排序参数返回 400：${bad}`);
  }

  const filtered = await list('sortBy=size&order=desc&category=pdf&keyword=A_file');
  assert(
    filtered.status === 200 &&
      filtered.body.data?.total === 1 &&
      filtered.body.data.items[0].originalName === 'A_file.pdf',
    '排序与筛选/搜索可叠加',
  );

  console.log(
    `T-8.5 排序探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-23）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [user]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        user,
        user,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [user]);
      await connection.execute('DELETE FROM users WHERE id = ?', [user]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
