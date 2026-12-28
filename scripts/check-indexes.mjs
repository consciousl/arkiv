#!/usr/bin/env node
/**
 * 索引与唯一约束实库校验（T-1.5 / §6.1 / §5.3）
 *
 * 1. SHOW INDEX 逐条核对 §6.1 索引清单（含前缀长度、唯一性、复合列顺序）；
 * 2. 核对 InnoDB / utf8mb4；
 * 3. 并发插入重复分片与重复上传任务，验证命中唯一约束（ER_DUP_ENTRY）而非产生两条记录；
 * 4. 探针数据在同一连接的 finally 中清理，不在库中留痕。
 *
 * 用法：npm run check:indexes（失败退出码 1）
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
  port: Number(process.env.DB_PORT || defaults.port),
  name: process.env.DB_NAME || defaults.name,
  user: process.env.DB_USER || defaults.user,
  password: process.env.DB_PASSWORD || defaults.password,
};

/** §6.1 索引清单：每个条目按 SHOW INDEX 的 Seq_in_index 顺序描述一列 */
const EXPECTED_INDEXES = {
  resources: [
    { name: 'resources_uploader_id_idx', unique: false, columns: [['uploader_id', null]] },
    { name: 'resources_created_at_idx', unique: false, columns: [['created_at', null]] },
    {
      name: 'resources_created_at_id_idx',
      unique: false,
      columns: [
        ['created_at', null],
        ['id', null],
      ],
    },
    { name: 'resources_original_name_idx', unique: false, columns: [['original_name', 64]] },
    {
      name: 'resources_original_name_id_idx',
      unique: false,
      columns: [
        ['original_name', null],
        ['id', null],
      ],
    },
    {
      name: 'resources_size_id_idx',
      unique: false,
      columns: [
        ['size', null],
        ['id', null],
      ],
    },
    { name: 'resources_file_key_idx', unique: false, columns: [['file_key', null]] },
    {
      name: 'resources_uploader_id_file_key_key',
      unique: true,
      columns: [
        ['uploader_id', null],
        ['file_key', null],
      ],
    },
  ],
  audit_logs: [
    { name: 'audit_logs_created_at_idx', unique: false, columns: [['created_at', null]] },
    { name: 'audit_logs_user_id_idx', unique: false, columns: [['user_id', null]] },
    { name: 'audit_logs_action_idx', unique: false, columns: [['action', null]] },
  ],
  upload_tasks: [
    { name: 'upload_tasks_expires_at_idx', unique: false, columns: [['expires_at', null]] },
    {
      name: 'upload_tasks_uploader_id_file_key_key',
      unique: true,
      columns: [
        ['uploader_id', null],
        ['file_key', null],
      ],
    },
  ],
  upload_chunks: [
    {
      name: 'upload_chunks_upload_id_chunk_index_key',
      unique: true,
      columns: [
        ['upload_id', null],
        ['chunk_index', null],
      ],
    },
  ],
  sessions: [
    { name: 'sessions_user_id_idx', unique: false, columns: [['user_id', null]] },
    { name: 'sessions_expires_at_idx', unique: false, columns: [['expires_at', null]] },
    { name: 'sessions_token_hash_key', unique: true, columns: [['token_hash', null]] },
  ],
};

let connection;
const failures = [];
try {
  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.name,
    connectTimeout: 5000,
    allowPublicKeyRetrieval: true,
    multipleStatements: false,
  });

  const [tables] = await connection.query(
    `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'`,
    [db.name],
  );
  const tableMap = new Map(tables.map((t) => [t.TABLE_NAME, t]));
  for (const name of Object.keys(EXPECTED_INDEXES)) {
    const t = tableMap.get(name);
    if (!t) {
      failures.push(`缺少表 ${name}`);
      continue;
    }
    if (t.ENGINE !== 'InnoDB' || !t.TABLE_COLLATION.startsWith('utf8mb4')) {
      failures.push(`${name} 引擎/字符集不符：${t.ENGINE} / ${t.TABLE_COLLATION}`);
    }
  }

  for (const [table, expected] of Object.entries(EXPECTED_INDEXES)) {
    if (!tableMap.has(table)) continue;
    const [rows] = await connection.query(`SHOW INDEX FROM \`${table}\``);
    const byName = new Map();
    for (const r of rows) {
      if (!byName.has(r.Key_name)) {
        byName.set(r.Key_name, {
          unique: r.Non_unique === 0,
          cols: [],
        });
      }
      byName.get(r.Key_name).cols[r.Seq_in_index - 1] = [r.Column_name, r.Sub_part ?? null];
    }
    for (const spec of expected) {
      const actual = byName.get(spec.name);
      if (!actual) {
        failures.push(`${table} 缺少索引 ${spec.name}`);
        continue;
      }
      if (actual.unique !== spec.unique) {
        failures.push(
          `${table}.${spec.name} 唯一性不符：期望 ${spec.unique}，实际 ${actual.unique}`,
        );
      }
      if (JSON.stringify(actual.cols) !== JSON.stringify(spec.columns)) {
        failures.push(
          `${table}.${spec.name} 列/前缀不符：期望 ${JSON.stringify(spec.columns)}，实际 ${JSON.stringify(actual.cols)}`,
        );
      }
      console.log(
        `OK  SHOW INDEX ${table}.${spec.name} (${spec.unique ? 'UNIQUE' : 'INDEX'}) ` +
          spec.columns.map(([c, sub]) => (sub ? `${c}(${sub})` : c)).join(', '),
      );
    }
  }

  // 唯一约束并发探针：使用隔离的探针 ID，finally 中清理，绝不触碰业务数据
  const suffix = `${Date.now()}_${process.pid}`;
  const probeUser = `__idx_probe_user_${suffix}`;
  const probeTask = `__idx_probe_task_${suffix}`;
  const probeKey = `__idx_probe_key_${suffix}`;
  const now = new Date();

  try {
    await connection.execute(
      `INSERT INTO users (id, username, password_hash, updated_at) VALUES (?, ?, ?, ?)`,
      [probeUser, probeUser, 'probe', now],
    );
    await connection.execute(
      `INSERT INTO upload_tasks
        (id, uploader_id, file_key, original_name, size, mime, chunk_size, total_chunks,
         relative_target_path, temp_dir, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        probeTask,
        probeUser,
        probeKey,
        'probe.bin',
        1024,
        'application/octet-stream',
        1024,
        1,
        '__idx_probe_target',
        '__idx_probe_temp',
        new Date(Date.now() + 3600_000),
        now,
      ],
    );

    const chunkSql =
      `INSERT INTO upload_chunks (id, upload_id, chunk_index, size, hash, relative_path) ` +
      `VALUES (?, ?, ?, ?, ?, ?)`;
    const chunkResults = await Promise.allSettled([
      connection.execute(chunkSql, [`${probeTask}_c1`, probeTask, 0, 1024, 'h1', '0.part']),
      connection.execute(chunkSql, [`${probeTask}_c2`, probeTask, 0, 1024, 'h2', '0.part']),
    ]);
    const chunkSuccess = chunkResults.filter((r) => r.status === 'fulfilled').length;
    const chunkDup = chunkResults.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'ER_DUP_ENTRY',
    ).length;
    if (chunkSuccess !== 1 || chunkDup !== 1) {
      failures.push(
        `upload_chunks 并发重复分片未命中唯一约束：成功 ${chunkSuccess}，ER_DUP_ENTRY ${chunkDup}`,
      );
    } else {
      const [count] = await connection.query(
        'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id = ? AND chunk_index = 0',
        [probeTask],
      );
      if (count[0].n !== 1) failures.push(`upload_chunks 重复分片产生 ${count[0].n} 条记录`);
      else console.log('OK  并发重复分片：1 成功 / 1 ER_DUP_ENTRY，表中仅 1 条记录');
    }

    const taskSql = `INSERT INTO upload_tasks
        (id, uploader_id, file_key, original_name, size, mime, chunk_size, total_chunks,
         relative_target_path, temp_dir, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const taskValues = [
      probeTask + '_dup',
      probeUser,
      `${probeKey}_dup`,
      'probe.bin',
      1024,
      'application/octet-stream',
      1024,
      1,
      '__idx_probe_target',
      '__idx_probe_temp',
      new Date(Date.now() + 3600_000),
      now,
    ];
    const taskResults = await Promise.allSettled([
      connection.execute(taskSql, taskValues),
      connection.execute(taskSql, [probeTask + '_dup2', ...taskValues.slice(1)]),
    ]);
    const taskSuccess = taskResults.filter((r) => r.status === 'fulfilled').length;
    const taskDup = taskResults.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'ER_DUP_ENTRY',
    ).length;
    if (taskSuccess !== 1 || taskDup !== 1) {
      failures.push(
        `upload_tasks 并发重复初始化未命中唯一约束：成功 ${taskSuccess}，ER_DUP_ENTRY ${taskDup}`,
      );
    } else {
      console.log('OK  并发重复上传任务（uploader_id + file_key）：1 成功 / 1 ER_DUP_ENTRY');
    }
  } finally {
    // upload_chunks 随 upload_tasks 外键级联清理；再清理探针用户
    await connection.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [probeUser]);
    const [leftChunks] = await connection.query(
      'SELECT COUNT(*) AS n FROM upload_chunks WHERE upload_id LIKE ?',
      [`${probeTask}%`],
    );
    if (leftChunks[0].n !== 0) failures.push(`探针清理残留 ${leftChunks[0].n} 条分片`);
    await connection.execute('DELETE FROM users WHERE id = ?', [probeUser]);
    console.log('OK  探针数据已清理（upload_chunks / upload_tasks / users）');
  }

  if (failures.length) {
    for (const f of failures) console.error(`FAIL ${f}`);
    process.exitCode = 1;
  } else {
    console.log('索引与唯一约束校验全部通过（§6.1 / §5.3）');
  }
} catch (err) {
  console.error(`索引校验失败：${err.code ?? ''} ${err.message}`.trim());
  process.exitCode = 1;
} finally {
  await connection?.end().catch(() => {});
}
