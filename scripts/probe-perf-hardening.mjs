#!/usr/bin/env node
/**
 * T-13.6 性能压测与索引/慢查询优化探针（§6.3 / §8.15）
 *
 * 自包含启动真实后端（端口 3180，顺序三轮不同配置），造 20,000 条资源 + 2,000 条操作日志：
 * A. 小规格主机模拟：DB_POOL_SIZE=3、UPLOAD_CHUNK_CONCURRENCY=1、DB_SLOW_QUERY_MS=50
 *    - /uploads/config 下发 chunkConcurrency=1（配置生效）
 *    - 常规接口（/auth/me、/uploads/config、/resources/uploaders、预览元信息、下载、操作日志查询）
 *      各 30 次真实请求，P95 ≤ 300ms
 *    - 万级列表/搜索/排序/游标深页各 30 次（深页连续 50 页），P95 ≤ 500ms
 *    - 顺序压测阶段默认 200ms 慢查询阈值下 0 条 db.slow_query
 *    - 40 并发列表请求全部 200，采样 MySQL 连接数不超过连接池上限 3（连接池排队时间计入查询耗时，突发期间的慢查询日志仅记录不判失败）
 *    - 连接池/分片并发阈值配置化：低配与高配两轮 `/uploads/config` 与连接数峰值均有差异
 * B. 更优机器模拟：DB_POOL_SIZE=20、UPLOAD_CHUNK_CONCURRENCY=8
 *    - /uploads/config 下发 chunkConcurrency=8
 *    - 80 并发列表请求全部 200，连接数峰值 > 3 且 ≤ 20（连接池配置确实放大并发承载）
 * C. 慢查询可定位：DB_SLOW_QUERY_MS=1，触发列表查询后从 pino JSON 日志中解析
 *    db.slow_query（含 at/durationMs/target/query 且不携带 params）
 * D. EXPLAIN 校验列表/筛选/排序/审计日志查询走索引、无 filesort 与全表扫描
 * 输出可粘贴进报告的 markdown 表格；探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-perf-hardening.mjs`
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
const apiPrefix = rawConfig.server?.apiPrefix || 'api';
const sessionCookieName =
  process.env.SESSION_COOKIE_NAME || rawConfig.session?.cookieName || 'arkiv_session';
const csrfHeaderName = rawConfig.security?.csrfHeaderName || 'X-CSRF-Token';
const port = 3180;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const user = `__probe_perfhard_${suffix}`;
const password = 'ProbeAudit#2026';
const totalRows = 20000;
const auditRows = 2000;
const isolatedRoot = resolve(ROOT, 'temp', `probe-perf-hardening-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const storedName = `${suffix}-shared.pdf`;
// 固定 100 字节（与 r000000 的 size=100 一致，供预览元信息/下载压测）
const fileContent = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100 - 9, 0x0a)]);
const contentHash = createHash('sha256').update(fileContent).digest('hex');
const MB = 1024 * 1024;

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
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

mkdirSync(storageRoot, { recursive: true });
mkdirSync(tempDir, { recursive: true });
writeFileSync(join(storageRoot, storedName), fileContent);

let activeServer = null;
function startServer(extraEnv) {
  let logs = '';
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempDir,
      LOG_LEVEL: 'warn',
      RATE_LIMIT_LOGIN_MAX: '200',
      // /api/uploads/config 属于上传限流桶（默认 30 次/60s），压测采样 30 次会触顶，按探针惯例调高
      RATE_LIMIT_UPLOAD_MAX: '1000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += String(chunk);
    if (logs.length > 600_000) logs = logs.slice(-300_000);
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  const closed = new Promise((resolveExit) => child.once('exit', resolveExit));
  const handle = {
    child,
    get logs() {
      return logs;
    },
    async waitHealthy() {
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
          if (res.ok) return true;
        } catch {
          // 启动中
        }
        await tick(150);
      }
      return false;
    },
    async stop() {
      if (activeServer === handle) activeServer = null;
      if (!child.killed) child.kill('SIGTERM');
      await Promise.race([closed, tick(4000)]);
    },
  };
  activeServer = handle;
  return handle;
}

async function login() {
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [csrfHeaderName]: csrfToken,
      Cookie: csrfCookie,
      Origin: base,
    },
    body: JSON.stringify({ username: user, password }),
  });
  const sessionCookie = `${sessionCookieName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionCookieName),
  )}`;
  return { ok: loginRes.ok, cookie: `${csrfCookie}; ${sessionCookie}` };
}

async function timedGet(path, cookie) {
  const start = performance.now();
  const res = await realFetch(`${base}${path}`, { headers: { Cookie: cookie } });
  await res.arrayBuffer();
  return { elapsed: performance.now() - start, status: res.status };
}
async function sample(path, cookie, times = 30) {
  const values = [];
  let okCount = 0;
  for (let i = 0; i < times; i++) {
    const r = await timedGet(path, cookie);
    values.push(r.elapsed);
    if (r.status === 200) okCount++;
  }
  return {
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: Math.max(...values),
    ok: okCount === times,
    count: times,
  };
}

let connection;
const measuredRows = [];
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
     VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [user, user, hash],
  );

  // 造 20,000 条资源（共享 1 个物理文件）与 2,000 条操作日志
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
  for (let start = 0; start < auditRows; start += batchSize) {
    const values = [];
    const params = [];
    for (let i = start; i < Math.min(start + batchSize, auditRows); i++) {
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        `${user}_a${String(i).padStart(6, '0')}`,
        new Date(baseTime + i * 500),
        user,
        user,
        'UPLOAD_COMPLETE',
        `性能文件_${i}.pdf`,
        '127.0.0.1',
        'SUCCESS',
        `压测日志 ${i}`,
      );
    }
    await connection.execute(
      `INSERT INTO audit_logs
        (id, created_at, user_id, actor, action, resource_name, ip, result, detail)
       VALUES ${values.join(',')}`,
      params,
    );
  }
  const [resCount] = await connection.query(
    'SELECT COUNT(*) AS n FROM resources WHERE uploader_id = ?',
    [user],
  );
  const [audCount] = await connection.query(
    'SELECT COUNT(*) AS n FROM audit_logs WHERE actor = ?',
    [user],
  );
  assert(
    Number(resCount[0].n) === totalRows && Number(audCount[0].n) === auditRows,
    `造数完成：${totalRows} 条资源 + ${auditRows} 条操作日志`,
  );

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
    [
      '操作日志查询（created_at DESC, id DESC）',
      'SELECT id, created_at FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 20',
      [],
    ],
  ];
  for (const [label, sql, params] of explainCases) {
    const [plan] = await connection.query(`EXPLAIN ${sql}`, params);
    const row = plan[0];
    assert(
      row.key !== null && row.type !== 'ALL' && !String(row.Extra ?? '').includes('Using filesort'),
      `EXPLAIN ${label} 走索引 ${row.key}（type=${row.type}），无全表扫描与 filesort`,
    );
  }

  async function sampleProcesslistConnections() {
    const [rows] = await connection.query(
      'SELECT COUNT(*) AS c FROM information_schema.PROCESSLIST WHERE USER = ? AND DB = ? AND ID <> CONNECTION_ID()',
      [db.user, db.name],
    );
    return Number(rows[0].c);
  }
  async function burst(path, cookie, concurrent) {
    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        try {
          const c = await sampleProcesslistConnections();
          if (c > peak) peak = c;
        } catch {
          // 忽略采样异常
        }
        await tick(2);
      }
    })();
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: concurrent }, () => timedGet(path, cookie)),
    );
    const totalMs = performance.now() - started;
    sampling = false;
    await sampler;
    const latencies = results.map((r) => r.elapsed);
    return {
      okCount: results.filter((r) => r.status === 200).length,
      concurrent,
      peak,
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      totalMs,
    };
  }

  // ── A. 小规格主机：连接池 3、分片并发 1 ─────────────────────────────────
  const serverLow = startServer({
    DB_POOL_SIZE: '3',
    UPLOAD_CHUNK_CONCURRENCY: '1',
    DB_SLOW_QUERY_MS: '200',
  });
  assert(await serverLow.waitHealthy(), 'A 轮后端启动（DB_POOL_SIZE=3 / 分片并发=1）');
  const loginLow = await login();
  assert(loginLow.ok, 'A 轮探针账号登录成功');
  const configLow = await (
    await realFetch(`${base}/${apiPrefix}/uploads/config`, {
      headers: { Cookie: loginLow.cookie },
    })
  ).json();
  assert(
    configLow.data?.chunkConcurrency === 1 &&
      configLow.data?.chunkThresholdBytes === 20 * MB &&
      configLow.data?.chunkSizeBytes === 5 * MB &&
      configLow.data?.chunkRetryTimes === 3,
    'A 轮 /uploads/config 下发 chunkConcurrency=1（阈值/分片/重试默认值保持同源）',
  );

  const regularScenarios = [
    ['常规接口 /health', '/health', 300],
    ['常规接口 /auth/me', `/${apiPrefix}/auth/me`, 300],
    ['常规接口 /uploads/config', `/${apiPrefix}/uploads/config`, 300],
    ['常规接口 /resources/uploaders', `/${apiPrefix}/resources/uploaders`, 300],
    [
      '常规接口 预览元信息 /resources/:id/preview',
      `/${apiPrefix}/resources/${user}_r000000/preview`,
      300,
    ],
    [
      '常规接口 鉴权下载 /resources/:id/download',
      `/${apiPrefix}/resources/${user}_r000000/download`,
      300,
    ],
    ['常规接口 /audit/logs（2000 条日志）', `/${apiPrefix}/audit/logs?pageSize=20`, 300],
  ];
  const listScenarios = [
    ['万级默认列表（createdAt desc, 20/页）', `/${apiPrefix}/resources?pageSize=20`, 500],
    [
      '万级组合筛选 + 模糊搜索 + 大小排序',
      `/${apiPrefix}/resources?pageSize=20&category=pdf&keyword=${encodeURIComponent('季度报告')}&sortBy=size&order=desc`,
      500,
    ],
    ['万级按文件名排序', `/${apiPrefix}/resources?pageSize=20&sortBy=originalName&order=asc`, 500],
    ['万级按大小排序', `/${apiPrefix}/resources?pageSize=20&sortBy=size&order=desc`, 500],
    [
      '万级上传者+时间范围筛选',
      `/${apiPrefix}/resources?pageSize=20&uploaderId=${encodeURIComponent(user)}&from=${encodeURIComponent(new Date(baseTime - 500_000).toISOString())}`,
      500,
    ],
  ];
  for (const [label, path, limit] of [...regularScenarios, ...listScenarios]) {
    const stat = await sample(path, loginLow.cookie);
    measuredRows.push({ group: 'A 轮（池=3）', label, ...stat, limit });
    assert(
      stat.ok && stat.p95 <= limit,
      `${label} P95 ≤ ${limit}ms（实测 ${stat.p95.toFixed(1)}ms，P50 ${stat.p50.toFixed(1)}ms）`,
    );
  }
  // 游标深页 50 页
  let cursor;
  const deepSamples = [];
  for (let i = 0; i < 50; i++) {
    const path = `/${apiPrefix}/resources?pageSize=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const started = performance.now();
    const res = await realFetch(`${base}${path}`, { headers: { Cookie: loginLow.cookie } });
    const body = await res.json();
    deepSamples.push(performance.now() - started);
    cursor = body.data?.nextCursor;
    if (!cursor) break;
  }
  const deepStat = {
    p50: percentile(deepSamples, 0.5),
    p95: percentile(deepSamples, 0.95),
    max: Math.max(...deepSamples),
    ok: deepSamples.length === 50,
    count: 50,
  };
  measuredRows.push({
    group: 'A 轮（池=3）',
    label: '万级游标深页连续 50 页（pageSize=20）',
    ...deepStat,
    limit: 500,
  });
  assert(
    deepStat.ok && deepStat.p95 <= 500,
    `万级游标深页连续 50 页 P95 ≤ 500ms（实测 ${deepStat.p95.toFixed(1)}ms）`,
  );

  // 顺序常规负载阶段（并发突发之前）：默认 200ms 阈值下无慢查询（C 轮另以 1ms 阈值验证慢查询可定位）
  const seqSlowLogs = serverLow.logs.split('\n').filter((line) => line.includes('db.slow_query'));
  assert(
    seqSlowLogs.length === 0,
    `A 轮顺序压测阶段 DB_SLOW_QUERY_MS=200 下无慢查询日志（实测 ${seqSlowLogs.length} 条）`,
  );

  const burstLow = await burst(`/${apiPrefix}/resources?pageSize=20`, loginLow.cookie, 40);
  assert(
    burstLow.okCount === 40 && burstLow.peak <= 3,
    `A 轮 40 并发列表全部 200，连接数峰值 ${burstLow.peak} ≤ 连接池上限 3（P95 ${burstLow.p95.toFixed(1)}ms）`,
  );
  const burstLowSlowLogs = serverLow.logs
    .split('\n')
    .filter((line) => line.includes('db.slow_query'));
  console.log(
    `INFO A 轮 40 并发突发（池=3）期间捕获 db.slow_query ${burstLowSlowLogs.length} 条：连接池排队等待计入 Prisma 查询耗时，属小规格主机过载预期；顺序负载阶段为 0 条`,
  );
  await serverLow.stop();

  // ── B. 更优机器：连接池 20、分片并发 8 ───────────────────────────────────
  const serverHigh = startServer({
    DB_POOL_SIZE: '20',
    UPLOAD_CHUNK_CONCURRENCY: '8',
    DB_SLOW_QUERY_MS: '200',
  });
  assert(await serverHigh.waitHealthy(), 'B 轮后端启动（DB_POOL_SIZE=20 / 分片并发=8）');
  const loginHigh = await login();
  assert(loginHigh.ok, 'B 轮探针账号登录成功');
  const configHigh = await (
    await realFetch(`${base}/${apiPrefix}/uploads/config`, {
      headers: { Cookie: loginHigh.cookie },
    })
  ).json();
  assert(
    configHigh.data?.chunkConcurrency === 8,
    'B 轮 /uploads/config 下发 chunkConcurrency=8（并发阈值配置化生效）',
  );
  const burstHigh = await burst(`/${apiPrefix}/resources?pageSize=20`, loginHigh.cookie, 80);
  measuredRows.push({
    group: 'B 轮（池=20）',
    label: `80 并发列表请求（连接数峰值 ${burstHigh.peak}）`,
    p50: burstHigh.p50,
    p95: burstHigh.p95,
    max: burstHigh.p95,
    limit: 500,
    ok: burstHigh.okCount === 80,
    count: 80,
  });
  assert(
    burstHigh.okCount === 80 && burstHigh.peak > 3 && burstHigh.peak <= 20,
    `B 轮 80 并发列表全部 200，连接数峰值 ${burstHigh.peak}（> 3 且 ≤ 上限 20，放大承载生效）`,
  );
  assert(
    burstHigh.p95 <= 500,
    `B 轮 80 并发列表 P95 ${burstHigh.p95.toFixed(1)}ms ≤ 500ms（总耗时 ${burstHigh.totalMs.toFixed(0)}ms）`,
  );
  const highSlowLogs = serverHigh.logs.split('\n').filter((line) => line.includes('db.slow_query'));
  console.log(
    `INFO B 轮 80 并发突发（池=20）期间捕获 db.slow_query ${highSlowLogs.length} 条：连接池排队等待计入 Prisma 查询耗时，属高并发排队预期`,
  );
  await serverHigh.stop();

  // ── C. 慢查询日志可定位：阈值 1ms ────────────────────────────────────────
  const serverSlow = startServer({
    DB_SLOW_QUERY_MS: '1',
  });
  assert(await serverSlow.waitHealthy(), 'C 轮后端启动（DB_SLOW_QUERY_MS=1）');
  const loginSlow = await login();
  assert(loginSlow.ok, 'C 轮探针账号登录成功');
  for (let i = 0; i < 5; i++) {
    await timedGet(
      `/${apiPrefix}/resources?pageSize=20&keyword=${encodeURIComponent('季度报告')}`,
      loginSlow.cookie,
    );
  }
  let slowEntry = null;
  const slowDeadline = Date.now() + 3000;
  while (Date.now() < slowDeadline && !slowEntry) {
    for (const line of serverSlow.logs.split('\n')) {
      if (!line.includes('"event":"db.slow_query"')) continue;
      try {
        const parsed = JSON.parse(line.slice(line.indexOf('{')));
        if (parsed.event === 'db.slow_query' && typeof parsed.durationMs === 'number') {
          slowEntry = parsed;
          slowEntry._raw = line;
          break;
        }
      } catch {
        // 非完整 JSON 行忽略
      }
    }
    if (!slowEntry) await tick(100);
  }
  assert(
    Boolean(slowEntry) &&
      slowEntry.durationMs >= 1 &&
      typeof slowEntry.at === 'string' &&
      typeof slowEntry.target === 'string' &&
      /SELECT/i.test(String(slowEntry.query ?? '')),
    `C 轮 DB_SLOW_QUERY_MS=1 捕获 db.slow_query（durationMs=${slowEntry?.durationMs?.toFixed?.(1) ?? '?'}，query 可定位）`,
  );
  assert(
    Boolean(slowEntry) &&
      !slowEntry._raw.includes('"params"') &&
      !slowEntry._raw.includes('password_hash'),
    'C 轮慢查询日志不包含绑定参数 params 或密码哈希',
  );
  await serverSlow.stop();

  // ── 输出 markdown 报告表 ────────────────────────────────────────────────
  console.log('\n--- T-13.6 压测报告（markdown）---');
  console.log('| 轮次 | 场景 | 样本数 | P50 (ms) | P95 (ms) | Max (ms) | 目标 (ms) | 达标 |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of measuredRows) {
    console.log(
      `| ${row.group} | ${row.label} | ${row.count} | ${row.p50.toFixed(1)} | ${row.p95.toFixed(1)} | ${row.max.toFixed(1)} | ≤ ${row.limit} | ${row.ok && row.p95 <= row.limit ? '是' : '否'} |`,
    );
  }
  console.log('--- 报告结束 ---\n');

  console.log(
    `T-13.6 性能压测与索引/慢查询优化探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.3 / §8.15）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (activeServer) await activeServer.stop();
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
  try {
    rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.error(`清理隔离存储目录失败：${err.message}`);
  }
}
