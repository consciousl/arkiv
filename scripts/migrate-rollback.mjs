#!/usr/bin/env node
/**
 * 迁移回滚（T-1.6 / §6.1 迁移）
 *
 * 从 `prisma/migrations` 读取已应用迁移同名的 `rollback.sql`，按外键逆序执行并删除
 * `_prisma_migrations` 中对应版本记录。默认只打印计划（dry-run），需显式 `--confirm` 才执行。
 *
 * 用法：npm run migrate:rollback -- [--confirm] [--all]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { ROOT, getConnectionOptions } from './db-config.mjs';

const MIGRATIONS_DIR = join(ROOT, 'prisma', 'migrations');

function parseSqlStatements(sql) {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function rollbackMigrations({ all = false, confirm = false } = {}) {
  const connection = await mysql.createConnection(getConnectionOptions());
  try {
    const [tables] = await connection.query(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = '_prisma_migrations'`,
      [connection.config.database],
    );
    if (tables[0].n === 0) {
      console.log('没有 _prisma_migrations 表，无需回滚。');
      return;
    }
    const [applied] = await connection.query(
      'SELECT migration_name, finished_at FROM `_prisma_migrations` ORDER BY finished_at DESC, id DESC',
    );
    if (applied.length === 0) {
      console.log('没有已应用的迁移，无需回滚。');
      return;
    }
    const targets = all ? applied : [applied[0]];
    console.log(
      `待回滚迁移（${targets.length}）：${targets.map((t) => t.migration_name).join(', ')}`,
    );
    for (const t of targets) {
      const rollbackPath = join(MIGRATIONS_DIR, t.migration_name, 'rollback.sql');
      if (!existsSync(rollbackPath)) {
        throw new Error(`迁移 ${t.migration_name} 缺少 rollback.sql，已中止回滚`);
      }
      console.log(`--- ${t.migration_name}/rollback.sql ---`);
      console.log(readFileSync(rollbackPath, 'utf8').trim());
    }
    if (!confirm) {
      console.log('dry-run：未改动数据库。加 --confirm 执行回滚（会删除表内数据）。');
      return;
    }

    for (const t of targets) {
      const rollbackPath = join(MIGRATIONS_DIR, t.migration_name, 'rollback.sql');
      const statements = parseSqlStatements(readFileSync(rollbackPath, 'utf8'));
      for (const stmt of statements) {
        await connection.query(stmt);
      }
      await connection.execute('DELETE FROM `_prisma_migrations` WHERE migration_name = ?', [
        t.migration_name,
      ]);
      console.log(`已回滚 ${t.migration_name}`);
    }
  } finally {
    await connection.end().catch(() => {});
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const confirm = process.argv.includes('--confirm');
  const all = process.argv.includes('--all');
  rollbackMigrations({ all, confirm }).catch((err) => {
    console.error(`回滚失败：${err.message}`);
    process.exitCode = 1;
  });
}
