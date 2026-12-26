#!/usr/bin/env node
/**
 * 本机 MySQL 连通性检查（T-0.4 / §6.1 / R6）
 *
 * 读取仓库根 .env（dotenv），用 mysql2 连接本机 MySQL 8.x，打印版本、字符集、默认引擎与当前库。
 * 连接信息只从配置读取；失败信息不回显密码或连接串。
 * 用法：npm run check:db（失败退出码 1）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const keys = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
const missing = keys.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(
    `MySQL 连通检查未执行：缺少配置 ${missing.join(', ')}；请先复制 .env.example 为 .env 并填写。`,
  );
  process.exit(1);
}

const port = Number(process.env.DB_PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`MySQL 连通检查未执行：DB_PORT 非法（${process.env.DB_PORT}）。`);
  process.exit(1);
}

let connection;
try {
  connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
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
      `（${process.env.DB_HOST}:${port}）`,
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
