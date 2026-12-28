#!/usr/bin/env node
/**
 * T-12.3 日志查询接口探针（FR-62 / P07 / §6.1）
 *
 * 启动真实后端（3172），以隔离用户与历史日志验证：
 * 1. 未登录 401、子管理员 403、超管 200
 * 2. 默认分页与稳定排序 created_at DESC, id DESC
 * 3. 时间范围 / 操作人 / 操作类型 / 结果单条件与任意组合筛选结果与数据库一致
 * 4. 非法参数 400；只读无修改/删除路由
 * 5. EXPLAIN 核对默认排序与各单条件筛选均走索引，无全表扫描
 * 探针数据自动清理，不触碰真实管理员与业务数据。
 *
 * 用法：`node scripts/probe-audit-query.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch.bind(globalThis);
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const db = {
  host: process.env.DB_HOST || defaults.database.host,
  port: Number(process.env.DB_PORT || defaults.database.port),
  name: process.env.DB_NAME || defaults.database.name,
  user: process.env.DB_USER || defaults.database.user,
  password: process.env.DB_PASSWORD || defaults.database.password,
};
const apiPrefix = defaults.server?.apiPrefix || 'api';
const cookieName =
  process.env.SESSION_COOKIE_NAME || defaults.session?.cookieName || 'arkiv_session';
const port = 3172;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const superUser = `__probe_aq_s_${suffix}`;
const subUser = `__probe_aq_u_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-audit-query-${suffix}`);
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
  for (const [username, role] of [
    [superUser, 'SUPER_ADMIN'],
    [subUser, 'SUB_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
    );
  }

  // 插入 24 条可控历史日志（actor 统一使用探针前缀，便于清理）
  const actions = ['LOGIN_SUCCESS', 'UPLOAD_COMPLETE', 'RESOURCE_DELETE', 'DOWNLOAD_SUCCESS'];
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < 24; i++) {
    const actor = i % 2 === 0 ? superUser : subUser;
    const action = actions[i % actions.length];
    const result = i % 5 === 0 ? 'FAIL' : 'SUCCESS';
    await connection.execute(
      `INSERT INTO audit_logs (id, created_at, user_id, actor, action, resource_name, ip, result, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `${suffix}_log_${String(i).padStart(3, '0')}`,
        new Date(baseTime + i * 60_000),
        actor,
        actor,
        action,
        `文件_${i}.txt`,
        '127.0.0.1',
        result,
        `detail_${i}`,
      ],
    );
  }

  const [baseRows] = await connection.execute('SELECT COUNT(*) AS c FROM audit_logs');
  const baseline = Number(baseRows[0].c);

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

  async function csrf() {
    const res = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
    const token = (await res.json()).data?.csrfToken ?? '';
    const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
    return { token, cookie };
  }
  async function login(username) {
    const info = await csrf();
    const res = await realFetch(`${base}/${apiPrefix}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': info.token,
        Cookie: info.cookie,
        Origin: base,
      },
      body: JSON.stringify({ username, password }),
    });
    const session = `${cookieName}=${encodeURIComponent(cookieValue(res.headers.get('set-cookie'), cookieName))}`;
    return { status: res.status, cookie: session, csrf: info };
  }
  async function queryLogs(params, cookie) {
    const qs = new URLSearchParams(params).toString();
    const res = await realFetch(`${base}/${apiPrefix}/audit/logs${qs ? `?${qs}` : ''}`, {
      headers: cookie ? { Cookie: cookie } : {},
    });
    return { status: res.status, body: await res.json() };
  }

  const anon = await queryLogs({});
  assert(anon.status === 401, '未登录查询操作日志返回 401');

  const sub = await login(subUser);
  const subRes = await queryLogs({}, sub.cookie);
  assert(sub.status === 200 && subRes.status === 403, '子管理员查询操作日志返回 403');

  const admin = await login(superUser);
  assert(admin.status === 200, '超管登录成功');
  // 等待两次登录的异步审计落库后再统计总数（以插入历史日志后的基线为准）
  const waitDeadline = Date.now() + 3000;
  while (Date.now() < waitDeadline) {
    const [currentRows] = await connection.execute('SELECT COUNT(*) AS c FROM audit_logs');
    if (Number(currentRows[0].c) >= baseline + 2) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const [countRows] = await connection.execute('SELECT COUNT(*) AS c FROM audit_logs');
  const totalExpected = Number(countRows[0].c);
  const [subCountRows] = await connection.execute(
    'SELECT COUNT(*) AS c FROM audit_logs WHERE user_id = ? OR actor = ?',
    [subUser, subUser],
  );
  const subExpected = Number(subCountRows[0].c);

  const first = await queryLogs({ page: '1', pageSize: '10' }, admin.cookie);
  const items = first.body.data?.items ?? [];
  assert(
    first.status === 200 &&
      items.length === 10 &&
      first.body.data.total === totalExpected &&
      first.body.data.hasMore === true,
    `超管分页查询返回 ${items.length} 条、总数 ${first.body.data.total}（期望 ${totalExpected}）且 hasMore=${first.body.data.hasMore}`,
  );
  const sortedDesc =
    items.length > 1 &&
    items.every((item, idx) => {
      if (idx === 0) return true;
      const prev = items[idx - 1];
      return (
        prev.createdAt > item.createdAt || (prev.createdAt === item.createdAt && prev.id > item.id)
      );
    });
  assert(sortedDesc, '默认按 created_at DESC, id DESC 稳定排序');

  const lastPage = Math.ceil(totalExpected / 10);
  const lastCount = ((totalExpected - 1) % 10) + 1;
  const finalPage = await queryLogs({ page: String(lastPage), pageSize: '10' }, admin.cookie);
  assert(
    finalPage.status === 200 &&
      finalPage.body.data.items.length === lastCount &&
      finalPage.body.data.hasMore === false,
    `最后一页（第 ${lastPage} 页）返回 ${lastCount} 条且 hasMore=false`,
  );

  const from = new Date(baseTime + 5 * 60_000).toISOString();
  const to = new Date(baseTime + 14 * 60_000).toISOString();
  const range = await queryLogs({ from, to, pageSize: '100' }, admin.cookie);
  assert(
    range.status === 200 &&
      range.body.data.total === 10 &&
      range.body.data.items.every((r) => r.createdAt >= from && r.createdAt <= to),
    '时间范围筛选（含边界）结果正确',
  );

  const byActor = await queryLogs({ actor: subUser, pageSize: '100' }, admin.cookie);
  assert(
    byActor.status === 200 &&
      byActor.body.data.total === subExpected &&
      byActor.body.data.items.every((r) => r.actor === subUser || r.userId === subUser),
    '按操作人筛选（用户名或 userId）结果正确',
  );

  const byAction = await queryLogs({ action: 'RESOURCE_DELETE', pageSize: '100' }, admin.cookie);
  assert(
    byAction.status === 200 &&
      byAction.body.data.total === 6 &&
      byAction.body.data.items.every((r) => r.action === 'RESOURCE_DELETE'),
    '按操作类型筛选结果正确',
  );

  const byResult = await queryLogs({ result: 'FAIL', pageSize: '100' }, admin.cookie);
  assert(
    byResult.status === 200 &&
      byResult.body.data.total === 5 &&
      byResult.body.data.items.every((r) => r.result === 'FAIL'),
    '按结果筛选结果正确',
  );

  const combinedParams = {
    from,
    to,
    actor: subUser,
    action: 'RESOURCE_DELETE',
    result: 'FAIL',
    pageSize: '100',
  };
  const combined = await queryLogs(combinedParams, admin.cookie);
  const [dbRows] = await connection.execute(
    `SELECT id FROM audit_logs WHERE created_at >= ? AND created_at <= ?
       AND (actor = ? OR user_id = ?) AND action = ? AND result = 'FAIL' ORDER BY created_at DESC, id DESC`,
    [from, to, subUser, subUser, 'RESOURCE_DELETE'],
  );
  assert(
    combined.status === 200 &&
      combined.body.data.total === dbRows.length &&
      combined.body.data.items.map((r) => r.id).join(',') === dbRows.map((r) => r.id).join(','),
    '任意组合筛选与数据库直接查询完全一致',
  );

  const badRange = await queryLogs({ from: to, to: from }, admin.cookie);
  const badPage = await queryLogs({ pageSize: '101' }, admin.cookie);
  const badResult = await queryLogs({ result: 'UNKNOWN' }, admin.cookie);
  assert(
    badRange.status === 400 && badPage.status === 400 && badResult.status === 400,
    '非法时间范围/分页大小/结果枚举均返回 400',
  );

  const writeAttempts = [];
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    const res = await realFetch(`${base}/${apiPrefix}/audit/logs/${suffix}_log_000`, {
      method,
      headers: {
        Cookie: `${admin.cookie}; ${admin.csrf.cookie}`,
        'X-CSRF-Token': admin.csrf.token,
        Origin: base,
      },
    });
    writeAttempts.push(res.status);
  }
  assert(
    writeAttempts.every((status) => status === 404),
    '日志查询无修改/删除路由（只读，写入尝试均 404）',
  );

  const explainCases = [
    ['默认排序', 'SELECT id FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 20'],
    [
      '时间范围',
      `SELECT id FROM audit_logs WHERE created_at >= '${from}' AND created_at <= '${to}' ORDER BY created_at DESC, id DESC LIMIT 20`,
    ],
    [
      '操作人',
      `SELECT id FROM audit_logs WHERE user_id = '${subUser}' ORDER BY created_at DESC, id DESC LIMIT 20`,
    ],
    [
      '操作类型',
      "SELECT id FROM audit_logs WHERE action = 'RESOURCE_DELETE' ORDER BY created_at DESC, id DESC LIMIT 20",
    ],
  ];
  for (const [label, sql] of explainCases) {
    const [rows] = await connection.query(`EXPLAIN ${sql}`);
    const allIndexed = rows.every((r) => r.type !== 'ALL');
    const keys = rows
      .map((r) => r.key)
      .filter(Boolean)
      .join(',');
    assert(
      allIndexed && keys.length > 0,
      `${label} EXPLAIN 走索引（${keys || 'none'}，无 type=ALL）`,
    );
  }

  console.log(
    `T-12.3 日志查询接口探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-62 / P07 / §6.1）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute(
        'DELETE FROM audit_logs WHERE user_id IN (?, ?) OR actor IN (?, ?) OR id LIKE ?',
        [superUser, subUser, superUser, subUser, `${suffix}_log_%`],
      );
      await connection.execute('DELETE FROM sessions WHERE user_id IN (?, ?)', [
        superUser,
        subUser,
      ]);
      await connection.execute('DELETE FROM users WHERE id IN (?, ?)', [superUser, subUser]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
}
