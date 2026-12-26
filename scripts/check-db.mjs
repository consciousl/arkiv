#!/usr/bin/env node
/**
 * 本机 MySQL 连通性检查（T-0.4 / T-1.1 / §6.1 / R6）
 *
 * 读取 `config/default.yaml` 默认值与仓库根 `.env` 覆盖，用 mysql2 连接本机 MySQL 8.x，
 * 打印版本、字符集、默认引擎与当前库。失败信息不回显密码或连接串。
 * 用法：npm run check:db（失败退出码 1）
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8')).database;
const db = {
  host: process.env.DB_HOST || defaults.host,
  port: process.env.DB_PORT || defaults.port,
  name: process.env.DB_NAME || defaults.name,
  user: process.env.DB_USER || defaults.user,
  password: process.env.DB_PASSWORD || defaults.password,
};

const port = Number(db.port);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`MySQL 连通检查未执行：DB_PORT 非法（${db.port}）。`);
  process.exit(1);
}
if (!db.host || !db.name || !db.user) {
  console.error('MySQL 连通检查未执行：数据库配置不完整；请检查 .env 与 config/default.yaml。');
  process.exit(1);
}

let connection;
try {
  connection = await mysql.createConnection({
    host: db.host,
    port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    // 本机 127.0.0.1 无 TLS 时，MySQL 8 的 caching_sha2_password 需要允许取服务端公钥
    allowPublicKeyRetrieval: true,
  });
  const [rows] = await connection.query(
    'SELECT VERSION() AS version, @@character_set_server AS charset, @@default_storage_engine AS engine, DATABASE() AS db',
  );
  const info = rows[0];
  console.log(
    `MySQL 连接成功：${info.version} / ${info.db} / ${info.charset} / ${info.engine} ` +
      `（${db.host}:${port}）`,
  );
  if (info.charset !== 'utf8mb4' || info.engine !== 'InnoDB') {
    console.error('警告：字符集或存储引擎不符合 §6.1 要求（utf8mb4 / InnoDB）。');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`MySQL 连接失败：${err.code ?? ''} ${err.message}`.trim());
  process.exitCode = 1;
} finally {
  await connection?.end().catch(() => {});
}
