#!/usr/bin/env node
/**
 * Prisma schema 校验/客户端生成（T-1.4）。
 * 在仓库根加载 .env（若有）并调用 prisma CLI；纯 schema 校验不需要真实数据库，
 * 未提供 DATABASE_URL 时使用仅用于校验的占位连接串，保证全新克隆也能跑 npm run verify。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const command = process.argv[2] === 'generate' ? 'generate' : 'validate';
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'mysql://arkiv:validate-only@127.0.0.1:3306/arkiv';
}

const bin = process.platform === 'win32' ? 'prisma.cmd' : 'prisma';
const result = spawnSync(bin, [command, '--schema=prisma/schema.prisma'], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
