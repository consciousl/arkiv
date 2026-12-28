import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode, type DirectUploadResult } from '@arkiv/shared';
import {
  cleanupTestUsers,
  createTestClient,
  createTestUser,
  queryRows,
  ROOT,
  startTestServer,
  uniqueUsername,
  type TestClient,
  type TestServer,
  type TestUser,
} from './helpers';

/**
 * T-14.5 删除清理一致性测试（§6.4 / FR-56）
 *
 * 覆盖：单条删除、批量删除（混合成功/越权 forbidden/不存在 not_found）、秒传共享引用按引用计数保留/清理、
 * 文件删除失败补偿（事务已提交 DB 已删、孤儿文件残留，重启启动巡检回收且不误删共享引用）；
 * 完成标准：用例结束后磁盘无孤儿文件、DB 无幽灵记录。
 */

const runPrefix = `__test_t145_${Date.now()}_${process.pid}_`;

let server: TestServer;
let owner: TestUser;
let other: TestUser;
let baselineFiles: string[] = [];
const trackedPaths = new Set<string>();

function listRootFiles(): string[] {
  return readdirSync(server.storageRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

function uniqueContent(label: string): Buffer {
  return Buffer.from(`ARKIV_T145_${label}_${Date.now()}_${Math.random().toString(16)}`, 'utf8');
}

async function uploadDirect(
  client: TestClient,
  filename: string,
  content: Buffer,
): Promise<DirectUploadResult> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  const result = await client.postForm<DirectUploadResult>('/uploads/direct', form);
  expect(result.status).toBe(200);
  expect(result.body.code).toBe(ErrorCode.SUCCESS);
  trackedPaths.add(result.body.data.storedName);
  return result.body.data;
}

interface ResourceDbRow {
  id: string;
  uploader_id: string;
  relative_path: string;
  original_name: string;
}

async function resourceRow(id: string): Promise<ResourceDbRow | null> {
  const rows = await queryRows<ResourceDbRow>(
    'SELECT id, uploader_id, relative_path, original_name FROM resources WHERE id = ?',
    [id],
  );
  return rows[0] ?? null;
}

async function referenceCount(relativePath: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM resources WHERE relative_path = ?',
    [relativePath],
  );
  return Number(rows[0].c);
}

async function testResourceCount(): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id IN (?, ?)',
    [owner.id, other.id],
  );
  return Number(rows[0].c);
}

function finalPath(relativePath: string): string {
  return join(server.storageRoot, relativePath);
}

interface FaultyRemover {
  removeResourceById(id: string): Promise<{ deleted: boolean; fileDeleted: boolean }>;
  dispose(): Promise<void>;
}

/**
 * 文件删除失败补偿注入：加载构建产物中的真实 `ResourcesService`，仅将 StorageAdapter.delete 替换为恒抛 EACCES，
 * 用于验证「DB 事务已提交但物理文件删除失败」后孤儿文件的残留与启动巡检回收。
 */
function createFaultyRemover(storageRoot: string): FaultyRemover {
  const requireDist = createRequire(import.meta.url);
  const dist = (relative: string): string => join(ROOT, 'apps', 'server', 'dist', relative);
  const { loadAppConfig } = requireDist(dist('config/config-loader.js')) as {
    loadAppConfig: () => unknown;
  };
  const { AppConfigService } = requireDist(dist('config/config.service.js')) as {
    AppConfigService: {
      fromConfig: (config: unknown) => unknown;
    };
  };
  const { DatabaseService } = requireDist(dist('database/database.service.js')) as {
    DatabaseService: new (
      config: unknown,
      logger: unknown,
    ) => {
      onApplicationShutdown(): Promise<void>;
    };
  };
  const { TransactionRunner } = requireDist(dist('database/transaction.util.js')) as {
    TransactionRunner: new (database: unknown, config: unknown) => unknown;
  };
  const { LocalStorageAdapter } = requireDist(dist('storage/local-storage.adapter.js')) as {
    LocalStorageAdapter: new (root: string) => unknown;
  };
  const { FileIdentityService } = requireDist(dist('modules/uploads/file-identity.service.js')) as {
    FileIdentityService: new () => unknown;
  };
  const { ResourcesService } = requireDist(dist('modules/uploads/resources.service.js')) as {
    ResourcesService: new (
      database: unknown,
      files: unknown,
      config: unknown,
      storage: unknown,
      logger: unknown,
      transactions: unknown,
    ) => {
      removeResourceById(id: string): Promise<{ deleted: boolean; fileDeleted: boolean }>;
    };
  };

  const configService = AppConfigService.fromConfig(loadAppConfig());
  const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const database = new DatabaseService(configService, silentLogger);
  const transactions = new TransactionRunner(database, configService);
  const normalStorage = new LocalStorageAdapter(storageRoot);
  const faultyStorage = new Proxy(normalStorage as object, {
    get(target, property, receiver) {
      if (property === 'delete') {
        return async () => {
          const error = Object.assign(new Error('EACCES: permission denied'), {
            code: 'EACCES',
          });
          throw error;
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  const service = new ResourcesService(
    database,
    new FileIdentityService(),
    configService,
    faultyStorage,
    silentLogger,
    transactions,
  );
  return {
    removeResourceById: (id: string) => service.removeResourceById(id),
    dispose: () => database.onApplicationShutdown(),
  };
}

describe('T-14.5 删除清理一致性', () => {
  beforeAll(async () => {
    server = await startTestServer();
    baselineFiles = listRootFiles();
    owner = await createTestUser({ username: uniqueUsername('owner', runPrefix) });
    other = await createTestUser({ username: uniqueUsername('other', runPrefix) });
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    await cleanupTestUsers(runPrefix);
  });

  it('单条删除：资源记录与物理文件同时清理，重复删除返回 404 且无幽灵记录', async () => {
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const content = uniqueContent('single');
    const resource = await uploadDirect(ownerClient, '单条删除.txt', content);
    const row = await resourceRow(resource.id);
    expect(row).not.toBeNull();
    expect(existsSync(finalPath(row!.relative_path))).toBe(true);
    expect(await referenceCount(row!.relative_path)).toBe(1);

    const deleted = await ownerClient.delete<{
      id: string;
      deleted: boolean;
      fileDeleted: boolean;
    }>(`/resources/${resource.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.code).toBe(ErrorCode.SUCCESS);
    expect(deleted.body.data).toMatchObject({
      id: resource.id,
      deleted: true,
      fileDeleted: true,
    });

    // 无幽灵记录、无孤儿文件
    expect(await resourceRow(resource.id)).toBeNull();
    expect(await referenceCount(row!.relative_path)).toBe(0);
    expect(existsSync(finalPath(row!.relative_path))).toBe(false);

    // 再次删除已不存在的资源：404 资源不存在，不产生新文件/记录
    const again = await ownerClient.delete(`/resources/${resource.id}`);
    expect(again.status).toBe(404);
    expect(again.body.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);
    expect(existsSync(finalPath(row!.relative_path))).toBe(false);
  });

  it('批量删除：部分成功 + 他人资源 forbidden + 不存在 not_found，逐条结果与 DB/磁盘一致', async () => {
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);

    const ownerA1 = await uploadDirect(ownerClient, '批量甲.txt', uniqueContent('batch-a1'));
    const ownerA2 = await uploadDirect(ownerClient, '批量乙.txt', uniqueContent('batch-a2'));
    const otherContent = uniqueContent('batch-other');
    const otherO1 = await uploadDirect(otherClient, '他人资源.txt', otherContent);
    const missingId = randomUUID();

    const rowA1 = await resourceRow(ownerA1.id);
    const rowA2 = await resourceRow(ownerA2.id);
    const rowO1 = await resourceRow(otherO1.id);
    expect(rowA1 && rowA2 && rowO1).toBeTruthy();

    const batch = await ownerClient.delete<{
      total: number;
      succeeded: number;
      failed: number;
      items: Array<{ id: string; status: string; deleted: boolean; message: string }>;
    }>('/resources/batch', { ids: [ownerA1.id, otherO1.id, missingId, ownerA2.id] });
    expect(batch.status).toBe(200);
    expect(batch.body.code).toBe(ErrorCode.SUCCESS);
    const data = batch.body.data;
    expect(data.total).toBe(4);
    expect(data.succeeded).toBe(2);
    expect(data.failed).toBe(2);
    expect(data.items.map((item) => [item.id, item.status])).toEqual([
      [ownerA1.id, 'deleted'],
      [otherO1.id, 'forbidden'],
      [missingId, 'not_found'],
      [ownerA2.id, 'deleted'],
    ]);
    expect(data.items[0].deleted).toBe(true);
    expect(data.items[1].deleted).toBe(false);
    expect(data.items[2].deleted).toBe(false);
    expect(data.items[3].deleted).toBe(true);
    for (const item of data.items) expect(item.message.length).toBeGreaterThan(0);

    // 成功项：记录与文件均清理
    expect(await resourceRow(ownerA1.id)).toBeNull();
    expect(await resourceRow(ownerA2.id)).toBeNull();
    expect(existsSync(finalPath(rowA1!.relative_path))).toBe(false);
    expect(existsSync(finalPath(rowA2!.relative_path))).toBe(false);
    expect(await referenceCount(rowA1!.relative_path)).toBe(0);
    expect(await referenceCount(rowA2!.relative_path)).toBe(0);

    // 越权项与不存在项：数据未变更，他人资源与文件完好
    expect(await resourceRow(otherO1.id)).not.toBeNull();
    expect(existsSync(finalPath(rowO1!.relative_path))).toBe(true);
    expect(readFileSync(finalPath(rowO1!.relative_path)).equals(otherContent)).toBe(true);
    expect(await referenceCount(rowO1!.relative_path)).toBe(1);

    // 收尾：他人删除自己的资源，确保后续无残留
    const otherDeleted = await otherClient.delete<{ deleted: boolean; fileDeleted: boolean }>(
      `/resources/${otherO1.id}`,
    );
    expect(otherDeleted.status).toBe(200);
    expect(otherDeleted.body.data).toMatchObject({ deleted: true, fileDeleted: true });
    expect(existsSync(finalPath(rowO1!.relative_path))).toBe(false);
  });

  it('秒传共享引用：删除一方仅移除引用并保留文件，最后一方删除才清理物理文件', async () => {
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);

    const sharedName = '共享删除引用.txt';
    const sharedContent = uniqueContent('shared');
    const ownerRes = await uploadDirect(ownerClient, sharedName, sharedContent);
    expect(ownerRes.instantUpload).toBe(false);

    // 另一位上传者上传相同文件：秒传命中，新建独立元数据行共享物理文件
    const otherRes = await uploadDirect(otherClient, sharedName, sharedContent);
    expect(otherRes.instantUpload).toBe(true);
    expect(otherRes.id).not.toBe(ownerRes.id);
    expect(otherRes.storedName).toBe(ownerRes.storedName);
    expect(otherRes.size).toBe(ownerRes.size);
    expect(await referenceCount(ownerRes.storedName)).toBe(2);

    // 归属人删除：仅移除引用，物理文件保留
    const ownerDelete = await ownerClient.delete<{ deleted: boolean; fileDeleted: boolean }>(
      `/resources/${ownerRes.id}`,
    );
    expect(ownerDelete.status).toBe(200);
    expect(ownerDelete.body.data).toMatchObject({ deleted: true, fileDeleted: false });
    expect(await resourceRow(ownerRes.id)).toBeNull();
    expect(await referenceCount(ownerRes.storedName)).toBe(1);
    expect(existsSync(finalPath(ownerRes.storedName))).toBe(true);

    // 另一上传者仍可正常下载共享文件（字节一致）
    const download = await otherClient.download(`/resources/${otherRes.id}/download`);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(sharedContent)).toBe(true);

    // 最后一方删除：物理文件清理，无残留
    const otherDelete = await otherClient.delete<{ deleted: boolean; fileDeleted: boolean }>(
      `/resources/${otherRes.id}`,
    );
    expect(otherDelete.status).toBe(200);
    expect(otherDelete.body.data).toMatchObject({ deleted: true, fileDeleted: true });
    expect(await resourceRow(otherRes.id)).toBeNull();
    expect(await referenceCount(ownerRes.storedName)).toBe(0);
    expect(existsSync(finalPath(ownerRes.storedName))).toBe(false);
  });

  it('文件删除失败补偿：DB 已删/孤儿文件残留，重启启动巡检回收且不误删仍被引用的文件', async () => {
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const keepRes = await uploadDirect(ownerClient, '保留资源.txt', uniqueContent('keep'));
    const failRes = await uploadDirect(ownerClient, '删除失败.txt', uniqueContent('fail'));
    const keepRow = await resourceRow(keepRes.id);
    const failRow = await resourceRow(failRes.id);
    expect(keepRow && failRow).toBeTruthy();
    const keepPath = finalPath(keepRow!.relative_path);
    const orphanPath = finalPath(failRow!.relative_path);
    expect(existsSync(keepPath)).toBe(true);
    expect(existsSync(orphanPath)).toBe(true);

    // 注入磁盘删除失败：事务提交、DB 记录删除，但物理文件残留为孤儿
    const faulty = createFaultyRemover(server.storageRoot);
    let outcome: { deleted: boolean; fileDeleted: boolean };
    try {
      outcome = await faulty.removeResourceById(failRes.id);
    } finally {
      await faulty.dispose();
    }
    expect(outcome).toMatchObject({ deleted: true, fileDeleted: false });
    expect(await resourceRow(failRes.id)).toBeNull();
    expect(existsSync(orphanPath)).toBe(true);
    expect(await referenceCount(failRow!.relative_path)).toBe(0);

    // 仍被引用的资源不受影响
    expect(await resourceRow(keepRes.id)).not.toBeNull();
    expect(existsSync(keepPath)).toBe(true);

    // 重启后端：启动孤儿巡检回收无引用的 UUID 最终文件，保留仍被引用的文件
    const oldRunRoot = server.runRoot;
    await server.stop({ keepRoot: true });
    try {
      server = await startTestServer({ runRoot: oldRunRoot });
    } catch (error) {
      rmSync(oldRunRoot, { recursive: true, force: true });
      throw error;
    }
    expect(existsSync(orphanPath)).toBe(false);
    expect(existsSync(keepPath)).toBe(true);
    expect(await resourceRow(failRes.id)).toBeNull();
    expect(await resourceRow(keepRes.id)).not.toBeNull();
    expect(await referenceCount(keepRow!.relative_path)).toBe(1);

    // 重启后保留资源仍可下载，并由归属人删除收尾
    const restartedClient = createTestClient(server);
    await restartedClient.loginAs(owner);
    const download = await restartedClient.download(`/resources/${keepRes.id}/download`);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).length).toBe(keepRes.size);
    const deleted = await restartedClient.delete<{ deleted: boolean; fileDeleted: boolean }>(
      `/resources/${keepRes.id}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toMatchObject({ deleted: true, fileDeleted: true });
    expect(existsSync(keepPath)).toBe(false);
  });

  it('结束后核对：测试资源零残留，磁盘无孤儿文件、DB 无幽灵记录', async () => {
    expect(await testResourceCount()).toBe(0);

    for (const relativePath of trackedPaths) {
      expect(existsSync(finalPath(relativePath))).toBe(false);
      expect(await referenceCount(relativePath)).toBe(0);
    }

    // 存储根目录最终文件集合与用例开始前的基线一致（无新增孤儿文件）
    expect(listRootFiles()).toEqual(baselineFiles);

    // 临时目录无残留
    expect(readdirSync(server.tempRoot)).toEqual([]);
  });
});
