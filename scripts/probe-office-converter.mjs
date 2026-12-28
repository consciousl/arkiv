#!/usr/bin/env node
/**
 * T-9.9 Office 仅下载 + 预留转换器接口探针（FR-34 / §9 暂缓）
 *
 * 启动真实后端（3157）：
 * 1. 6 种 Office 格式预览元信息均为 unsupported 且允许下载，下载字节与源文件一致
 * 2. 转换器适配接口存在、空实现未启用、未被任何请求路径调用
 * 3. 项目依赖中不含 Office 转换/常驻重型服务
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-office-converter.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
const port = 3157;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_off_a_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-office-converter-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const fixtures = [
  { key: 'doc', ext: '.doc', mime: 'application/msword' },
  {
    key: 'docx',
    ext: '.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  { key: 'xls', ext: '.xls', mime: 'application/vnd.ms-excel' },
  {
    key: 'xlsx',
    ext: '.xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  { key: 'ppt', ext: '.ppt', mime: 'application/vnd.ms-powerpoint' },
  {
    key: 'pptx',
    ext: '.pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  },
].map((item) => ({
  ...item,
  id: `${userA}_${item.key}`,
  name: `文档${item.ext}`,
  storedName: `${suffix}-${item.key}${item.ext}`,
  content: Buffer.from(`OFFICE_DOWNLOAD_ONLY_${item.key}_${suffix}`, 'utf8'),
}));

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
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, hash],
  );
  const baseTime = Date.now() - 1000_000;
  for (let i = 0; i < fixtures.length; i++) {
    const item = fixtures[i];
    const createdAt = new Date(baseTime + i * 1000).toISOString().slice(0, 23).replace('T', ' ');
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        item.id,
        item.name,
        item.storedName,
        item.storedName,
        item.content.length,
        item.mime,
        item.ext,
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(item.content).digest('hex'),
        '',
        userA,
        createdAt,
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
    await new Promise((r) => setTimeout(r, 100));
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
  const cookie = `${csrfCookie}; ${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;

  for (const item of fixtures) {
    const res = await realFetch(`${base}/${apiPrefix}/resources/${item.id}/preview`, {
      headers: { Cookie: cookie },
    });
    const data = (await res.json()).data ?? {};
    assert(
      res.status === 200 &&
        data.previewType === 'unsupported' &&
        data.actions?.download === true &&
        data.actions?.preview === true,
      `${item.ext} 仅下载（unsupported + download=true）`,
    );
    const dl = await realFetch(`${base}${data.contentUrl}`, { headers: { Cookie: cookie } });
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert(dl.ok && bytes.equals(item.content), `${item.ext} 下载字节与源文件一致`);
  }

  const require = createRequire(import.meta.url);
  const converter = require('../apps/server/dist/modules/preview/office-converter.interface.js');
  assert(
    typeof converter.OFFICE_CONVERTER === 'symbol' &&
      converter.NoopOfficeConverter &&
      converter.isOfficeDownloadOnly,
    '转换器适配接口与空实现存在且导出',
  );
  const instance = new converter.NoopOfficeConverter();
  assert(
    instance.isEnabled() === false &&
      (await instance.convert({ relativePath: 'x', extension: '.docx', mime: '', size: 1 }))
        .available === false,
    '转换器空实现未启用且不执行转换',
  );
  assert(
    fixtures.every((item) => converter.isOfficeDownloadOnly(item.ext)) &&
      !converter.isOfficeDownloadOnly('.pdf'),
    'Office 仅下载判定覆盖 6 种格式且不影响 PDF',
  );

  const sources = [
    'apps/server/src/modules/preview/preview.controller.ts',
    'apps/server/src/modules/preview/preview.service.ts',
    'apps/server/src/modules/preview/preview-policy.ts',
  ]
    .map((file) => readFileSync(join(ROOT, file), 'utf8'))
    .join('\n');
  assert(!/\.convert\s*\(/.test(sources), '转换器 convert 未被任何预览请求路径调用');

  const pkgText =
    readFileSync(join(ROOT, 'package.json'), 'utf8') +
    readFileSync(join(ROOT, 'apps/server/package.json'), 'utf8') +
    readFileSync(join(ROOT, 'apps/web/package.json'), 'utf8');
  assert(
    !/libreoffice|unoconv|pandoc|officegen|mammoth|docx-preview/i.test(pkgText),
    '项目未引入 Office 转换相关依赖或常驻重型服务',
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
  console.error(`T-9.9 Office 仅下载探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-9.9 Office 仅下载与转换器接口预留探针全部通过（FR-34）');
}
