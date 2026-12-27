#!/usr/bin/env node
/**
 * T-4.3 流式 multipart 直传接口端到端探针（FR-14 / §5.4）
 *
 * 自包含启动真实后端（3106），覆盖：
 * 1. 未登录 401、缺 CSRF 403
 * 2. 正常直传 PDF（含 remark）：SHA-256/大小/UUID 存储名一致、文件内容正确、无 .part 残留
 * 3. 非法扩展名（.exe）、伪装类型（.pdf 内容实为 PNG）、格式不匹配（.docx 内容实为 PDF）拒收且无残留
 * 4. 超过直传阈值（20MB+）被拒并提示走分片上传
 * 5. 20MB 文件上传时服务端常驻内存无明显增长（流式，非整文件读入内存）
 * 6. 中断 multipart 请求不产生半截最终文件
 * 探针数据自动清理，不触碰业务文件。
 *
 * 用法：`node scripts/probe-direct-upload.mjs`
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const execFileAsync = promisify(execFile);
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
const MB = 1024 * 1024;
const port = 3106;
const base = `http://127.0.0.1:${port}`;
const username = `__probe_direct_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';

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

function snapshot() {
  return {
    root: new Set(listFiles(storageRoot)),
    direct: new Set(listFiles(join(storageRoot, 'direct'))),
  };
}

function newFiles(before) {
  return {
    root: listFiles(storageRoot).filter((f) => !before.root.has(f)),
    direct: listFiles(join(storageRoot, 'direct')).filter((f) => !before.direct.has(f)),
  };
}

function pdfContent(size) {
  const head = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n');
  const body = Buffer.alloc(Math.max(0, size - head.length), 0x41);
  return Buffer.concat([head, body]);
}

async function rssOf(pid) {
  const { stdout } = await execFileAsync('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-Process -Id ${pid}).WorkingSet64`,
  ]);
  return Number(String(stdout).trim());
}

const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
  cwd: ROOT,
  env: { ...process.env, SERVER_PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error(`[server:${port}] ${text}`);
});

let connection;
const uploadedFiles = [];
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
  });
  const hash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, hash],
  );

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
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
    body: JSON.stringify({ username, password }),
  });
  const sessionCookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(
    cookieValue(
      loginRes.headers.get('set-cookie'),
      process.env.SESSION_COOKIE_NAME || 'arkiv_session',
    ),
  )}`;

  const cookieHeader = `${csrfCookie}; ${sessionCookie}`;

  const upload = (content, filename, mime, remark, extraHeaders = {}) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: mime }), filename);
    if (remark !== undefined) form.append('remark', remark);
    return realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrfToken, ...extraHeaders },
      body: form,
    });
  };

  // 1. 认证与 CSRF
  const anonForm = new FormData();
  anonForm.append('file', new Blob([pdfContent(128)], { type: 'application/pdf' }), 'a.pdf');
  const noAuth = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
    method: 'POST',
    headers: { Cookie: csrfCookie, 'X-CSRF-Token': csrfToken },
    body: anonForm,
  });
  assert(noAuth.status === 401, '未登录直传返回 401');
  const noCsrf = await upload(pdfContent(128), 'a.pdf', 'application/pdf', '', {
    'X-CSRF-Token': '',
  });
  assert(noCsrf.status === 403, '缺少 CSRF token 直传返回 403');

  // 2. 正常直传
  const before = snapshot();
  const content = pdfContent(2048);
  const expectedHash = createHash('sha256').update(content).digest('hex');
  const okRes = await upload(content, '说明文档.pdf', 'application/pdf', '项目说明');
  const okBody = await okRes.json();
  const storedName = okBody.data?.storedName ?? '';
  uploadedFiles.push(storedName);
  const created = newFiles(before);
  assert(
    okRes.status === 200 &&
      okBody.code === 0 &&
      okBody.data?.originalName === '说明文档.pdf' &&
      okBody.data?.size === content.length &&
      okBody.data?.sha256 === expectedHash &&
      okBody.data?.remark === '项目说明' &&
      /^[0-9a-f-]{36}\.pdf$/i.test(storedName),
    `正常直传返回 200、元信息/摘要/UUID 存储名正确（status=${okRes.status}, body=${JSON.stringify(okBody.data ?? okBody)}）`,
  );
  assert(okBody.data?.relativePath === undefined, '响应体不暴露内部相对路径');
  assert(
    created.root.length === 1 &&
      created.root[0] === storedName &&
      created.direct.length === 0 &&
      readFileSync(join(storageRoot, storedName)).equals(content),
    '磁盘落盘字节一致且无 .part 残留',
  );

  // 3. 三重校验拒绝与清理
  for (const [label, buf, filename, mime] of [
    ['非法扩展名 .exe', pdfContent(64), 'malware.exe', 'application/pdf'],
    [
      '伪装 MIME（.pdf 内容实为 PNG）',
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(32),
      ]),
      'fake.pdf',
      'application/pdf',
    ],
    [
      '伪装扩展名（.docx 内容实为 PDF）',
      pdfContent(64),
      'fake.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
  ]) {
    const snap = snapshot();
    const res = await upload(buf, filename, mime, '');
    const body = await res.json();
    const added = newFiles(snap);
    assert(
      res.status === 400 &&
        body.code === 1002 &&
        added.root.length === 0 &&
        added.direct.length === 0,
      `${label} 被拒且磁盘无残留（${body.message}）`,
    );
  }

  // 4. 超过直传阈值（20MB+）被拒并提示分片
  const overThreshold = await upload(pdfContent(20 * MB + 1), 'big.pdf', 'application/pdf', '');
  const overBody = await overThreshold.json();
  assert(
    overThreshold.status === 400 && overBody.message.includes('请走分片上传'),
    '超过直传阈值被拒并提示走分片上传',
  );

  // 5. 20MB 直传 + 服务端常驻内存监控
  const beforeMem = await rssOf(child.pid);
  const big = pdfContent(20 * MB);
  const bigExpectedHash = createHash('sha256').update(big).digest('hex');
  const samples = [beforeMem];
  const monitor = setInterval(() => {
    void rssOf(child.pid)
      .then((value) => samples.push(value))
      .catch(() => {});
  }, 100);
  const bigSnap = snapshot();
  const bigRes = await upload(big, 'large20mb.pdf', 'application/pdf', '20MB 流式验证');
  const bigBody = await bigRes.json();
  clearInterval(monitor);
  await rssOf(child.pid)
    .then((value) => samples.push(value))
    .catch(() => {});
  const bigStored = bigBody.data?.storedName ?? '';
  uploadedFiles.push(bigStored);
  const peakGrowthMb = (Math.max(...samples) - beforeMem) / MB;
  const bigAdded = newFiles(bigSnap);
  assert(
    bigRes.status === 200 &&
      bigBody.data?.size === big.length &&
      bigBody.data?.sha256 === bigExpectedHash &&
      bigAdded.root.length === 1 &&
      bigAdded.root[0] === bigStored &&
      bigAdded.direct.length === 0,
    '20MB 直传成功、SHA-256 与磁盘内容一致、无 .part 残留',
  );
  assert(
    peakGrowthMb < 60,
    `20MB 上传期间服务端 RSS 峰值增长 ${peakGrowthMb.toFixed(1)} MB（< 60 MB，流式无整包缓冲）`,
  );

  // 6. 中断请求不产生半截最终文件
  const abortSnap = snapshot();
  await new Promise((resolveReq) => {
    const boundary = '----ArkivProbeBoundary';
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="aborted.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
    );
    import('node:http').then(({ default: http }) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/${apiPrefix}/uploads/direct`,
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            'X-CSRF-Token': csrfToken,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': preamble.length + 2 * MB,
          },
        },
        () => {},
      );
      request.on('error', () => resolveReq());
      request.write(preamble);
      request.write(Buffer.from('%PDF-1.4\n', 'ascii'));
      request.write(Buffer.alloc(2 * MB - preamble.length - 9, 0x42));
      setTimeout(() => {
        request.destroy();
        resolveReq();
      }, 120);
    });
  });
  await new Promise((r) => setTimeout(r, 900));
  const abortAdded = newFiles(abortSnap);
  assert(
    abortAdded.root.length === 0 && abortAdded.direct.length === 0,
    '中断 multipart 请求后无半截最终文件、无临时 .part 残留',
  );

  if (failures.length) {
    console.error(`T-4.3 直传接口探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.3 流式 multipart 直传探针全部通过（FR-14 / §5.4）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  for (const file of uploadedFiles) {
    if (file) {
      try {
        const { unlink } = await import('node:fs/promises');
        await unlink(join(storageRoot, file));
      } catch {
        // 忽略清理失败
      }
    }
  }
  if (!child.killed) child.kill('SIGTERM');
  if (connection) {
    try {
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [username]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        username,
        username,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [username]);
      await connection.execute('DELETE FROM users WHERE id = ?', [username]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end();
  }
}
