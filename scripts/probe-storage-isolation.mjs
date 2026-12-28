#!/usr/bin/env node
/**
 * T-13.2 上传目录不可执行脚本与目录隔离探针（§6.2 / §5.4 / §6.5）
 *
 * 启动真实后端（3176），验证：
 * 1. 存储根/临时目录不在 web 根下，白名单不含脚本扩展名，无静态托管，安全头含 nosniff
 * 2. 上传含 <script> 内容的 .txt 后落盘为 UUID 重命名，任何静态/猜测 URL 均 404
 * 3. 鉴权下载返回 attachment + nosniff + text/plain，预览内容接口同样 nosniff
 * 4. 上传 .html/.js/.svg 等脚本扩展名被 400 拒绝且无磁盘残留
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-storage-isolation.mjs`
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
const port = 3176;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const username = `__probe_isolate_${suffix}`;
const password = 'ProbeAudit#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-storage-isolation-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');
const scriptContent = Buffer.from(
  '<script>window.__arkiv_xss__ = 1; alert("xss")</script>\n',
  'utf8',
);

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
  // 1. 静态隔离核查
  const webRoot = resolve(ROOT, 'apps', 'web');
  const defaultStorage = resolve(ROOT, String(defaults.storage.root));
  const defaultTemp = resolve(ROOT, String(defaults.storage.tempDir));
  assert(
    !defaultStorage.startsWith(webRoot + '\\') &&
      !defaultStorage.startsWith(webRoot + '/') &&
      !defaultTemp.startsWith(webRoot + '\\') &&
      !defaultTemp.startsWith(webRoot + '/'),
    '默认存储根与临时目录均不在 web 根下',
  );
  const extensions = defaults.upload.allowedExtensions.map((e) => String(e).toLowerCase());
  const scriptExts = [
    '.html',
    '.htm',
    '.js',
    '.mjs',
    '.cjs',
    '.svg',
    '.php',
    '.phtml',
    '.exe',
    '.sh',
  ];
  assert(
    scriptExts.every((ext) => !extensions.includes(ext)),
    `格式白名单不含脚本扩展名（${scriptExts.join(' ')}）`,
  );
  const securitySource = readFileSync(
    join(ROOT, 'apps', 'server', 'src', 'common', 'security', 'register-security.middleware.ts'),
    'utf8',
  );
  const appSource = join(ROOT, 'apps', 'server', 'src');
  const staticHosting = readdirSync(appSource, { recursive: true })
    .filter((entry) => String(entry).endsWith('.ts'))
    .map((entry) => readFileSync(join(appSource, String(entry)), 'utf8'))
    .some((code) => /express\.static|useStaticAssets|serveStatic/.test(code));
  assert(
    securitySource.includes('X-Content-Type-Options') &&
      securitySource.includes('nosniff') &&
      !staticHosting,
    '全局 nosniff 安全头存在且源码无静态目录托管',
  );

  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUPER_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [username, username, await bcrypt.hash(password, 8)],
  );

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
      Origin: base,
    },
    body: JSON.stringify({ username, password }),
  });
  assert(loginRes.ok, '探针超管登录成功');
  const cookie = `${csrfCookie}; ${cookieName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), cookieName),
  )}`;

  const upload = (content, filename, mime) => {
    const form = new FormData();
    form.append('file', new Blob([content], { type: mime }), filename);
    return realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
      body: form,
    });
  };

  // 2. 上传含脚本内容的白名单 .txt
  const okRes = await upload(scriptContent, '恶意脚本.txt', 'text/plain');
  const okBody = await okRes.json();
  const storedName = okBody.data?.storedName;
  const resourceId = okBody.data?.id;
  assert(
    okRes.status === 200 &&
      okBody.data?.sha256 === createHash('sha256').update(scriptContent).digest('hex'),
    '白名单 .txt 含脚本内容可上传且字节一致',
  );
  assert(
    /^[0-9a-f-]{36}\.txt$/i.test(storedName ?? '') && storedName !== '恶意脚本.txt',
    `落盘文件 UUID 重命名（${storedName}）`,
  );
  assert(existsSync(join(storageRoot, storedName)), '磁盘存在对应 UUID 文件');

  // 3. 静态/猜测 URL 均 404（匿名与登录）
  const guesses = [
    `/storage/${storedName}`,
    `/storage/direct/${storedName}`,
    `/temp/${storedName}`,
    `/uploads/${storedName}`,
    `/files/${storedName}`,
    `/static/${storedName}`,
    '/恶意脚本.txt',
    `/storage/${encodeURIComponent('恶意脚本.txt')}`,
    `/storage/../storage/${storedName}`,
  ];
  const leaks = [];
  for (const path of guesses) {
    for (const auth of [false, true]) {
      const res = await realFetch(`${base}${path}`, {
        headers: auth ? { Cookie: cookie } : {},
      });
      const text = await res.text();
      if (res.status !== 404 || text.includes('__arkiv_xss__')) {
        leaks.push(`${path}(${auth ? 'auth' : 'anon'})=${res.status}`);
      }
    }
  }
  assert(leaks.length === 0, `${guesses.length} 条静态/猜测 URL 匿名与登录均 404 且不含脚本内容`);

  // 4. 鉴权下载与预览仅作为数据返回
  const dl = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/download`, {
    headers: { Cookie: cookie },
  });
  const dlText = await dl.text();
  assert(
    dl.status === 200 &&
      (dl.headers.get('content-disposition') ?? '').startsWith('attachment;') &&
      (dl.headers.get('x-content-type-options') ?? '').toLowerCase() === 'nosniff' &&
      (dl.headers.get('content-type') ?? '').startsWith('text/plain') &&
      dlText === scriptContent.toString('utf8'),
    '鉴权下载返回 attachment + nosniff + text/plain，脚本文本不被执行',
  );
  const content = await realFetch(`${base}/${apiPrefix}/resources/${resourceId}/content`, {
    headers: { Cookie: cookie },
  });
  assert(
    content.status === 200 &&
      (content.headers.get('x-content-type-options') ?? '').toLowerCase() === 'nosniff',
    '鉴权预览内容接口带 nosniff，仅作数据返回',
  );

  // 5. 脚本扩展名上传被拒
  const uploadCountBefore = readdirSync(storageRoot).length;
  const rejected = [];
  for (const [filename, mime] of [
    ['evil.html', 'text/html'],
    ['evil.js', 'application/javascript'],
    ['evil.svg', 'image/svg+xml'],
    ['evil.php', 'application/x-httpd-php'],
  ]) {
    const res = await upload(scriptContent, filename, mime);
    const body = await res.json();
    rejected.push(res.status >= 400 && body.code !== 0);
  }
  assert(
    rejected.every(Boolean) && readdirSync(storageRoot).length === uploadCountBefore,
    '脚本扩展名上传全部被拒且无磁盘残留',
  );

  console.log(
    `T-13.2 上传目录隔离与脚本不可执行探针${failures.length ? `未通过：${failures.length} 项` : '全部通过（§6.2 / §5.4 / §6.5）'}`,
  );
  if (failures.length) process.exitCode = 1;
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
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
  rmSync(isolatedRoot, { recursive: true, force: true });
}
