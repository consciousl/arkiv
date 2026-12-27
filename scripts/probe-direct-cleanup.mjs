#!/usr/bin/env node
/**
 * T-4.9 直传失败清理与脏数据防护探针（FR-56 / §6.4 / §5.3）
 *
 * 使用独立临时存储目录（temp/probe-cleanup-*）与真实后端（3113）：
 * - 模拟落库失败（临时重命名 resources 表）后返回 500，磁盘与数据库均无残留、无「上传完成」日志
 * - 恢复表后正常上传成功，证明无失败状态残留
 * - 非法扩展名与伪装格式失败后无 .part / 最终文件残留
 *
 * 用法：`node scripts/probe-direct-cleanup.mjs`
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import { File as NodeFile } from 'node:buffer';
import { FormData as NodeFormData } from 'undici';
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
const port = 3113;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}-${process.pid}`;
const storageRoot = join(ROOT, 'temp', `probe-cleanup-${probeId}`);
const tempRoot = join(ROOT, 'temp', `probe-cleanup-tmp-${probeId}`);
const username = `__probe_cleanup_${Date.now()}_${process.pid}`;
const password = 'ProbePass#2026';
const backupTable = `resources_probe_backup_${process.pid}`;
let child;
let tableRenamed = false;

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}

function snapshot(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...snapshot(abs));
    else if (entry.isFile()) result.push(`${abs.slice(storageRoot.length)}:${statSync(abs).size}`);
  }
  return result.sort();
}

function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}

async function waitHealthy() {
  child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // 启动中
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`服务端口 ${port} 未就绪`);
}

let connection;
try {
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });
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
  await waitHealthy();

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
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const sessionCookie = `${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  const cookieHeader = `${sessionCookie}; ${csrfCookie}`;
  assert(loginRes.ok, '探针账号登录成功');

  async function postDirect(fileName, bytes, mime) {
    const form = new NodeFormData();
    form.append('file', new NodeFile([bytes], fileName, { type: mime }), fileName);
    form.append('remark', '清理探针备注');
    const response = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
      method: 'POST',
      headers: { Cookie: cookieHeader, 'X-CSRF-Token': csrfToken, Origin: base },
      body: form,
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload };
  }

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const before = snapshot(storageRoot);
  assert(before.length === 0, '初始临时存储目录为空');

  // 1. 模拟落库失败：临时重命名 resources 表
  await connection.query(`RENAME TABLE resources TO \`${backupTable}\``);
  tableRenamed = true;
  const failed = await postDirect('T-4.9-落库失败.pdf', pdfBytes, 'application/pdf');
  assert(failed.status === 500, `模拟落库失败返回 500（实际 ${failed.status}）`);
  assert(snapshot(storageRoot).length === before.length, '落库失败后磁盘无 .part 与最终文件残留');
  const [missingRows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM audit_logs WHERE user_id = ? AND action = 'UPLOAD_COMPLETE'`,
    [username],
  );
  assert(missingRows[0].total === 0, '落库失败后无「上传完成」操作日志');

  await connection.query(`RENAME TABLE \`${backupTable}\` TO resources`);
  tableRenamed = false;
  const [emptyRows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM resources WHERE uploader_id = ?`,
    [username],
  );
  assert(emptyRows[0].total === 0, '恢复表后数据库中无该探测文件记录，列表不可见');

  // 2. 恢复后正常上传成功
  const okUpload = await postDirect('T-4.9-恢复成功.pdf', pdfBytes, 'application/pdf');
  assert(
    okUpload.status === 200 &&
      okUpload.payload?.code === 0 &&
      okUpload.payload?.data?.remark === '清理探针备注',
    '恢复后正常上传成功且备注正确',
  );
  assert(snapshot(storageRoot).length === 1, '成功上传后磁盘恰好 1 个最终文件');
  const [goodRows] = await connection.execute(
    `SELECT stored_name, remark FROM resources WHERE uploader_id = ?`,
    [username],
  );
  assert(
    goodRows.length === 1 && goodRows[0].stored_name === okUpload.payload.data.storedName,
    '数据库记录与磁盘文件一一对应，无孤儿文件',
  );

  // 3. 校验失败同样无残留
  const pngMagic = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(16, 0x41),
  ]);
  const badExt = await postDirect('T-4.9-非法.exe', Buffer.from('MZ'), 'application/octet-stream');
  const disguised = await postDirect('T-4.9-伪装.pdf', pngMagic, 'application/pdf');
  assert(badExt.status === 400 || badExt.status === 422, '非法扩展名被拒');
  assert(disguised.status === 400 || disguised.status === 422, '伪装格式被拒');
  assert(snapshot(storageRoot).length === 1, '校验失败后磁盘仍仅保留成功文件，无 .part 与半截文件');
  const [finalRows] = await connection.execute(
    `SELECT COUNT(*) AS total FROM resources WHERE uploader_id = ?`,
    [username],
  );
  assert(finalRows[0].total === 1, '校验失败未写入 resources 脏记录');

  if (failures.length) {
    console.error(`T-4.9 直传失败清理探针未通过：${failures.length} 项`);
    process.exitCode = 1;
  } else {
    console.log('T-4.9 直传失败清理探针全部通过（FR-56 / §6.4 / §5.3）');
  }
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (child && !child.killed) child.kill('SIGTERM');
  if (connection) {
    if (tableRenamed) {
      try {
        await connection.query(`RENAME TABLE \`${backupTable}\` TO resources`);
      } catch (err) {
        console.error(`恢复 resources 表失败：${err.message}`);
      }
    }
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
  try {
    rmSync(storageRoot, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // 忽略临时目录清理失败
  }
}
