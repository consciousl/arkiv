#!/usr/bin/env node
/**
 * T-4.1 格式白名单配置与前后端同源探针（FR-10 / FR-70）
 *
 * 自包含启动两个真实后端进程（不同端口）：
 * - 3101：默认 config/default.yaml 白名单
 * - 3102：UPLOAD_ALLOWED_EXTENSIONS=".pdf,.txt" 覆盖
 * 验证：
 * 1. 未登录访问 GET /api/uploads/config 返回 401
 * 2. 默认白名单与 YAML 一致，accept / allowedExtensionsHint 同源生成，
 *    .mov/.avi/.exe 不在白名单
 * 3. 覆盖配置后接口与服务端 FileSafetyService 校验同步收窄，
 *    非法格式提示包含当前允许扩展名
 * 探针账号统一使用 __probe_upload_config_ 前缀，结束后清理自身数据。
 *
 * 用法：`node scripts/probe-upload-config.mjs`（需先构建 @arkiv/server 与 @arkiv/shared）
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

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
const expectedExtensions = rawConfig.upload.allowedExtensions;
const username = `__probe_upload_config_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';
const children = [];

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

function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: { ...process.env, SERVER_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (text.includes('ERROR') || text.includes('ConfigValidationError')) {
      console.error(`[server:${port}] ${text.trim()}`);
    }
  });
  return child;
}

async function waitHealthy(port) {
  const url = `http://127.0.0.1:${port}/health`;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中，继续等待
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务端口 ${port} 在 10 秒内未就绪`);
}

async function login(port) {
  const base = `http://127.0.0.1:${port}`;
  const csrfRes = await fetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfBody = await csrfRes.json();
  const csrfToken = csrfBody.data?.csrfToken ?? '';
  const csrfCookiePart = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';

  const res = await fetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
      Cookie: csrfCookiePart,
    },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  const sessionCookie = cookieValue(setCookie, process.env.SESSION_COOKIE_NAME || 'arkiv_session');
  return { status: res.status, setCookie, sessionCookie };
}

async function getUploadConfig(port, cookie) {
  const res = await fetch(`http://127.0.0.1:${port}/${apiPrefix}/uploads/config`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  return { status: res.status, body: await res.json() };
}

let connection;
let previousExtensions;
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

  startServer(3101);
  startServer(3102, { UPLOAD_ALLOWED_EXTENSIONS: '.pdf,.txt' });
  await waitHealthy(3101);
  await waitHealthy(3102);

  const anon = await getUploadConfig(3101, '');
  assert(anon.status === 401, '未登录访问 GET /api/uploads/config 返回 401');

  const auth = await login(3101);
  assert(
    auth.status === 200 && auth.sessionCookie.length > 0,
    '探针账号登录成功并获得签名会话 cookie',
  );
  const cookie = `${process.env.SESSION_COOKIE_NAME || 'arkiv_session'}=${encodeURIComponent(auth.sessionCookie)}`;

  const defaultRes = await getUploadConfig(3101, cookie);
  const def = defaultRes.body.data;
  const expectedAccept = expectedExtensions.join(',');
  const expectedHint = expectedExtensions
    .map((e) => e.replace(/^\./, '').toUpperCase())
    .join(' / ');
  assert(defaultRes.status === 200 && defaultRes.body.code === 0, '默认配置下接口返回 200');
  assert(
    JSON.stringify(def?.allowedExtensions) === JSON.stringify(expectedExtensions),
    'allowedExtensions 与 config/default.yaml 完全一致',
  );
  assert(def?.accept === expectedAccept, 'accept 由白名单同源生成');
  assert(def?.allowedExtensionsHint === expectedHint, '中文格式说明由白名单同源生成');
  assert(
    !def?.allowedExtensions.some((e) => ['.mov', '.avi', '.exe'].includes(e)),
    '.mov/.avi/.exe 不在白名单（FR-33 / FR-14）',
  );

  const overrideRes = await getUploadConfig(3102, cookie);
  const ov = overrideRes.body.data;
  assert(
    overrideRes.status === 200 &&
      JSON.stringify(ov?.allowedExtensions) === JSON.stringify(['.pdf', '.txt']) &&
      ov?.accept === '.pdf,.txt' &&
      ov?.allowedExtensionsHint === 'PDF / TXT',
    'UPLOAD_ALLOWED_EXTENSIONS 覆盖后接口 accept 与提示同步收窄',
  );

  // 服务端校验同源：直接加载覆盖配置下的 FileSafetyService 验证拒绝行为与提示
  previousExtensions = process.env.UPLOAD_ALLOWED_EXTENSIONS;
  process.env.UPLOAD_ALLOWED_EXTENSIONS = '.pdf,.txt';
  const { AppConfigService } = await import('../apps/server/dist/config/config.service.js');
  const { loadAppConfig } = await import('../apps/server/dist/config/config-loader.js');
  const { FileSafetyService } = await import('../apps/server/dist/common/security/file-safety.js');
  const safety = new FileSafetyService(AppConfigService.fromConfig(loadAppConfig()));
  let rejectedMessage = '';
  try {
    safety.validateMeta(
      'report.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  } catch (err) {
    rejectedMessage = String(err.message ?? '');
  }
  assert(
    rejectedMessage.includes('文件格式不在允许范围内') &&
      rejectedMessage.includes('当前支持：PDF / TXT'),
    '覆盖配置后服务端拒收 .docx 且提示当前允许格式',
  );
  assert(
    safety.acceptAttribute() === ov.accept &&
      safety.allowedExtensionsHint() === ov.allowedExtensionsHint,
    '服务端 FileSafetyService 与下发配置的 accept/提示逐字一致',
  );

  if (failures.length) {
    console.error(`T-4.1 上传白名单探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.1 格式白名单配置与前后端同源探针全部通过（FR-10 / FR-70）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (process.env.UPLOAD_ALLOWED_EXTENSIONS === '.pdf,.txt' && previousExtensions !== undefined) {
    process.env.UPLOAD_ALLOWED_EXTENSIONS = previousExtensions;
  }
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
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
