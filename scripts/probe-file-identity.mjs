#!/usr/bin/env node
/**
 * T-4.5 整体摘要与 file_key 前后端一致性 / 秒传开关探针（§2 / FR-18 / FR-70）
 *
 * 自包含启动真实后端（3108 默认开启秒传，3109 关闭秒传）：
 * 1. 通过 Vite SSR 加载真实前端 `apps/web/src/utils/file-identity.ts`
 *    （Web Crypto SHA-256）与服务端 `FileIdentityService`（node:crypto）比对，
 *    同一文件算出的 contentHash 与 file_key 逐字一致
 * 2. 内容 / 文件名 / 大小 / lastModified 任一变化 → file_key 必不同
 * 3. 真实上传返回的 file_key 与前端预计算一致
 * 4. 秒传开启：同一上传者重复上传同一文件 → 200 + instantUpload=true，不新增记录/文件
 * 5. 秒传关闭：同场景 → 409，不新增记录/文件
 * 6. 不同用户上传相同文件 → 200 秒传命中，生成本人独立元数据行共享物理文件（T-7.10 语义）
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-file-identity.mjs`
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
const portOn = 3108;
const portOff = 3109;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_identity_a_${suffix}`;
const userB = `__probe_identity_b_${suffix}`;
const password = 'ProbePass#2026';
const children = [];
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

function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: { ...process.env, SERVER_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  children.push(child);
}

async function waitHealthy(port) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务端口 ${port} 未就绪`);
}

async function login(port, username) {
  const base = `http://127.0.0.1:${port}`;
  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const res = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookie,
    },
    body: JSON.stringify({ username, password }),
  });
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(res.headers.get('set-cookie'), process.env.SESSION_COOKIE_NAME || 'arkiv_session'),
  )}`;
  return { csrfToken, cookie: `${csrfCookie}; ${sessionCookie}` };
}

async function upload(port, auth, content, filename, lastModified) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'application/pdf' }), filename);
  form.append('lastModified', String(lastModified));
  const res = await realFetch(`http://127.0.0.1:${port}/${apiPrefix}/uploads/direct`, {
    method: 'POST',
    headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrfToken },
    body: form,
  });
  return { status: res.status, body: await res.json() };
}

const { createServer } = await import('vite');
const vite = await createServer({
  root: resolve(ROOT, 'apps/web'),
  configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

let connection;
try {
  const { computeIdentityForFile } = await vite.ssrLoadModule('/src/utils/file-identity.ts');
  const { AppConfigService } = await import('../apps/server/dist/config/config.service.js');
  const { loadAppConfig } = await import('../apps/server/dist/config/config-loader.js');
  const { FileIdentityService } =
    await import('../apps/server/dist/modules/uploads/file-identity.service.js');
  const serverIdentity = new FileIdentityService(AppConfigService.fromConfig(loadAppConfig()));

  const content = Buffer.from('%PDF-1.4\n% file identity probe\n' + 'X'.repeat(128), 'utf8');
  const filename = '一致性校验.pdf';
  const lastModified = 1700000000123;
  const contentHash = createHash('sha256').update(content).digest('hex');

  // 1. 浏览器 Web Crypto 与服务端 node:crypto 一致性
  const browserIdentity = await computeIdentityForFile({
    name: filename,
    size: content.length,
    lastModified,
    content: new Blob([content]),
  });
  const serverFileKey = serverIdentity.computeFileKey({
    name: filename,
    size: content.length,
    lastModified,
    contentHash,
  });
  assert(
    browserIdentity.contentHash === contentHash && browserIdentity.fileKey === serverFileKey,
    `前端 Web Crypto 与服务端 file_key 逐字一致（${serverFileKey.slice(0, 16)}…）`,
  );

  const variants = [
    ['内容变化', Buffer.concat([content, Buffer.from('Y')]), filename, lastModified],
    ['文件名变化', content, '另一个名字.pdf', lastModified],
    ['大小变化（同内容不同 lastModified 已单测）', content, filename, lastModified + 1],
  ];
  const keys = new Set([serverFileKey]);
  for (const [label, c, n, m] of variants) {
    const h = createHash('sha256').update(c).digest('hex');
    const key = serverIdentity.computeFileKey({
      name: n,
      size: c.length,
      lastModified: m,
      contentHash: h,
    });
    assert(key !== serverFileKey && !keys.has(key), `${label} 产生不同 file_key`);
    keys.add(key);
  }

  // 2. 准备数据库探针账号与两个真实服务
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
  });
  const hash = await bcrypt.hash(password, 8);
  for (const u of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [u, u, hash],
    );
  }
  startServer(portOn);
  startServer(portOff, { INSTANT_UPLOAD_ENABLED: 'false' });
  await waitHealthy(portOn);
  await waitHealthy(portOff);
  const authA = await login(portOn, userA);
  const authB = await login(portOn, userB);
  const authOff = await login(portOff, userA);

  // 3. 真实上传：响应 fileKey 与前端预计算一致
  const first = await upload(portOn, authA, content, filename, lastModified);
  const firstData = first.body.data ?? {};
  if (firstData.storedName) storedFiles.push(firstData.storedName);
  assert(
    first.status === 200 &&
      firstData.fileKey === browserIdentity.fileKey &&
      firstData.instantUpload === false,
    '首次上传返回 file_key 与前端一致且 instantUpload=false',
  );

  // 4. 秒传开启：同用户重复上传
  const filesBeforeHit = new Set(listFiles(storageRoot));
  const hit = await upload(portOn, authA, content, filename, lastModified);
  const hitData = hit.body.data ?? {};
  const addedOnHit = listFiles(storageRoot).filter((f) => !filesBeforeHit.has(f));
  const [countOn] = await connection.execute(
    'SELECT COUNT(*) AS cnt FROM resources WHERE uploader_id = ?',
    [userA],
  );
  assert(
    hit.status === 200 &&
      hitData.instantUpload === true &&
      hitData.id === firstData.id &&
      hitData.storedName === firstData.storedName &&
      addedOnHit.length === 0 &&
      Number(countOn[0].cnt) === 1,
    '秒传开启：命中已有资源返回 instantUpload=true，不新增记录与磁盘文件',
  );

  // 5. 秒传关闭：同用户重复上传 → 409
  const filesBeforeOff = new Set(listFiles(storageRoot));
  const off = await upload(portOff, authOff, content, filename, lastModified);
  const addedOff = listFiles(storageRoot).filter((f) => !filesBeforeOff.has(f));
  assert(
    off.status === 409 && off.body.code === 409 && addedOff.length === 0,
    'INSTANT_UPLOAD_ENABLED=false 时重复上传返回 409 且无残留',
  );

  // 6. 跨用户相同文件：秒传命中并生成本人独立元数据行，共享物理文件（T-7.10 语义）
  const filesBeforeCross = new Set(listFiles(storageRoot));
  const cross = await upload(portOn, authB, content, filename, lastModified);
  const crossData = cross.body.data ?? {};
  const addedCross = listFiles(storageRoot).filter((f) => !filesBeforeCross.has(f));
  const [crossRows] = await connection.execute(
    'SELECT uploader_id, id, stored_name FROM resources WHERE file_key = ? ORDER BY created_at',
    [firstData.fileKey],
  );
  assert(
    cross.status === 200 &&
      crossData.instantUpload === true &&
      crossData.id !== firstData.id &&
      crossData.uploaderId === userB &&
      crossData.storedName === firstData.storedName &&
      addedCross.length === 0 &&
      crossRows.length === 2 &&
      crossRows.some((r) => r.uploader_id === userA && r.id === firstData.id) &&
      crossRows.some((r) => r.uploader_id === userB && r.id === crossData.id),
    '不同用户上传相同文件秒传命中：生成本人独立元数据行并复用物理文件（不泄露他人资源行）',
  );

  if (failures.length) {
    console.error(`T-4.5 文件标识与秒传探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.5 文件标识前后端一致性与秒传开关探针全部通过（FR-18 / §2）');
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
  await vite.close().catch(() => {});
  for (const child of children) if (!child.killed) child.kill('SIGTERM');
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
}
