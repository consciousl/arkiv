/** 数据库配置加载（T-1.6）：config/default.yaml + 根 .env / 进程环境变量覆盖 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { parse as parseYaml } from 'yaml';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8')).database;

export function getDbConfig() {
  const db = {
    host: process.env.DB_HOST || defaults.host,
    port: Number(process.env.DB_PORT || defaults.port),
    name: process.env.DB_NAME || defaults.name,
    user: process.env.DB_USER || defaults.user,
    password: process.env.DB_PASSWORD || defaults.password,
  };
  if (!Number.isInteger(db.port) || db.port <= 0 || db.port > 65535) {
    throw new Error(`DB_PORT 非法（${process.env.DB_PORT}）`);
  }
  if (!db.host || !db.name || !db.user) {
    throw new Error('数据库配置不完整；请检查 .env 与 config/default.yaml');
  }
  return db;
}

export function getConnectionOptions() {
  const db = getDbConfig();
  return {
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    allowPublicKeyRetrieval: true,
    multipleStatements: false,
  };
}
