#!/usr/bin/env node
/**
 * 存储与数据库一致性巡检（T-7.11 / §5.3 第 11 行 / §6.4）
 *
 * 巡检维度（均只读，不修改任何数据）：
 * 1. 资源记录数 vs 最终文件数：`resources.relative_path` 是否都有磁盘文件且大小一致；
 *    磁盘最终文件是否都有资源记录引用；同一物理文件可被多条秒传引用行共享（T-7.10）
 * 2. 上传任务与临时分片：`upload_chunks` 登记与临时目录内的 `upload_id/index` 文件一一对应；
 *    不存在的任务是否残留临时目录；终态任务（COMPLETED/CANCELLED/EXPIRED）是否残留分片或目录
 * 3. 在途临时文件：`direct/*.part`（直传写入中）与临时目录内 `*.part-*`（分片原子提交中）单独计数
 *
 * 用法：`npm run check:consistency [-- --json]`
 * 环境变量覆盖与后端配置一致：STORAGE_ROOT / STORAGE_TEMP_DIR / DB_*（读取根 `.env` + `config/default.yaml`）。
 * 退出码：0 = 无异常；1 = 存在孤儿文件、缺失文件、幽灵登记等异常。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const defaults = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const dbDefaults = defaults.database ?? {};
const storageDefaults = defaults.storage ?? {};
const db = {
  host: process.env.DB_HOST || dbDefaults.host,
  port: Number(process.env.DB_PORT || dbDefaults.port),
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
  database: process.env.DB_NAME || dbDefaults.name,
};
function resolveRoot(value, fallback) {
  const text = String(value ?? fallback ?? '');
  return isAbsolute(text) ? text : resolve(ROOT, text);
}
const storageRoot = resolveRoot(process.env.STORAGE_ROOT, storageDefaults.root ?? './storage');
const tempRoot = resolveRoot(process.env.STORAGE_TEMP_DIR, storageDefaults.tempDir ?? './temp');

const jsonOutput = process.argv.includes('--json');

async function listDir(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true });
}

async function main() {
  let connection;
  try {
    connection = await mysql.createConnection({
      host: db.host,
      port: db.port,
      user: db.user,
      password: db.password,
      database: db.database,
      connectTimeout: 5000,
      allowPublicKeyRetrieval: true,
    });
  } catch (err) {
    console.error(`一致性巡检无法连接 MySQL：${err.code ?? ''} ${err.message}`.trim());
    process.exit(1);
  }

  try {
    const [resourceRows] = await connection.query(
      'SELECT id, relative_path, size FROM resources ORDER BY created_at',
    );
    const [taskRows] = await connection.query(
      'SELECT id, status, expires_at FROM upload_tasks ORDER BY created_at',
    );
    const [chunkRows] = await connection.query(
      'SELECT upload_id, chunk_index, size, relative_path FROM upload_chunks ORDER BY upload_id, chunk_index',
    );

    const anomalies = [];
    const addAnomaly = (type, detail) => {
      anomalies.push({ type, detail });
    };

    // ---- 1. 最终文件与资源记录 ----
    const referencedPaths = new Map();
    for (const row of resourceRows) {
      const relativePath = String(row.relative_path);
      if (!referencedPaths.has(relativePath)) referencedPaths.set(relativePath, []);
      referencedPaths.get(relativePath).push(row);
    }
    let missingFinalFiles = 0;
    let sizeMismatchFinalFiles = 0;
    const finalFileSizes = new Map();
    for (const [relativePath, rows] of referencedPaths) {
      const fullPath = join(storageRoot, relativePath);
      let info = null;
      try {
        info = await stat(fullPath);
      } catch {
        info = null;
      }
      if (!info || !info.isFile()) {
        missingFinalFiles += 1;
        addAnomaly('resource.missing_file', { relativePath, resourceIds: rows.map((r) => r.id) });
        continue;
      }
      finalFileSizes.set(relativePath, info.size);
      for (const row of rows) {
        if (Number(row.size) !== info.size) {
          sizeMismatchFinalFiles += 1;
          addAnomaly('resource.size_mismatch', {
            resourceId: row.id,
            relativePath,
            recorded: Number(row.size),
            actual: info.size,
          });
        }
      }
    }

    const storageEntries = await listDir(storageRoot);
    const finalFilesOnDisk = [];
    const directPartFiles = [];
    const unknownStorageEntries = [];
    for (const entry of storageEntries) {
      if (entry.isDirectory()) {
        if (entry.name === 'direct') continue;
        unknownStorageEntries.push(`directory:${entry.name}`);
        continue;
      }
      finalFilesOnDisk.push(entry.name);
    }
    const orphanFinalFiles = finalFilesOnDisk.filter((name) => !referencedPaths.has(name));
    for (const name of orphanFinalFiles) {
      addAnomaly('storage.orphan_final_file', { relativePath: name });
    }
    for (const name of unknownStorageEntries) {
      addAnomaly('storage.unknown_entry', { entry: name });
    }
    const directEntries = await listDir(join(storageRoot, 'direct'));
    for (const entry of directEntries) {
      if (entry.isFile() && entry.name.endsWith('.part')) {
        directPartFiles.push(entry.name);
      } else {
        addAnomaly('storage.unknown_direct_entry', { entry: entry.name });
      }
    }

    // ---- 2. 临时分片与上传任务 ----
    const taskById = new Map(taskRows.map((row) => [String(row.id), row]));
    const chunksByTask = new Map();
    for (const row of chunkRows) {
      const uploadId = String(row.upload_id);
      if (!chunksByTask.has(uploadId)) chunksByTask.set(uploadId, []);
      chunksByTask.get(uploadId).push(row);
    }

    const tempEntryIds = new Set();
    let diskChunkFiles = 0;
    let chunkPartFiles = 0;
    const diskChunksByTask = new Map();
    for (const entry of await listDir(tempRoot)) {
      if (!entry.isDirectory()) {
        addAnomaly('temp.orphan_root_file', { entry: entry.name });
        continue;
      }
      const uploadId = entry.name;
      tempEntryIds.add(uploadId);
      const task = taskById.get(uploadId);
      if (!task) {
        addAnomaly('temp.orphan_task_dir', { uploadId });
      }
      const diskIndexes = new Set();
      const entries = await listDir(join(tempRoot, uploadId));
      for (const child of entries) {
        if (child.isFile() && /^\d+$/.test(child.name)) {
          diskChunkFiles += 1;
          diskIndexes.add(Number(child.name));
        } else if (child.isFile() && /\.part-[0-9a-f-]+$/i.test(child.name)) {
          chunkPartFiles += 1;
        } else {
          addAnomaly('temp.unknown_entry', { uploadId, entry: child.name });
        }
      }
      diskChunksByTask.set(uploadId, diskIndexes);
    }

    let missingChunkFiles = 0;
    let sizeMismatchChunkFiles = 0;
    let unregisteredChunkFiles = 0;
    const registeredChunks = new Set();
    for (const row of chunkRows) {
      const uploadId = String(row.upload_id);
      const chunkIndex = Number(row.chunk_index);
      const expectedRelativePath = `${uploadId}/${chunkIndex}`;
      if (String(row.relative_path) !== expectedRelativePath) {
        addAnomaly('temp.chunk_path_mismatch', {
          uploadId,
          chunkIndex,
          relativePath: String(row.relative_path),
        });
      }
      registeredChunks.add(expectedRelativePath);
      const fullPath = join(tempRoot, expectedRelativePath);
      let info = null;
      try {
        info = await stat(fullPath);
      } catch {
        info = null;
      }
      if (!info || !info.isFile()) {
        missingChunkFiles += 1;
        addAnomaly('temp.missing_chunk_file', { uploadId, chunkIndex });
      } else if (info.size !== Number(row.size)) {
        sizeMismatchChunkFiles += 1;
        addAnomaly('temp.chunk_size_mismatch', {
          uploadId,
          chunkIndex,
          recorded: Number(row.size),
          actual: info.size,
        });
      }
    }
    for (const [uploadId, indexes] of diskChunksByTask) {
      for (const chunkIndex of indexes) {
        const relativePath = `${uploadId}/${chunkIndex}`;
        if (!registeredChunks.has(relativePath)) {
          unregisteredChunkFiles += 1;
          addAnomaly('temp.unregistered_chunk_file', { uploadId, chunkIndex });
        }
      }
    }

    const terminalStatuses = new Set(['COMPLETED', 'CANCELLED', 'EXPIRED']);
    let terminalTaskResiduals = 0;
    for (const task of taskRows) {
      const uploadId = String(task.id);
      if (!terminalStatuses.has(String(task.status))) continue;
      const hasChunks = (chunksByTask.get(uploadId)?.length ?? 0) > 0;
      const hasDisk = tempEntryIds.has(uploadId);
      if (hasChunks || hasDisk) {
        terminalTaskResiduals += 1;
        addAnomaly('temp.terminal_task_residual', {
          uploadId,
          status: String(task.status),
          chunkRegistrations: chunksByTask.get(uploadId)?.length ?? 0,
          hasDiskDir: hasDisk,
        });
      }
    }
    for (const uploadId of chunksByTask.keys()) {
      if (!taskById.has(uploadId)) {
        addAnomaly('temp.orphan_chunk_rows', {
          uploadId,
          chunkRegistrations: chunksByTask.get(uploadId).length,
        });
      }
    }

    let sharedPhysicalReferences = 0;
    for (const rows of referencedPaths.values()) {
      if (rows.length > 1) sharedPhysicalReferences += rows.length - 1;
    }
    const activeTasks = taskRows.filter((row) => !terminalStatuses.has(String(row.status))).length;

    const report = {
      generatedAt: new Date().toISOString(),
      storageRoot,
      tempRoot,
      counts: {
        resourceRecords: resourceRows.length,
        distinctFinalFiles: referencedPaths.size,
        finalFilesOnDisk: finalFilesOnDisk.length,
        sharedPhysicalReferences,
        orphanFinalFiles: orphanFinalFiles.length,
        missingFinalFiles,
        sizeMismatchFinalFiles,
        uploadTasks: taskRows.length,
        activeTasks,
        chunkRegistrations: chunkRows.length,
        diskChunkFiles,
        directPartFiles: directPartFiles.length,
        chunkPartFiles,
        orphanTaskDirs: anomalies.filter((a) => a.type === 'temp.orphan_task_dir').length,
        missingChunkFiles,
        unregisteredChunkFiles,
        sizeMismatchChunkFiles,
        terminalTaskResiduals,
      },
      anomalies,
    };

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const c = report.counts;
      console.log('Arkiv 存储与数据库一致性巡检（只读）');
      console.log(`存储根目录：${storageRoot}`);
      console.log(`临时根目录：${tempRoot}`);
      console.log(
        `记录数：资源 ${c.resourceRecords} 条（引用物理文件 ${c.distinctFinalFiles} 个，共享引用 ${c.sharedPhysicalReferences} 条）；` +
          `磁盘最终文件 ${c.finalFilesOnDisk} 个`,
      );
      console.log(
        `临时分片数：登记 ${c.chunkRegistrations} 条；磁盘分片文件 ${c.diskChunkFiles} 个；` +
          `任务 ${c.uploadTasks} 个（进行中 ${c.activeTasks}）`,
      );
      console.log(
        `在途临时文件：直传 .part ${c.directPartFiles} 个；分片 .part-* ${c.chunkPartFiles} 个`,
      );
      console.log(
        `异常数：${anomalies.length}` +
          (anomalies.length
            ? `（缺失最终文件 ${c.missingFinalFiles}、大小不符 ${c.sizeMismatchFinalFiles}、孤儿最终文件 ${c.orphanFinalFiles}、` +
              `缺失分片文件 ${c.missingChunkFiles}、未登记分片 ${c.unregisteredChunkFiles}、` +
              `孤儿临时目录 ${c.orphanTaskDirs}、终态残留 ${c.terminalTaskResiduals} 等）`
            : '（无孤儿、无幽灵记录）'),
      );
      for (const anomaly of anomalies.slice(0, 50)) {
        console.log(`  - ${anomaly.type}: ${JSON.stringify(anomaly.detail)}`);
      }
      if (anomalies.length > 50) console.log(`  ... 其余 ${anomalies.length - 50} 条省略`);
    }
    process.exitCode = anomalies.length === 0 ? 0 : 1;
  } finally {
    await connection.end().catch(() => {});
  }
}

await main();
