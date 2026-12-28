#!/usr/bin/env node
/**
 * T-9.1 预览权限与统一预览数据接口探针（FR-38 / FR-41 / §6.2）
 *
 * 自包含启动真实后端（3149），隔离存储目录与测试账号，覆盖：
 * 1. 未登录调 /preview 与 /content 均 401；猜测静态存储路径均 404
 * 2. 8 类白名单资源的元信息、类型判定、contentUrl 与按角色/归属计算的 actions
 * 3. 鉴权流式读取字节一致、安全响应头、HTTP Range（206/416/400）
 * 4. 资源不存在与物理文件缺失均返回 1012/404
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-preview-access.mjs`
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
const port = 3149;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_pv_a_${suffix}`;
const userB = `__probe_pv_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-preview-${suffix}`);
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

const fixtures = [
  [
    'pdf',
    '报告.pdf',
    '.pdf',
    'application/pdf',
    'pdf',
    Buffer.from('%PDF-1.4\n'.repeat(300), 'utf8'),
    userA,
  ],
  [
    'png',
    '封面.png',
    '.png',
    'image/png',
    'image',
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(200, 0x41),
    ]),
    userA,
  ],
  [
    'mp4',
    '片段.mp4',
    '.mp4',
    'video/mp4',
    'video',
    Buffer.from('0123456789'.repeat(40), 'utf8'),
    userB,
  ],
  [
    'txt',
    '说明.txt',
    '.txt',
    'text/plain',
    'text',
    Buffer.from('纯文本内容\n'.repeat(30), 'utf8'),
    userA,
  ],
  [
    'md',
    '笔记.md',
    '.md',
    'text/markdown',
    'text',
    Buffer.from('# 标题\n内容\n'.repeat(20), 'utf8'),
    userB,
  ],
  [
    'csv',
    '数据.csv',
    '.csv',
    'text/csv',
    'text',
    Buffer.from('a,b\n1,2\n'.repeat(20), 'utf8'),
    userA,
  ],
  [
    'docx',
    '文档.docx',
    '.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'unsupported',
    Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 0x44)]),
    userB,
  ],
  [
    'zip',
    '压缩包.zip',
    '.zip',
    'application/zip',
    'unsupported',
    Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 0x5a)]),
    userA,
  ],
];

const filesByName = new Map();
for (const [key, name, , , , content] of fixtures) {
  const stored = `${suffix}-${key}-${name.slice(name.lastIndexOf('.'))}`;
  filesByName.set(key, stored);
  writeFileSync(join(storageRoot, stored), content);
}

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
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, hash],
    );
  }

  const baseTime = Date.now() - 1000_000;
  const ids = new Map();
  for (let i = 0; i < fixtures.length; i++) {
    const [key, originalName, extension, mime, , content, uploader] = fixtures[i];
    const id = `${userA}_${key}`;
    ids.set(key, id);
    const fileKey = createHash('sha256').update(`${suffix}|${key}`).digest('hex');
    const contentHash = createHash('sha256').update(content).digest('hex');
    await connection.execute(
      `INSERT INTO resources
        (id, original_name, stored_name, relative_path, size, mime, extension,
         file_key, content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        originalName,
        filesByName.get(key),
        filesByName.get(key),
        content.length,
        mime,
        extension,
        fileKey,
        contentHash,
        `备注-${key}`,
        uploader,
        new Date(baseTime + i * 1000),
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
    return `${csrfCookie}; ${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
      cookieValue(
        loginRes.headers.get('set-cookie'),
        process.env.SESSION_COOKIE_NAME || 'arkiv_session',
      ),
    )}`;
  }

  const cookieA = await login(userA);
  const cookieB = await login(userB);

  const unauthPreview = await realFetch(`${base}/${apiPrefix}/resources/${ids.get('pdf')}/preview`);
  const unauthContent = await realFetch(`${base}/${apiPrefix}/resources/${ids.get('pdf')}/content`);
  assert(
    unauthPreview.status === 401 && unauthContent.status === 401,
    '未登录调预览数据接口与流式内容接口均 401',
  );

  for (const path of [
    `/storage/${filesByName.get('pdf')}`,
    `/api/storage/${filesByName.get('pdf')}`,
    `/${apiPrefix}/resources/${filesByName.get('pdf')}/content`,
  ]) {
    const res = await realFetch(`${base}${path}`, { headers: { Cookie: cookieA } });
    assert(res.status === 404, `猜测存储路径无法获取文件：${path}`);
  }

  for (const [key, , extension, mime, expectedType, content, uploader] of fixtures) {
    const id = ids.get(key);
    const res = await realFetch(`${base}/${apiPrefix}/resources/${id}/preview`, {
      headers: { Cookie: cookieA },
    });
    const body = await res.json();
    const data = body.data ?? {};
    if (data.previewType !== expectedType || data.mime !== mime || data.size !== content.length) {
      console.error('  DEBUG meta', key, {
        expected: { mime, size: content.length, expectedType },
        actual: data,
      });
    }
    assert(
      res.status === 200 &&
        body.code === 0 &&
        data.id === id &&
        data.originalName === fixtures.find((f) => f[0] === key)[1] &&
        data.extension === extension &&
        data.mime === mime &&
        data.size === content.length &&
        data.uploaderId === uploader &&
        data.remark === `备注-${key}` &&
        data.previewType === expectedType &&
        data.contentUrl === `/api/resources/${id}/content` &&
        data.actions.preview === true &&
        data.actions.download === true &&
        data.actions.delete === (uploader === userA),
      `预览元信息/类型判定/操作权限正确：${key} → ${expectedType}`,
    );
  }

  const pdfContent = fixtures[0][5];
  const pdfId = ids.get('pdf');
  const full = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA },
  });
  const fullBytes = Buffer.from(await full.arrayBuffer());
  assert(
    full.status === 200 &&
      full.headers.get('content-type') === 'application/pdf' &&
      full.headers.get('content-length') === String(pdfContent.length) &&
      full.headers.get('accept-ranges') === 'bytes' &&
      full.headers.get('cache-control') === 'private, no-store' &&
      (full.headers.get('content-disposition') ?? '').includes("filename*=UTF-8''") &&
      fullBytes.equals(pdfContent),
    '鉴权流式读取字节一致且安全响应头齐全',
  );

  const range1 = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA, Range: 'bytes=0-9' },
  });
  assert(
    range1.status === 206 &&
      range1.headers.get('content-range') === `bytes 0-9/${pdfContent.length}` &&
      Buffer.from(await range1.arrayBuffer()).equals(pdfContent.subarray(0, 10)),
    'Range bytes=0-9 返回 206 与精确 10 字节',
  );

  const rangeSuffix = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA, Range: 'bytes=-5' },
  });
  assert(
    rangeSuffix.status === 206 &&
      Buffer.from(await rangeSuffix.arrayBuffer()).equals(pdfContent.subarray(-5)),
    'Range bytes=-5 返回末 5 字节',
  );

  const rangeOpen = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA, Range: `bytes=${pdfContent.length - 8}-` },
  });
  assert(
    rangeOpen.status === 206 &&
      Buffer.from(await rangeOpen.arrayBuffer()).equals(pdfContent.subarray(-8)),
    'Range bytes=N- 返回尾部区间',
  );

  const rangeTooFar = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA, Range: `bytes=${pdfContent.length}-` },
  });
  if (
    rangeTooFar.status !== 416 ||
    rangeTooFar.headers.get('content-range') !== `bytes */${pdfContent.length}`
  ) {
    console.error(
      '  DEBUG 416:',
      rangeTooFar.status,
      rangeTooFar.headers.get('content-range'),
      await rangeTooFar.clone().text(),
    );
  }
  assert(
    rangeTooFar.status === 416 &&
      rangeTooFar.headers.get('content-range') === `bytes */${pdfContent.length}`,
    '越界 Range 返回 416 与 Content-Range',
  );

  const rangeBad = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA, Range: 'bytes=abc' },
  });
  assert(rangeBad.status === 400, '畸形 Range 返回 400');

  const notFound = await realFetch(`${base}/${apiPrefix}/resources/not-exists-id/preview`, {
    headers: { Cookie: cookieA },
  });
  assert(
    notFound.status === 404 && (await notFound.json()).code === 1012,
    '不存在的资源返回 1012/404',
  );

  const otherPreview = await realFetch(`${base}/${apiPrefix}/resources/${ids.get('txt')}/preview`, {
    headers: { Cookie: cookieB },
  });
  const otherMeta = (await otherPreview.json()).data ?? {};
  assert(
    otherPreview.status === 200 &&
      otherMeta.previewType === 'text' &&
      otherMeta.actions.delete === false,
    'P03：子管理员可预览他人资源，P05：删除仍禁用',
  );

  const pdfPath = join(storageRoot, filesByName.get('pdf'));
  const pdfBackup = readFileSync(pdfPath);
  rmSync(pdfPath);
  const missingPhysical = await realFetch(`${base}/${apiPrefix}/resources/${pdfId}/content`, {
    headers: { Cookie: cookieA },
  });
  assert(
    missingPhysical.status === 404 && (await missingPhysical.json()).code === 1012,
    '物理文件缺失时流式接口返回 1012/404，不泄露磁盘路径',
  );
  writeFileSync(pdfPath, pdfBackup);

  console.log(
    `T-9.1 预览权限与统一预览数据接口探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（FR-38 / FR-41）'}`,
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
