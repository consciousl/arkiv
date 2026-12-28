import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

/** 仓库根目录（从 apps/server/test/helpers 向上四级） */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

// 测试进程与后端子进程共用根 .env（真实凭据只存本地、不入库）
if (existsSync(join(ROOT, '.env'))) {
  loadDotenv({ path: join(ROOT, '.env'), quiet: true });
}

export interface TestDbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/**
 * 测试数据库配置：默认复用根 .env 中配置的本地 MySQL 库（应用账号仅授权 arkiv.*，无法自行建库），
 * 通过唯一用户名前缀 + 事务回滚保证互不污染；如果外部提供了有权限的独立测试库，可用 TEST_DB_NAME 指定。
 */
export function getTestDbConfig(): TestDbConfig {
  return {
    host: process.env.DB_HOST?.trim() || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    database: process.env.TEST_DB_NAME?.trim() || process.env.DB_NAME?.trim() || 'arkiv',
    user: process.env.DB_USER?.trim() || 'arkiv',
    password: process.env.DB_PASSWORD ?? '',
  };
}
