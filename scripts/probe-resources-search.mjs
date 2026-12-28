#!/usr/bin/env node
/**
 * T-8.4 模糊搜索：文件名 / 备注探针（FR-22 / §6.1 original_name 前缀索引）
 *
 * 自包含启动真实后端（3144），隔离存储目录与测试账号，覆盖：
 * 1. 文件名与备注关键字模糊搜索、与类型筛选及游标分页叠加
 * 2. %、_、\ 通配符按字面量转义，不误匹配全部记录、不报错
 * 3. 空关键字 400
 * 4. 万级数据（10000 条）下搜索 P95 ≤ 500ms 且 EXPLAIN 无 filesort
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-search.mjs`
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
const port = 3144;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const user = `__probe_search_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-search-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% search probe\n', 'utf8');
const fileSize = fileContent.length;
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

  const fixtures = [
    ['case1', '季度报告_2026.pdf', '年度总结', '.pdf', 'application/pdf'],
    ['case2', '季度报告%100.pdf', '含百分号', '.pdf', 'application/pdf'],
    ['case3', '笔记_a_b.txt', '下划线测试', '.txt', 'text/plain'],
    ['case4', '说明.txt', '备注里的季度报告', '.txt', 'text/plain'],
    ['case5', '反斜杠\\测试.txt', '路径\\样本', '.txt', 'text/plain'],
    ['case6', '其他文件.zip', '', '.zip', 'application/zip'],
  ];
  const baseTime = Date.now() - 20000_000;
  for (let i = 0; i < fixtures.length; i++) {
    const [id, originalName, remark, extension, mime] = fixtures[i];
    const fileKey = createHash('sha256').update(`${suffix}|${id}`).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${user}_${id}`,
        originalName,
        storedName,
        storedName,
        fileSize,
        mime,
        extension,
        fileKey,
        contentHash,
        remark,
        user,
        new Date(baseTime + i * 1000),
      ],
    );
  }

  // 万级数据造数：共享同一物理文件、各条 file_key 独立，保证一致性巡检干净
  const bulkTotal = 10000;
  const batchSize = 500;
  for (let start = 0; start < bulkTotal; start += batchSize) {
    const values = [];
    const params = [];
    for (let i = start; i < Math.min(start + batchSize, bulkTotal); i++) {
      const id = `${user}_bulk_${String(i).padStart(6, '0')}`;
      const fileKey = createHash('sha256').update(`${suffix}|bulk|${i}`).digest('hex');
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        id,
        `批量文件 ${i}.pdf`,
        storedName,
        storedName,
        fileSize,
        'application/pdf',
        '.pdf',
        fileKey,
        contentHash,
        i % 100 === 0 ? '季度报告归档' : '',
        user,
        new Date(baseTime - 1000_000 - i * 1000),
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

  async function search(query) {
    const start = performance.now();
    const res = await realFetch(`${base}/${apiPrefix}/resources?${query}`, {
      headers: { Cookie: cookie },
    });
    const body = await res.json();
    return { elapsed: performance.now() - start, status: res.status, body };
  }

  const kw = (value, extra = '') =>
    search(`keyword=${encodeURIComponent(value)}${extra ? `&${extra}` : ''}`);

  const names = (body) => (body.data?.items ?? []).map((item) => item.originalName).sort();

  const hit = await kw('季度报告', 'pageSize=100');
  assert(
    hit.status === 200 &&
      hit.body.data?.total === 103 &&
      names(hit.body).includes('季度报告_2026.pdf') &&
      names(hit.body).includes('季度报告%100.pdf') &&
      names(hit.body).includes('说明.txt'),
    '文件名与备注模糊搜索命中 103 条（含 100 条批量归档备注）',
  );

  const percent = await kw('%');
  assert(
    percent.body.data?.total === 1 &&
      percent.body.data.items[0].originalName === '季度报告%100.pdf',
    '关键字 % 按字面量转义，仅命中含 % 的文件名',
  );

  const underscore = await kw('_');
  assert(
    underscore.body.data?.total === 2 &&
      JSON.stringify(names(underscore.body)) ===
        JSON.stringify(['季度报告_2026.pdf', '笔记_a_b.txt'].sort()),
    '关键字 _ 按字面量转义，仅命中含 _ 的两条文件名',
  );

  const backslash = await kw('\\');
  assert(
    backslash.body.data?.total === 1 &&
      backslash.body.data.items[0].originalName === '反斜杠\\测试.txt',
    '关键字 \\ 按字面量转义，仅命中含反斜杠的文件名',
  );

  const combined = await kw('季度报告', 'category=pdf&pageSize=100');
  assert(
    combined.body.data?.total === 102 &&
      combined.body.data.items.every((item) => item.category === 'pdf'),
    '关键字与类型筛选叠加正确',
  );

  const firstPage = await kw('季度报告', 'pageSize=2');
  let cursor = firstPage.body.data?.nextCursor;
  const paged = (firstPage.body.data?.items ?? []).map((item) => item.id);
  while (cursor) {
    const page = await search(
      `keyword=${encodeURIComponent('季度报告')}&pageSize=2&cursor=${encodeURIComponent(cursor)}`,
    );
    paged.push(...(page.body.data?.items ?? []).map((item) => item.id));
    cursor = page.body.data?.nextCursor;
  }
  assert(
    paged.length === 103 && new Set(paged).size === 103,
    '关键字搜索与游标分页叠加不重复不漏项',
  );

  const empty = await search('keyword=');
  assert(empty.status === 400 && empty.body.code === 1001, '空关键字返回 400');

  const [explain] = await connection.query(
    'EXPLAIN SELECT id, created_at FROM resources WHERE original_name LIKE ? OR remark LIKE ? ORDER BY created_at DESC, id DESC LIMIT 20',
    ['%季度报告%', '%季度报告%'],
  );
  assert(
    !String(explain[0].Extra ?? '').includes('Using filesort'),
    `万级模糊搜索 EXPLAIN 无 filesort（key=${explain[0].key}, type=${explain[0].type}）`,
  );

  const latencies = [];
  for (let i = 0; i < 20; i++) latencies.push((await kw('季度报告', 'pageSize=20')).elapsed);
  const p95 = percentile(latencies, 0.95);
  assert(p95 <= 500, `万级数据模糊搜索 P95 ≤ 500ms（实测 ${p95.toFixed(1)}ms）`);

  console.log(
    `T-8.4 模糊搜索探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-22）'}`,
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
