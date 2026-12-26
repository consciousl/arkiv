#!/usr/bin/env node
/**
 * 本地重建库一键流程（T-1.6 / §6.1 迁移）
 *
 * 回滚全部已应用迁移 → prisma migrate deploy → npm run check:indexes。
 * 默认 dry-run；需显式 --confirm（会清空 arkiv 库内全部业务数据）。
 *
 * 用法：npm run migrate:reset -- --confirm
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';
import { ROOT, getConnectionOptions, getDbConfig } from './db-config.mjs';
import { rollbackMigrations } from './migrate-rollback.mjs';

const KNOWN_TABLES = ['upload_chunks', 'upload_tasks', 'audit_logs', 'resources', 'users'];

/** 兜底清理：即使 _prisma_migrations 缺失（如手工建表），也能重建空库 */
async function dropKnownTables() {
  const connection = await mysql.createConnection(getConnectionOptions());
  try {
    for (const table of KNOWN_TABLES) {
      await connection.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
  } finally {
    await connection.end().catch(() => {});
  }
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0)
    throw new Error(`${cmd} ${args.join(' ')} 失败（exit ${result.status}）`);
}

async function main() {
  const confirm = process.argv.includes('--confirm');
  const db = getDbConfig();
  console.log(`本地重建库目标：${db.host}:${db.port}/${db.name}（用户 ${db.user}）`);
  if (!confirm) {
    console.log('dry-run：未改动数据库。加 --confirm 执行（会清空该库全部业务数据）。');
    await rollbackMigrations({ all: true, confirm: false });
    return;
  }
  await rollbackMigrations({ all: true, confirm: true });
  await dropKnownTables();
  const envPath = join(ROOT, '.env');
  if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });
  if (!process.env.DATABASE_URL) {
    process.env.DATABASE_URL = `mysql://${db.user}:${db.password}@${db.host}:${db.port}/${db.name}`;
  }
  const bin = process.platform === 'win32' ? 'prisma.cmd' : 'prisma';
  run(bin, ['migrate', 'deploy', '--schema=prisma/schema.prisma']);
  run('npm', ['run', 'check:indexes']);
  console.log('本地重建库完成：迁移已全部应用，索引与唯一约束校验通过。');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`重建失败：${err.message}`);
    process.exitCode = 1;
  });
}
