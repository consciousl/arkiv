#!/usr/bin/env node
/**
 * T-8.8 万级列表性能校验与索引调优探针（§6.3 / §8.15）
 *
 * 自包含启动真实后端（3148），隔离存储目录与测试账号，造 20000 条共享 1 个物理文件的资源：
 * 1. 默认列表、游标深页、组合筛选+搜索、三字段排序各 30 次，P95 ≤ 500ms
 * 2. 常规接口 /auth/me、/resources/uploaders、/uploads/config 各 30 次，P95 ≤ 300ms
 * 3. EXPLAIN 各查询形态无 filesort、无 type=ALL 全表扫描
 * 4. DB_SLOW_QUERY_MS=50 严格阈值下，压测过程无 db.slow_query 日志
 * 输出 markdown 报告，供 docs/reports/list-performance-T8.8.md 记录实测数值。
 *
 * 用法：`node scripts/probe-list-performance.mjs`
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
const port = 3148;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const user = `__probe_perf_${suffix}`;
const password = 'ProbePass#2026';
const totalRows = 20000;
const isolatedRoot = resolve(ROOT, 'temp', `probe-performance-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
const fileContent = Buffer.from('%PDF-1.4\n% list performance probe\n', 'utf8');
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

let serverLogs = '';
const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempDir,
    DB_SLOW_QUERY_MS: '50',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => {
  serverLogs += String(chunk);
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
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [user, user, hash],
  );

  const baseTime = Date.now() - totalRows * 1000;
  const batchSize = 500;
  for (let start = 0; start < totalRows; start += batchSize) {
    const values = [];
    const params = [];
    for (let i = start; i < Math.min(start + batchSize, totalRows); i++) {
      const id = `${user}_r${String(i).padStart(6, '0')}`;
      const fileKey = createHash('sha256').update(`${suffix}|${i}`).digest('hex');
      const name =
        i % 50 === 0
          ? `季度报告_${i}.pdf`
          : i % 3 === 0
            ? `图片素材_${i}.png`
            : `性能文件_${i}.pdf`;
      const extension = i % 3 === 0 && i % 50 !== 0 ? '.png' : '.pdf';
      const mime = extension === '.png' ? 'image/png' : 'application/pdf';
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        id,
        name,
        storedName,
        storedName,
        100 + i,
        mime,
        extension,
        fileKey,
        contentHash,
        i % 50 === 0 ? '季度报告归档' : `备注 ${i}`,
        user,
        new Date(baseTime - i * 1000),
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

  async function timedGet(path) {
    const start = performance.now();
    const res = await realFetch(`${base}${path}`, { headers: { Cookie: cookie } });
    const body = await res.json();
    return { elapsed: performance.now() - start, status: res.status, body };
  }

  async function sample(path, times = 30) {
    const values = [];
    for (let i = 0; i < times; i++) values.push((await timedGet(path)).elapsed);
    return {
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
      max: Math.max(...values),
    };
  }

  const report = [];
  const scenarios = [
    ['默认列表（createdAt desc, 20/页）', `/${apiPrefix}/resources?pageSize=20`, 500],
    [
      '组合筛选 + 模糊搜索 + 大小排序',
      `/${apiPrefix}/resources?pageSize=20&category=pdf&keyword=${encodeURIComponent('季度报告')}&sortBy=size&order=desc`,
      500,
    ],
    ['按文件名排序', `/${apiPrefix}/resources?pageSize=20&sortBy=originalName&order=asc`, 500],
    ['按大小排序', `/${apiPrefix}/resources?pageSize=20&sortBy=size&order=desc`, 500],
    ['常规接口 /auth/me', `/${apiPrefix}/auth/me`, 300],
    ['常规接口 /resources/uploaders', `/${apiPrefix}/resources/uploaders`, 300],
    ['常规接口 /uploads/config', `/${apiPrefix}/uploads/config`, 300],
  ];

  for (const [label, path, limit] of scenarios) {
    const stat = await sample(path);
    report.push({ label, ...stat, limit });
    assert(
      stat.p95 <= limit,
      `${label} P95 ≤ ${limit}ms（实测 ${stat.p95.toFixed(1)}ms，P50 ${stat.p50.toFixed(1)}ms）`,
    );
  }

  // 游标深页（连续跟随 50 次，检验大 offset 替代策略）
  let cursor = undefined;
  const deepLatencies = [];
  for (let i = 0; i < 50; i++) {
    const path = `/${apiPrefix}/resources?pageSize=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const response = await timedGet(path);
    deepLatencies.push(response.elapsed);
    cursor = response.body.data?.nextCursor;
    if (!cursor) break;
  }
  const deepP95 = percentile(deepLatencies, 0.95);
  report.push({
    label: '游标深页连续 50 页（pageSize=20）',
    p50: percentile(deepLatencies, 0.5),
    p95: deepP95,
    max: Math.max(...deepLatencies),
    limit: 500,
  });
  assert(deepP95 <= 500, `游标深页连续 50 页 P95 ≤ 500ms（实测 ${deepP95.toFixed(1)}ms）`);

  const explainCases = [
    [
      '默认列表',
      'SELECT id, created_at FROM resources ORDER BY created_at DESC, id DESC LIMIT 20',
      [],
    ],
    [
      '键集深页',
      'SELECT id, created_at FROM resources WHERE created_at < ? OR (created_at = ? AND id < ?) ORDER BY created_at DESC, id DESC LIMIT 20',
      [new Date(baseTime - 1000), new Date(baseTime - 1000), `${user}_r000001`],
    ],
    [
      '筛选+搜索+大小排序',
      'SELECT id, size FROM resources WHERE extension IN (?, ?) AND (original_name LIKE ? OR remark LIKE ?) ORDER BY size DESC, id DESC LIMIT 20',
      ['.pdf', '.txt', '%季度报告%', '%季度报告%'],
    ],
    [
      '文件名排序',
      'SELECT id, original_name FROM resources ORDER BY original_name ASC, id ASC LIMIT 20',
      [],
    ],
    ['大小排序', 'SELECT id, size FROM resources ORDER BY size DESC, id DESC LIMIT 20', []],
  ];
  for (const [label, sql, params] of explainCases) {
    const [plan] = await connection.query(`EXPLAIN ${sql}`, params);
    const row = plan[0];
    assert(
      row.key !== null && row.type !== 'ALL' && !String(row.Extra ?? '').includes('Using filesort'),
      `EXPLAIN ${label} 走索引 ${row.key}（type=${row.type}），无全表扫描与 filesort`,
    );
  }

  const slowEntries = serverLogs.split('\n').filter((line) => line.includes('db.slow_query'));
  assert(
    slowEntries.length === 0,
    `DB_SLOW_QUERY_MS=50 下无慢查询日志（实测 ${slowEntries.length} 条）`,
  );

  console.log('\n--- T-8.8 压测报告（markdown）---');
  console.log('| 场景 | P50 (ms) | P95 (ms) | Max (ms) | 目标 (ms) | 达标 |');
  console.log('| --- | ---: | ---: | ---: | ---: | --- |');
  for (const row of report) {
    console.log(
      `| ${row.label} | ${row.p50.toFixed(1)} | ${row.p95.toFixed(1)} | ${row.max.toFixed(1)} | ≤ ${row.limit} | ${row.p95 <= row.limit ? '是' : '否'} |`,
    );
  }
  console.log('--- 报告结束 ---\n');

  console.log(
    `T-8.8 列表性能校验探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.3 / §8.15）'}`,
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
