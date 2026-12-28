#!/usr/bin/env node
/**
 * T-8.1 列表查询接口探针（FR-20 / §4.3 / P03～P05）
 *
 * 自包含启动真实后端（3141），覆盖：
 * 1. 子管理员登录后获取全部资源列表，字段与 §4.3 一致且不泄露磁盘路径/摘要
 * 2. 文件类型分类、大小、上传者名称、上传时间、备注正确
 * 3. 可用操作按角色与归属计算：子管理员不含「删除他人资源」，超管可删任意
 * 4. 基础分页稳定不重复/不漏项，非法参数返回 400，未登录返回 401
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-resources-list.mjs`
 */
import { spawn } from 'node:child_process';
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
const port = 3141;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_list_a_${suffix}`;
const userB = `__probe_list_b_${suffix}`;
const password = 'ProbePass#2026';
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

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: { ...process.env, SERVER_PORT: String(port), INSTANT_UPLOAD_ENABLED: 'false' },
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
  });
  const hash = await bcrypt.hash(password, 8);
  for (const [username, role] of [
    [userA, 'SUB_ADMIN'],
    [userB, 'SUPER_ADMIN'],
  ]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 0, NOW(3))`,
      [username, username, hash, role],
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

  async function login(username) {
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
      body: JSON.stringify({ username, password }),
    });
    const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
      cookieValue(
        loginRes.headers.get('set-cookie'),
        process.env.SESSION_COOKIE_NAME || 'arkiv_session',
      ),
    )}`;
    return { csrfToken, cookie: `${csrfCookie}; ${sessionCookie}` };
  }

  const authA = await login(userA);
  const authB = await login(userB);
  assert(
    authA.cookie.includes('arkiv_session=') && authB.cookie.includes('arkiv_session='),
    '两类角色登录成功',
  );

  async function upload(auth, content, filename, mime, remark) {
    const form = new FormData();
    form.append('file', new Blob([content], { type: mime }), filename);
    form.append('lastModified', String(1700000000000));
    form.append('remark', remark);
    const res = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrfToken },
      body: form,
    });
    const body = await res.json();
    if (body.data?.storedName) storedFiles.push(body.data.storedName);
    return { status: res.status, body };
  }

  const pdf = Buffer.from('%PDF-1.4\n% probe list\n' + 'A'.repeat(64), 'utf8');
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0x21),
  ]);
  const txt = Buffer.from('列表接口探针文本\n', 'utf8');
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 0x30)]);

  const upA1 = await upload(authA, pdf, '年度报告.pdf', 'application/pdf', 'A 的 PDF');
  const upA2 = await upload(authA, png, '封面.png', 'image/png', 'A 的图片');
  const upB1 = await upload(authB, txt, '说明.txt', 'text/plain', 'B 的文本');
  const upB2 = await upload(authB, zip, '归档.zip', 'application/zip', 'B 的压缩包');
  assert(
    [upA1, upA2, upB1, upB2].every((r) => r.status === 200 && r.body.code === 0),
    '两类角色各上传 2 个不同类型文件作为测试数据',
  );

  const expectedKeys = [
    'actions',
    'category',
    'createdAt',
    'extension',
    'id',
    'mime',
    'originalName',
    'remark',
    'size',
    'uploaderId',
    'uploaderName',
  ].sort();

  const listRes = await realFetch(`${base}/${apiPrefix}/resources`, {
    headers: { Cookie: authA.cookie },
  });
  const listBody = await listRes.json();
  const items = listBody.data?.items ?? [];
  assert(
    listRes.status === 200 &&
      listBody.code === 0 &&
      listBody.data?.total === 4 &&
      items.length === 4,
    '子管理员 GET /api/resources 返回全部 4 条资源与总数',
  );
  assert(
    listBody.data?.page === 1 && listBody.data?.pageSize === 20,
    '默认分页元信息 page=1, pageSize=20',
  );
  assert(
    items.every(
      (item) => JSON.stringify(Object.keys(item).sort()) === JSON.stringify(expectedKeys),
    ),
    '列表项字段与 §4.3 一致，不泄露 storedName/relativePath/contentHash/fileKey',
  );

  const byId = new Map(items.map((item) => [item.id, item]));
  const cases = [
    [upA1.body.data.id, 'pdf', 'application/pdf', pdf.length, userA, userA, 'A 的 PDF'],
    [upA2.body.data.id, 'image', 'image/png', png.length, userA, userA, 'A 的图片'],
    [upB1.body.data.id, 'text', 'text/plain', txt.length, userB, userB, 'B 的文本'],
    [upB2.body.data.id, 'archive', 'application/zip', zip.length, userB, userB, 'B 的压缩包'],
  ];
  for (const [id, category, mime, size, uploaderId, uploaderName, remark] of cases) {
    const item = byId.get(id);
    const ok =
      item &&
      item.category === category &&
      item.mime === mime &&
      item.size === size &&
      item.uploaderId === uploaderId &&
      item.uploaderName === uploaderName &&
      item.remark === remark &&
      !Number.isNaN(Date.parse(item.createdAt));
    if (!ok)
      console.error(
        '  expected',
        { category, mime, size, uploaderId, uploaderName, remark },
        'actual',
        item,
      );
    assert(ok, `列表项字段正确：${remark}`);
  }

  assert(
    items.every((item) => item.actions.preview === true && item.actions.download === true),
    'P03：已登录用户可预览/下载全部资源',
  );
  assert(
    items.every((item) => item.actions.delete === (item.uploaderId === userA)),
    'P04/P05：子管理员操作列不含「删除他人资源」，仅本人资源可删',
  );

  const listBRes = await realFetch(`${base}/${apiPrefix}/resources`, {
    headers: { Cookie: authB.cookie },
  });
  const listB = await listBRes.json();
  assert(
    listBRes.status === 200 &&
      listB.data?.total === 4 &&
      listB.data?.items.every((item) => item.actions.delete === true),
    'P05：超管可删除任意资源',
  );

  const p1 = await (
    await realFetch(`${base}/${apiPrefix}/resources?page=1&pageSize=2`, {
      headers: { Cookie: authA.cookie },
    })
  ).json();
  const p2 = await (
    await realFetch(`${base}/${apiPrefix}/resources?page=2&pageSize=2`, {
      headers: { Cookie: authA.cookie },
    })
  ).json();
  const ids = [...(p1.data?.items ?? []), ...(p2.data?.items ?? [])].map((item) => item.id);
  assert(
    p1.data?.total === 4 &&
      p2.data?.total === 4 &&
      new Set(ids).size === 4 &&
      p1.data?.items.length === 2 &&
      p2.data?.items.length === 2,
    '基础分页不重复、不漏项且 total 一致',
  );
  const allCreated = items.map((item) => `${item.createdAt}|${item.id}`);
  const paged = ids.map((id) => {
    const item = byId.get(id);
    return `${item.createdAt}|${item.id}`;
  });
  assert(allCreated.join(',') === paged.join(','), '分页与全量排序一致（createdAt DESC, id DESC）');

  for (const bad of ['page=0', 'pageSize=0', 'pageSize=101', 'page=abc']) {
    const res = await realFetch(`${base}/${apiPrefix}/resources?${bad}`, {
      headers: { Cookie: authA.cookie },
    });
    const body = await res.json();
    assert(res.status === 400 && body.code === 1001, `非法查询参数被拒绝：${bad}`);
  }

  const unauth = await realFetch(`${base}/${apiPrefix}/resources`);
  assert(unauth.status === 401, '未登录访问资源列表返回 401');

  const dirEntries = readdirSync(storageRoot).filter((name) => storedFiles.includes(name));
  assert(dirEntries.length === storedFiles.length, '测试数据物理文件均已落盘');

  if (failures.length) {
    console.error(`T-8.1 列表查询接口探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-8.1 列表查询接口探针全部通过（FR-20）');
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
}
