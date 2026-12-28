#!/usr/bin/env node
/**
 * T-11.2 事务与文件一致性清理探针（FR-56 / §6.1 事务 / §6.4）
 *
 * 启动真实后端（3165），验证：
 * 1. 故障注入 StorageAdapter.delete 抛 EACCES：事务提交后 DB 记录已删、物理文件残留，记 upload.cleanup_failed
 * 2. 启动巡检 sweep 回收孤儿 UUID 最终文件，保留共享引用文件、在途 direct/*.part 与非 UUID 文件
 * 3. 后端进程重启自动触发启动巡检，回收新产生的孤儿文件
 * 4. 最终 DB 与磁盘引用完全一致（check-consistency 异常数 0）
 * 探针数据自动清理，不触碰业务数据。
 *
 * 用法：`node scripts/probe-delete-consistency.mjs`
 */
import { spawn, execFileSync } from 'node:child_process';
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
const port = 3165;
const base = `http://127.0.0.1:${port}`;
const suffix = `${Date.now()}_${process.pid}`;
const userA = `__probe_delcons_a_${suffix}`;
const userB = `__probe_delcons_b_${suffix}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-delete-consistency-${suffix}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempDir = join(isolatedRoot, 'temp');

const ORPHAN_NAME = '11111111-1111-4111-8111-111111111111.txt';
const SHARED_NAME = '22222222-2222-4222-8222-222222222222.txt';
const KEEP_NAME = '33333333-3333-4333-8333-333333333333.txt';
const RESTART_ORPHAN_NAME = '44444444-4444-4444-8444-444444444444.txt';
const PART_NAME = 'direct/55555555-5555-4555-8555-555555555555.part';
const MANUAL_NAME = 'manual-note.txt';
const content = Buffer.from(`ARKIV_DELETE_CONSISTENCY_${suffix}`);
const resourceRows = [
  { id: `${userA}_orphan`, name: '孤儿目标.txt', storedName: ORPHAN_NAME, uploaderId: userA },
  { id: `${userA}_shared`, name: '共享A.txt', storedName: SHARED_NAME, uploaderId: userA },
  { id: `${userB}_shared`, name: '共享B.txt', storedName: SHARED_NAME, uploaderId: userB },
  { id: `${userA}_keep`, name: '保留.txt', storedName: KEEP_NAME, uploaderId: userA },
];

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const require = createRequire(import.meta.url);

mkdirSync(storageRoot, { recursive: true });
mkdirSync(join(storageRoot, 'direct'), { recursive: true });
mkdirSync(tempDir, { recursive: true });
for (const name of [ORPHAN_NAME, SHARED_NAME, KEEP_NAME, MANUAL_NAME, PART_NAME]) {
  writeFileSync(join(storageRoot, name), content);
}

function startServer() {
  const proc = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVER_PORT: String(port),
      STORAGE_ROOT: storageRoot,
      STORAGE_TEMP_DIR: tempDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${port}] ${text}`);
  });
  return proc;
}
let child = startServer();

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
  const passwordHash = await bcrypt.hash(password, 8);
  for (const username of [userA, userB]) {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
       VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
      [username, username, passwordHash],
    );
  }
  for (const item of resourceRows) {
    await connection.execute(
      `INSERT INTO resources
       (id, original_name, stored_name, relative_path, size, mime, extension, file_key,
        content_hash, remark, uploader_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
      [
        item.id,
        item.name,
        item.storedName,
        item.storedName,
        content.length,
        'text/plain',
        '.txt',
        createHash('sha256').update(item.id).digest('hex'),
        createHash('sha256').update(content).digest('hex'),
        '',
        item.uploaderId,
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
    await tick(100);
  }

  // 加载同套服务端模块以做故障注入与巡检服务级验证
  process.env.STORAGE_ROOT = storageRoot;
  process.env.STORAGE_TEMP_DIR = tempDir;
  const { loadAppConfig } = require(join(ROOT, 'apps/server/dist/config/config-loader.js'));
  const { AppConfigService } = require(join(ROOT, 'apps/server/dist/config/config.service.js'));
  const { DatabaseService } = require(join(ROOT, 'apps/server/dist/database/database.service.js'));
  const { TransactionRunner } = require(
    join(ROOT, 'apps/server/dist/database/transaction.util.js'),
  );
  const { LocalStorageAdapter } = require(
    join(ROOT, 'apps/server/dist/storage/local-storage.adapter.js'),
  );
  const { FileIdentityService } = require(
    join(ROOT, 'apps/server/dist/modules/uploads/file-identity.service.js'),
  );
  const { ResourcesService } = require(
    join(ROOT, 'apps/server/dist/modules/uploads/resources.service.js'),
  );
  const { OrphanFileSweepService } = require(
    join(ROOT, 'apps/server/dist/modules/resources/orphan-file-sweep.service.js'),
  );

  const configService = AppConfigService.fromConfig(loadAppConfig());
  const logs = [];
  const fakeLogger = {
    info: (entry) => logs.push(entry),
    warn: (entry) => logs.push(entry),
    error: (entry) => logs.push(entry),
  };
  const databaseService = new DatabaseService(configService, fakeLogger);
  const transactions = new TransactionRunner(databaseService, configService);
  const normalStorage = new LocalStorageAdapter(storageRoot);
  const faultyStorage = new Proxy(normalStorage, {
    get(target, prop) {
      if (prop === 'delete') {
        return async () => {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const makeResources = (storage) =>
    new ResourcesService(
      databaseService,
      new FileIdentityService(),
      configService,
      storage,
      fakeLogger,
      transactions,
    );

  // 1. 模拟磁盘删除失败：DB 事务已提交，孤儿文件残留且记日志
  const failedOutcome = await makeResources(faultyStorage).removeResourceById(`${userA}_orphan`);
  const orphanPath = join(storageRoot, ORPHAN_NAME);
  assert(
    failedOutcome.deleted === true &&
      failedOutcome.fileDeleted === false &&
      existsSync(orphanPath) &&
      logs.some((entry) => entry.event === 'upload.cleanup_failed'),
    '文件删除失败时 DB 记录已删、孤儿文件残留并记 upload.cleanup_failed',
  );
  const [orphanDb] = await connection.execute('SELECT id FROM resources WHERE id = ?', [
    `${userA}_orphan`,
  ]);
  assert(orphanDb.length === 0, '故障场景不出现「有记录无文件」：DB 记录已清理');

  // 2. 秒传共享引用：删除第一条不删物理文件
  const sharedOutcome = await makeResources(normalStorage).removeResourceById(`${userA}_shared`);
  assert(
    sharedOutcome.deleted === true &&
      sharedOutcome.fileDeleted === false &&
      existsSync(join(storageRoot, SHARED_NAME)),
    '共享物理文件仍被引用时不删磁盘文件',
  );

  // 3. 启动巡检回收孤儿 UUID 最终文件，保护在途 .part 与非 UUID 文件
  logs.length = 0;
  const sweep = new OrphanFileSweepService(databaseService, normalStorage, fakeLogger);
  const result = await sweep.sweep();
  assert(
    result.removed === 1 &&
      !existsSync(orphanPath) &&
      logs.some((entry) => entry.event === 'resource.orphan_file_swept'),
    '巡检回收 1 个孤儿 UUID 最终文件并记结构化日志',
  );
  assert(
    existsSync(join(storageRoot, SHARED_NAME)) &&
      existsSync(join(storageRoot, KEEP_NAME)) &&
      existsSync(join(storageRoot, MANUAL_NAME)) &&
      existsSync(join(storageRoot, PART_NAME)),
    '巡检保留共享引用、保留资源、非 UUID 文件与在途 .part 文件',
  );

  // 4. 重启后端自动触发启动巡检
  writeFileSync(join(storageRoot, RESTART_ORPHAN_NAME), content);
  child.kill('SIGTERM');
  await new Promise((r) => child.once('exit', r));
  child = startServer();
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const health = await realFetch(`${base}/health`);
      if (health.ok) break;
    } catch {
      // 启动中
    }
    await tick(100);
  }
  assert(
    !existsSync(join(storageRoot, RESTART_ORPHAN_NAME)),
    '后端重启自动触发启动巡检并回收新孤儿文件',
  );
  assert(
    existsSync(join(storageRoot, SHARED_NAME)) &&
      existsSync(join(storageRoot, KEEP_NAME)) &&
      existsSync(join(storageRoot, PART_NAME)),
    '重启巡检后共享引用/保留资源/在途文件仍完好',
  );

  // 5. 只读一致性巡检（移除人工非 UUID 文件后，隔离目录应无孤儿）
  rmSync(join(storageRoot, MANUAL_NAME), { force: true });
  const consistency = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts/check-consistency.mjs')],
    {
      cwd: ROOT,
      env: { ...process.env, STORAGE_ROOT: storageRoot, STORAGE_TEMP_DIR: tempDir },
      encoding: 'utf8',
    },
  );
  assert(consistency.includes('异常数：0'), 'check-consistency 只读巡检异常数 0');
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

if (failures.length || process.exitCode) {
  console.error(`T-11.2 探针未通过：${failures.length} 项`);
  process.exitCode = 1;
} else {
  console.log('T-11.2 探针全部通过（FR-56 / §6.1 / §6.4）');
}
