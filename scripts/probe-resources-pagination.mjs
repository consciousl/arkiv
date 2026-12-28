#!/usr/bin/env node
/**
 * T-8.2 游标分页与索引排序探针（FR-20 / §6.1 分页 / §6.3 性能）
 *
 * 自包含启动真实后端（3142），在隔离存储目录与测试账号下造 10050 条共享同一物理文件的资源记录：
 * 1. EXPLAIN 验证默认排序与键集条件走 resources_created_at_id_idx、无 filesort
 * 2. 连续跟随 nextCursor 翻到第 1000 页：不重复、不漏项、排序严格单调，深页耗时与首页同量级
 * 3. 跟到末页验证 hasMore/nextCursor 与 total 一致
 * 4. 非法游标、cursor 与 page 混用返回 400
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-pagination.mjs`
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
const port = 3142;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const user = `__probe_page_${suffix}`;
const password = 'ProbePass#2026';
const totalRows = 10050;
const pageSize = 10;
const isolatedRoot = resolve(ROOT, 'temp', `probe-pagination-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% pagination probe\n', 'utf8');
const fileSize = fileContent.length;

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

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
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

  const contentHash = createHash('sha256').update(fileContent).digest('hex');
  const baseTime = Date.now() - totalRows * 1000;
  const batchSize = 500;
  for (let start = 0; start < totalRows; start += batchSize) {
    const values = [];
    const params = [];
    for (let i = start; i < Math.min(start + batchSize, totalRows); i++) {
      const id = `${user}_r${String(i).padStart(6, '0')}`;
      const fileKey = createHash('sha256').update(`${user}|${i}`).digest('hex');
      const createdAt = new Date(baseTime - i * 1000);
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        id,
        `分页测试_${i}.pdf`,
        storedName,
        storedName,
        fileSize,
        'application/pdf',
        '.pdf',
        fileKey,
        contentHash,
        '',
        user,
        createdAt,
      );
    }
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES ${values.join(',')}`,
      params,
    );
  }
  const [countRows] = await connection.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [user],
  );
  assert(countRows[0].n === totalRows, `造数完成：${totalRows} 条资源记录共享 1 个物理文件`);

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

  const [explainDefault] = await connection.query(
    'EXPLAIN SELECT id, created_at FROM resources ORDER BY created_at DESC, id DESC LIMIT 10',
  );
  const [explainKeyset] = await connection.query(
    'EXPLAIN SELECT id, created_at FROM resources WHERE created_at < ? OR (created_at = ? AND id < ?) ORDER BY created_at DESC, id DESC LIMIT 10',
    [new Date(baseTime - 5000), new Date(baseTime - 5000), `${user}_r000005`],
  );
  for (const [label, plan] of [
    ['默认排序', explainDefault],
    ['键集条件', explainKeyset],
  ]) {
    const row = plan[0];
    assert(
      ['resources_created_at_idx', 'resources_created_at_id_idx'].includes(row.key) &&
        !String(row.Extra ?? '').includes('Using filesort'),
      `EXPLAIN ${label} 命中排序索引 ${row.key} 且无 filesort（type=${row.type}）`,
    );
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
    body: JSON.stringify({ username: user, password }),
  });
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;
  const cookie = `${csrfCookie}; ${sessionCookie}`;

  async function fetchPage(query) {
    const start = performance.now();
    const res = await realFetch(`${base}/${apiPrefix}/resources?${query}`, {
      headers: { Cookie: cookie },
    });
    const body = await res.json();
    return { elapsed: performance.now() - start, status: res.status, body };
  }

  const first = await fetchPage(`pageSize=${pageSize}`);
  assert(
    first.status === 200 &&
      first.body.data?.total === totalRows &&
      first.body.data?.page === 1 &&
      first.body.data?.hasMore === true &&
      first.body.data?.nextCursor &&
      first.body.data?.items.length === pageSize,
    '首页返回 total、hasMore、nextCursor 与 10 条数据',
  );

  const seen = new Set(first.body.data.items.map((item) => item.id));
  let cursor = first.body.data.nextCursor;
  const firstLatencies = [];
  const deepLatencies = [];
  let pageIndex = 1;
  let ordered = true;
  let lastCreated = `${first.body.data.items[0].createdAt}|${first.body.data.items[0].id}`;
  let page1000Id = '';
  let reachedEnd = false;

  while (cursor) {
    const response = await fetchPage(`pageSize=${pageSize}&cursor=${encodeURIComponent(cursor)}`);
    if (response.status !== 200 || response.body.code !== 0) {
      assert(false, `游标翻页第 ${pageIndex + 1} 页返回成功`);
      break;
    }
    const data = response.body.data;
    if (pageIndex < 20) firstLatencies.push(response.elapsed);
    if (pageIndex >= 980 && pageIndex < 1000) deepLatencies.push(response.elapsed);
    if (pageIndex === 999) page1000Id = data.items[0]?.id ?? '';

    for (const item of data.items) {
      const key = `${item.createdAt}|${item.id}`;
      if (key >= lastCreated || seen.has(item.id)) ordered = false;
      lastCreated = key;
      seen.add(item.id);
    }
    pageIndex += 1;
    if (pageIndex === 1000) {
      const p95First = percentile(firstLatencies, 0.95);
      const p95Deep = percentile(deepLatencies, 0.95);
      assert(
        page1000Id === `${user}_r${String(9990).padStart(6, '0')}`,
        `第 1000 页首条为预期记录 ${page1000Id}`,
      );
      assert(
        p95Deep <= Math.max(300, p95First * 3),
        `第 1000 页耗时与首页同量级（首页 P95 ${p95First.toFixed(1)}ms，深页 P95 ${p95Deep.toFixed(1)}ms）`,
      );
    }
    if (!data.hasMore) {
      reachedEnd = true;
      assert(data.nextCursor === null, '末页 nextCursor 为 null');
      cursor = null;
    } else {
      cursor = data.nextCursor;
    }
  }

  assert(ordered, '游标翻页全程严格按 (createdAt DESC, id DESC) 单调且无重复');
  assert(reachedEnd && seen.size === totalRows, `跟随游标遍历全部 ${totalRows} 条不漏项`);
  assert(pageIndex === 1005, `共 ${pageIndex} 页覆盖 ${totalRows} 条记录`);

  for (const bad of [
    'cursor=not-a-valid-cursor',
    `cursor=${encodeURIComponent(first.body.data.nextCursor)}&page=2`,
  ]) {
    const response = await fetchPage(bad);
    assert(
      response.status === 400 && response.body.code === 1001,
      `非法游标参数返回 400：${bad.slice(0, 40)}`,
    );
  }

  console.log(
    `T-8.2 游标分页探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-20 / §6.1 分页）'}`,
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
