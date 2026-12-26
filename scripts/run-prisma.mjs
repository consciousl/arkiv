#!/usr/bin/env node
/**
 * Prisma CLI 包装（T-1.6）：加载根 .env，按 DB_* 组装 DATABASE_URL，再执行 prisma 子命令。
 * 保证 `npm run migrate` 在任何工作目录下都读取同一份配置。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

const host = process.env.DB_HOST || '127.0.0.1';
const port = process.env.DB_PORT || '3306';
const name = process.env.DB_NAME || 'arkiv';
const user = process.env.DB_USER || 'arkiv';
const password = process.env.DB_PASSWORD;
if (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('CHANGE_ME')) {
  if (password) {
    process.env.DATABASE_URL = `mysql://${user}:${password}@${host}:${port}/${name}`;
  }
}

const bin = process.platform === 'win32' ? 'prisma.cmd' : 'prisma';
const args = [...process.argv.slice(2), '--schema=prisma/schema.prisma'];
const result = spawnSync(bin, args, {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
