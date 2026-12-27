#!/usr/bin/env node
/**
 * T-5.1 上传任务状态机与数据约定探针（§5.4 / §2 上传任务）
 *
 * 验证：
 * - 状态常量与 Prisma 枚举、MySQL 实际 ENUM 三者逐项一致
 * - 状态图全 6x6 组合：允许边通过，其余非法流转一律拒绝并返回 TASK_CONFLICT
 * - expires_at 计算、lock_at 锁约定、各阶段准入判定
 * - 临时分片路径固定为 `<upload_id>/<index>`，任意客户端路径参数均被拒绝
 * - 枚举迁移可回滚并重新应用
 *
 * 用法：`node scripts/probe-upload-task-state.mjs`
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const rawConfig = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const dbDefaults = rawConfig.database;
const db = {
  host: process.env.DB_HOST || dbDefaults.host,
  port: Number(process.env.DB_PORT || dbDefaults.port),
  database: process.env.DB_NAME || dbDefaults.name,
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
};

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
function expectAppError(fn, expectedCode, label) {
  try {
    fn();
    assert(false, `${label}（未抛错）`);
  } catch (err) {
    assert(err?.code === expectedCode, `${label}（code=${err?.code ?? 'none'}）`);
  }
}

const vite = await (
  await import('vite')
).createServer({
  root: ROOT,
  configFile: false,
  resolve: { alias: { '@arkiv/shared': join(ROOT, 'packages/shared/src/index.ts') } },
  server: { middlewareMode: true, fs: { allow: [ROOT] } },
  appType: 'custom',
});

const conn = await mysql.createConnection(db);
try {
  const state = await vite.ssrLoadModule('/apps/server/src/modules/uploads/upload-task-state.ts');
  const { ErrorCode } = await vite.ssrLoadModule('/packages/shared/src/errors.ts');
  const { UploadTaskStatus: PrismaStatus } = await import('@prisma/client');

  const expectedStatuses = ['INIT', 'UPLOADING', 'MERGING', 'COMPLETED', 'CANCELLED', 'EXPIRED'];
  const actualStatuses = Object.values(state.UPLOAD_TASK_STATUS);

  assert(
    JSON.stringify(actualStatuses) === JSON.stringify(expectedStatuses),
    '状态常量与 T-5.1 定义一致',
  );
  assert(
    JSON.stringify(Object.values(PrismaStatus)) === JSON.stringify(expectedStatuses),
    'Prisma 枚举与状态常量一致',
  );

  const [[statusColumn]] = await conn.query("SHOW COLUMNS FROM `upload_tasks` LIKE 'status'");
  const dbEnumValues = [...statusColumn.Type.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert(
    JSON.stringify(dbEnumValues) === JSON.stringify(expectedStatuses),
    `MySQL ENUM 与状态常量一致（${dbEnumValues.join(',')}）`,
  );
  assert(statusColumn.Default === 'INIT', 'MySQL 默认状态为 INIT');
  const [[lockColumn]] = await conn.query("SHOW COLUMNS FROM `upload_tasks` LIKE 'lock_at'");
  assert(lockColumn?.Type === 'datetime(3)' && lockColumn.Null === 'YES', 'lock_at 锁字段可空');
  const [[expiresColumn]] = await conn.query("SHOW COLUMNS FROM `upload_tasks` LIKE 'expires_at'");
  assert(expiresColumn?.Type === 'datetime(3)' && expiresColumn.Null === 'NO', 'expires_at 非空');

  // 状态图全量校验：允许边 10 条，非法流转 26 条全部拒绝
  const allowedEdges = {
    INIT: ['UPLOADING', 'CANCELLED', 'EXPIRED'],
    UPLOADING: ['MERGING', 'CANCELLED', 'EXPIRED'],
    MERGING: ['COMPLETED', 'UPLOADING', 'CANCELLED', 'EXPIRED'],
    COMPLETED: [],
    CANCELLED: [],
    EXPIRED: [],
  };
  let allowedCount = 0;
  let rejectedCount = 0;
  for (const from of expectedStatuses) {
    for (const to of expectedStatuses) {
      const allowed = allowedEdges[from].includes(to);
      const can = state.canTransitionUploadTask(from, to);
      assert(can === allowed, `状态图 ${from} -> ${to} 判定为 ${allowed ? '允许' : '拒绝'}`);
      if (allowed) {
        allowedCount += 1;
        state.assertTransitionUploadTask(from, to);
      } else {
        rejectedCount += 1;
        expectAppError(
          () => state.assertTransitionUploadTask(from, to),
          ErrorCode.TASK_CONFLICT,
          `非法流转 ${from} -> ${to} 被拒绝`,
        );
      }
    }
  }
  assert(allowedCount === 10 && rejectedCount === 26, '状态图边数 10 允许 / 26 拒绝');
  assert(
    expectedStatuses.filter((s) => state.isTerminalUploadTaskStatus(s)).join(',') ===
      'COMPLETED,CANCELLED,EXPIRED',
    '终态集合正确',
  );

  // expires_at 计算与逻辑过期判定
  const startedAt = new Date('2026-12-27T10:00:00.000Z');
  const expiresAt = state.computeTaskExpiresAt(startedAt, 24);
  assert(expiresAt.toISOString() === '2026-12-28T10:00:00.000Z', '默认 24h 过期时刻计算正确');
  assert(
    state.computeTaskExpiresAt(startedAt, 2).toISOString() === '2026-12-27T12:00:00.000Z',
    '自定义 ttlHours 生效',
  );
  for (const badTtl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expectAppError(
      () => state.computeTaskExpiresAt(startedAt, badTtl),
      ErrorCode.BAD_REQUEST,
      `非法 ttlHours=${badTtl} 被拒绝`,
    );
  }
  assert(!state.isTaskExpired(expiresAt, new Date(expiresAt.getTime() - 1)), '到期前 1ms 未过期');
  assert(state.isTaskExpired(expiresAt, expiresAt), '到期时刻即视为过期');
  expectAppError(
    () => state.assertTaskNotExpired(expiresAt, expiresAt),
    ErrorCode.TASK_EXPIRED,
    '过期任务断言抛 TASK_EXPIRED',
  );

  // 锁字段约定
  assert(state.isMergeLockHeld('MERGING', new Date()), 'MERGING + lock_at 视为持有合并锁');
  assert(!state.isMergeLockHeld('MERGING', null), 'MERGING + lock_at 为空不视为持锁');
  assert(!state.isMergeLockHeld('UPLOADING', new Date()), 'UPLOADING 不视为持锁');
  assert(!state.isMergeLockHeld('MERGING', new Date('invalid')), '无效 lock_at 不视为持锁');

  // 准入判定
  const now = new Date('2026-12-27T11:00:00.000Z');
  state.assertChunkUploadAllowed('INIT', expiresAt, now);
  state.assertChunkUploadAllowed('UPLOADING', expiresAt, now);
  state.assertMergeAllowed('UPLOADING', expiresAt, now);
  state.assertCancelAllowed('INIT', expiresAt, now);
  state.assertCancelAllowed('MERGING', expiresAt, now);
  assert(true, 'INIT/UPLOADING 可收片、UPLOADING 可合并、INIT/MERGING 可取消');
  expectAppError(
    () => state.assertChunkUploadAllowed('MERGING', expiresAt, now),
    ErrorCode.TASK_CONFLICT,
    'MERGING 期间拒绝继续写分片',
  );
  expectAppError(
    () => state.assertMergeAllowed('INIT', expiresAt, now),
    ErrorCode.TASK_CONFLICT,
    'INIT 不能直接合并',
  );
  expectAppError(
    () => state.assertCancelAllowed('COMPLETED', expiresAt, now),
    ErrorCode.TASK_CONFLICT,
    '终态任务不可取消',
  );
  expectAppError(
    () => state.assertChunkUploadAllowed('UPLOADING', expiresAt, expiresAt),
    ErrorCode.TASK_EXPIRED,
    '过期任务拒绝写分片',
  );

  // 临时分片命名与路径参数防护
  const uploadId = 'cmk8x2q9r0000abcd1234efgh';
  assert(state.buildTaskTempDir(uploadId) === uploadId, '任务临时目录名由 upload_id 决定');
  assert(
    state.buildChunkRelativePath(uploadId, 0, 3) === `${uploadId}/0`,
    '首片路径为 <upload_id>/0',
  );
  assert(
    state.buildChunkRelativePath(uploadId, 2, 3) === `${uploadId}/2`,
    '末片路径为 <upload_id>/2',
  );
  for (const badId of [
    '../etc',
    'a/b',
    'a\\b',
    '..',
    '',
    'short',
    'x'.repeat(65),
    null,
    123,
    `${uploadId}/../x`,
  ]) {
    expectAppError(
      () => state.buildTaskTempDir(badId),
      ErrorCode.INVALID_CHUNK,
      `非法 upload_id=${JSON.stringify(badId)} 被拒绝`,
    );
  }
  for (const badIndex of [-1, 1.5, 3, 99, '0', null, Number.NaN]) {
    expectAppError(
      () => state.buildChunkRelativePath(uploadId, badIndex, 3),
      ErrorCode.INVALID_CHUNK,
      `非法分片索引=${String(badIndex)} 被拒绝`,
    );
  }
  for (const badTotal of [0, -1, 1.2, Number.NaN]) {
    expectAppError(
      () => state.buildChunkRelativePath(uploadId, 0, badTotal),
      ErrorCode.INVALID_CHUNK,
      `非法总分片数=${String(badTotal)} 被拒绝`,
    );
  }

  // 迁移回滚与重放（本地 arkiv 库 upload_tasks 当前无业务数据）
  const [[rowCount]] = await conn.query('SELECT COUNT(*) AS n FROM `upload_tasks`');
  assert(rowCount.n === 0, '迁移回滚验证前 upload_tasks 表为空');
  execFileSync(
    'npm',
    [
      'run',
      'migrate:rollback',
      '--',
      '--confirm',
      '--to',
      '20261227000000_upload_task_status_enum',
    ],
    { cwd: ROOT, stdio: 'pipe' },
  );
  const [[rolledBack]] = await conn.query("SHOW COLUMNS FROM `upload_tasks` LIKE 'status'");
  assert(
    rolledBack.Default === 'PENDING' &&
      rolledBack.Type.includes("'PENDING'") &&
      rolledBack.Type.includes("'DONE'"),
    '迁移回滚恢复旧枚举',
  );
  execFileSync('npm', ['run', 'migrate'], { cwd: ROOT, stdio: 'pipe' });
  const [[reapplied]] = await conn.query("SHOW COLUMNS FROM `upload_tasks` LIKE 'status'");
  assert(
    reapplied.Default === 'INIT' &&
      JSON.stringify([...reapplied.Type.matchAll(/'([^']+)'/g)].map((m) => m[1])) ===
        JSON.stringify(expectedStatuses),
    '迁移重新应用恢复目标枚举',
  );
} finally {
  await conn.end().catch(() => {});
  await vite.close().catch(() => {});
}

if (failures.length) {
  console.error(
    `\nT-5.1 探针失败 ${failures.length} 项：\n${failures.map((f) => ` - ${f}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('\nT-5.1 上传任务状态机与数据约定探针全部通过。');
