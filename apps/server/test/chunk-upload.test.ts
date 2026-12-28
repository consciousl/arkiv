import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorCode,
  type UploadCancelResult,
  type UploadChunkResult,
  type UploadInitResult,
  type UploadMergeResult,
} from '@arkiv/shared';
import {
  cleanupTestUsers,
  createTestClient,
  createTestUser,
  executeSql,
  queryRows,
  startTestServer,
  uniqueUsername,
  type TestClient,
  type TestServer,
  type TestUser,
} from './helpers';

/**
 * T-14.2 分片初始化 / 续传 / 合并幂等测试（§6.4 / §5.3 / FR-80~FR-83）
 *
 * 覆盖：重复初始化幂等复用、已传分片回传续传、分片重复上传幂等、参数不一致拒绝、
 * 缺失分片拒绝并返回精确索引、分片摘要/大小校验、整体摘要不符可重试、
 * 并发合并仅一次落库与幂等重放、合并中途重启恢复后重新合并、取消/合并后的清理。
 * 约束：`resources` 只有一条、最终文件字节一致、临时目录为空。
 */

const MB = 1024 * 1024;
const CHUNK_SIZE = 5 * MB;
const LAST_MODIFIED = 1760000000000;
const TAIL_BYTES = 4096;
// 4×5MB + 4KB = 20,975,616 B：超过 20MB 分片阈值，共 5 片（末片不足 5MB）
const FILE_SIZE = CHUNK_SIZE * 4 + TAIL_BYTES;
const TOTAL_CHUNKS = 5;
const MIME = 'application/zip';

const runPrefix = `__test_t142_${Date.now()}_${process.pid}_`;
let server: TestServer;
let user: TestUser;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 生成确定性、内容唯一的测试文件（每 4KB 写入偏移量与标签，避免与其它用例撞哈希） */
function makeContent(tag: string, size = FILE_SIZE): Buffer {
  const buffer = Buffer.alloc(size);
  const tagBuffer = Buffer.from(tag, 'ascii');
  for (let offset = 0; offset < size; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    tagBuffer.copy(buffer, offset + 8, 0, Math.min(tagBuffer.length, 4088));
  }
  return buffer;
}

function splitChunks(content: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < content.length; offset += CHUNK_SIZE) {
    chunks.push(content.subarray(offset, Math.min(offset + CHUNK_SIZE, content.length)));
  }
  return chunks;
}

/** file_key 算法（§2）：sha256(小写文件名|大小|最后修改时间|内容摘要) */
function computeFileKey(
  name: string,
  size: number,
  lastModified: number,
  contentHash: string,
): string {
  return sha256(
    `${name.trim().toLowerCase()}|${Math.trunc(size)}|${Math.trunc(lastModified)}|${contentHash}`,
  );
}

interface ChunkedFixture {
  name: string;
  size: number;
  content: Buffer;
  chunks: Buffer[];
  chunkHashes: string[];
  contentHash: string;
  fileKey: string;
}

function buildFixture(label: string): ChunkedFixture {
  const name = `${label}.zip`;
  const content = makeContent(`${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const chunks = splitChunks(content);
  expect(chunks).toHaveLength(TOTAL_CHUNKS);
  const contentHash = sha256(content);
  return {
    name,
    size: content.length,
    content,
    chunks,
    chunkHashes: chunks.map((chunk) => sha256(chunk)),
    contentHash,
    fileKey: computeFileKey(name, content.length, LAST_MODIFIED, contentHash),
  };
}

function initPayload(fixture: ChunkedFixture, overrides: Record<string, unknown> = {}) {
  return {
    fileKey: fixture.fileKey,
    name: fixture.name,
    size: fixture.size,
    mime: MIME,
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: fixture.chunks.length,
    chunkHashes: fixture.chunkHashes,
    ...overrides,
  };
}

function uploadChunk(
  client: TestClient,
  uploadId: string,
  index: number,
  chunk: Buffer,
  hash: string = sha256(chunk),
): Promise<{ status: number; body: { code: number; message: string; data: UploadChunkResult } }> {
  return client.postBinary<UploadChunkResult>(
    `/uploads/${uploadId}/chunks?index=${index}&hash=${hash}`,
    chunk,
  );
}

async function initTask(
  client: TestClient,
  fixture: ChunkedFixture,
  overrides: Record<string, unknown> = {},
): Promise<UploadInitResult> {
  const result = await client.post<UploadInitResult>(
    '/uploads/init',
    initPayload(fixture, overrides),
  );
  expect(result.status).toBe(200);
  expect(result.body.code).toBe(ErrorCode.SUCCESS);
  return result.body.data;
}

interface TaskRow {
  id: string;
  status: string;
  lock_at: Date | null;
  relative_target_path: string;
}

async function taskRows(uploadId: string): Promise<TaskRow[]> {
  return queryRows<TaskRow>(
    'SELECT id, status, lock_at, relative_target_path FROM upload_tasks WHERE id = ?',
    [uploadId],
  );
}

async function chunkRows(uploadId: string): Promise<{ id: string; chunk_index: number }[]> {
  return queryRows(
    'SELECT id, chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index',
    [uploadId],
  );
}

interface ResourceRow {
  id: string;
  relative_path: string;
  original_name: string;
  content_hash: string;
}

async function resourceRowsByFileKey(uploaderId: string, fileKey: string): Promise<ResourceRow[]> {
  return queryRows<ResourceRow>(
    'SELECT id, relative_path, original_name, content_hash FROM resources WHERE uploader_id = ? AND file_key = ?',
    [uploaderId, fileKey],
  );
}

/** 断言任务临时目录不存在（合并成功或取消后应清理） */
function expectTaskDirGone(uploadId: string): void {
  expect(existsSync(join(server.tempRoot, uploadId))).toBe(false);
}

/** 断言合并成功后的资源与最终文件字节一致、库中仅一条、临时目录已清空 */
async function expectMergedResource(
  fixture: ChunkedFixture,
  uploadId: string,
): Promise<ResourceRow> {
  const resources = await resourceRowsByFileKey(user.id, fixture.fileKey);
  expect(resources).toHaveLength(1);
  expect(resources[0].original_name).toBe(fixture.name);
  expect(resources[0].content_hash).toBe(fixture.contentHash);
  const finalFile = join(server.storageRoot, resources[0].relative_path);
  expect(existsSync(finalFile)).toBe(true);
  expect(readFileSync(finalFile).length).toBe(fixture.size);
  expect(sha256(readFileSync(finalFile))).toBe(fixture.contentHash);
  expectTaskDirGone(uploadId);
  return resources[0];
}

describe('T-14.2 分片初始化 / 续传 / 合并幂等', () => {
  beforeAll(async () => {
    server = await startTestServer();
    user = await createTestUser({ username: uniqueUsername('t142', runPrefix) });
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    await cleanupTestUsers(runPrefix);
  });

  it('初始化与续传：同 file_key 幂等复用、已传分片回传、分片重复上传幂等、参数不一致拒绝、取消清理', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);
    const fixture = buildFixture('resume');

    // 首次初始化：创建任务、状态 INIT、无已传分片
    const first = await initTask(client, fixture);
    expect(first.uploadId).toBeTruthy();
    expect(first.status).toBe('INIT');
    expect(first.canInstantUpload).toBe(false);
    expect(first.uploadedChunkIndexes).toEqual([]);
    expect(first.expiresAt).toBeTruthy();

    // 重复初始化同一 file_key：复用同一任务而不是新建
    const second = await initTask(client, fixture);
    expect(second.uploadId).toBe(first.uploadId);
    expect(second.status).toBe('INIT');
    expect(second.uploadedChunkIndexes).toEqual([]);

    // 上传 0、2 两片
    const up0 = await uploadChunk(client, first.uploadId, 0, fixture.chunks[0]);
    expect(up0.status).toBe(200);
    expect(up0.body.code).toBe(ErrorCode.SUCCESS);
    expect(up0.body.data).toEqual({ uploadId: first.uploadId, index: 0, accepted: true });
    const up2 = await uploadChunk(client, first.uploadId, 2, fixture.chunks[2]);
    expect(up2.status).toBe(200);
    expect(up2.body.data.accepted).toBe(true);

    // 续传查询：返回同一 uploadId、已传分片索引与 UPLOADING 状态
    const resumed = await initTask(client, fixture);
    expect(resumed.uploadId).toBe(first.uploadId);
    expect(resumed.uploadedChunkIndexes).toEqual([0, 2]);
    expect(resumed.status).toBe('UPLOADING');

    // 同一分片同摘要重复上传幂等成功，不产生额外文件
    const again = await uploadChunk(client, first.uploadId, 0, fixture.chunks[0]);
    expect(again.status).toBe(200);
    expect(again.body.data.accepted).toBe(true);
    expect(readdirSync(join(server.tempRoot, first.uploadId)).sort()).toEqual(['0', '2']);

    // 同一 file_key 但参数不一致（文件名不同）→ 409 / 1010 任务冲突
    const conflict = await client.post(
      '/uploads/init',
      initPayload(fixture, { name: 'other-name.zip' }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe(ErrorCode.TASK_CONFLICT);

    // 缺失分片时拒绝合并：409 / 1005 并返回精确的缺失索引
    const missing = await client.post<{ missingChunkIndexes: number[] }>(
      `/uploads/${first.uploadId}/merge`,
      { uploadId: first.uploadId, fileHash: fixture.contentHash },
    );
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe(ErrorCode.CHUNK_MISSING);
    expect(missing.body.data?.missingChunkIndexes).toEqual([1, 3, 4]);

    // 取消任务：任务与分片登记删除、临时目录清理
    const cancelled = await client.post<UploadCancelResult>(`/uploads/${first.uploadId}/cancel`, {
      uploadId: first.uploadId,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toEqual({ uploadId: first.uploadId, cancelled: true });
    expectTaskDirGone(first.uploadId);
    expect(await taskRows(first.uploadId)).toHaveLength(0);
    expect(await chunkRows(first.uploadId)).toHaveLength(0);
  });

  it('摘要与大小校验：错误请求被拒且不登记不残留，整体摘要不符不落库且可重试', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);
    const fixture = buildFixture('hash');
    const task = await initTask(client, fixture);

    // 分片摘要错误 → 422 / 1006；不登记、临时目录无残留文件
    const badChunk = await uploadChunk(
      client,
      task.uploadId,
      0,
      fixture.chunks[0],
      sha256(Buffer.from('not-the-real-chunk')),
    );
    expect(badChunk.status).toBe(422);
    expect(badChunk.body.code).toBe(ErrorCode.CHUNK_HASH_MISMATCH);
    expect(await chunkRows(task.uploadId)).toHaveLength(0);
    expect(readdirSync(join(server.tempRoot, task.uploadId))).toEqual([]);

    // 分片大小与预期不符（5MB 片只传 1KB）→ 400 / 1008；不登记、无残留
    const truncated = await uploadChunk(
      client,
      task.uploadId,
      1,
      fixture.chunks[1].subarray(0, 1024),
      sha256(fixture.chunks[1].subarray(0, 1024)),
    );
    expect(truncated.status).toBe(400);
    expect(truncated.body.code).toBe(ErrorCode.INVALID_CHUNK);
    expect(await chunkRows(task.uploadId)).toHaveLength(0);
    expect(readdirSync(join(server.tempRoot, task.uploadId))).toEqual([]);

    // 正常上传全部分片
    for (let index = 0; index < fixture.chunks.length; index += 1) {
      const result = await uploadChunk(client, task.uploadId, index, fixture.chunks[index]);
      expect(result.status).toBe(200);
      expect(result.body.data).toEqual({ uploadId: task.uploadId, index, accepted: true });
    }
    expect(await chunkRows(task.uploadId)).toHaveLength(TOTAL_CHUNKS);

    // 合并时整体摘要与 file_key 不符 → 422 / 1006；不产生资源与最终文件，任务回退可重试
    const storageBefore = readdirSync(server.storageRoot).sort();
    const badMerge = await client.post(`/uploads/${task.uploadId}/merge`, {
      uploadId: task.uploadId,
      fileHash: sha256(Buffer.from('wrong-file-content')),
    });
    expect(badMerge.status).toBe(422);
    expect(badMerge.body.code).toBe(ErrorCode.CHUNK_HASH_MISMATCH);
    expect(await resourceRowsByFileKey(user.id, fixture.fileKey)).toHaveLength(0);
    expect(readdirSync(server.storageRoot).sort()).toEqual(storageBefore);
    const [afterFail] = await taskRows(task.uploadId);
    expect(afterFail.status).toBe('UPLOADING');
    expect(afterFail.lock_at).toBeNull();
    expect(await chunkRows(task.uploadId)).toHaveLength(TOTAL_CHUNKS);

    // 使用正确整体摘要重试合并成功
    const merged = await client.post<UploadMergeResult>(`/uploads/${task.uploadId}/merge`, {
      uploadId: task.uploadId,
      fileHash: fixture.contentHash,
    });
    expect(merged.status).toBe(200);
    expect(merged.body.data.size).toBe(fixture.size);
    expect(merged.body.data.sha256).toBe(fixture.contentHash);
    expect(merged.body.data.resource.originalName).toBe(fixture.name);
    await expectMergedResource(fixture, task.uploadId);
    const [completed] = await taskRows(task.uploadId);
    expect(completed.status).toBe('COMPLETED');
    expect(completed.lock_at).toBeNull();
    expect(await chunkRows(task.uploadId)).toHaveLength(0);
  });

  it('并发合并仅一次落库：其余请求得到冲突或幂等重放，完成后重复合并返回同一资源', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);
    const fixture = buildFixture('concurrent');
    const task = await initTask(client, fixture);

    // 并发上传全部分片（同一任务并行写不同索引）
    const uploaded = await Promise.all(
      fixture.chunks.map((chunk, index) => uploadChunk(client, task.uploadId, index, chunk)),
    );
    for (const result of uploaded) {
      expect(result.status).toBe(200);
      expect(result.body.data.accepted).toBe(true);
    }
    expect(await chunkRows(task.uploadId)).toHaveLength(TOTAL_CHUNKS);

    // 三路并发合并：至少一个成功，其余只能是「合并中」冲突或幂等重放；成功结果都指向同一资源
    const results = await Promise.all(
      [0, 1, 2].map(() =>
        client.post<UploadMergeResult>(`/uploads/${task.uploadId}/merge`, {
          uploadId: task.uploadId,
          fileHash: fixture.contentHash,
        }),
      ),
    );
    const succeeded = results.filter(
      (result) => result.status === 200 && result.body.code === ErrorCode.SUCCESS,
    );
    const conflicts = results.filter(
      (result) => result.status === 409 && result.body.code === ErrorCode.TASK_CONFLICT,
    );
    expect(succeeded.length).toBeGreaterThanOrEqual(1);
    expect(succeeded.length + conflicts.length).toBe(results.length);

    const resourceIds = new Set(succeeded.map((result) => result.body.data.resource.id));
    expect(resourceIds.size).toBe(1);
    for (const result of succeeded) {
      expect(result.body.data.size).toBe(fixture.size);
      expect(result.body.data.sha256).toBe(fixture.contentHash);
      expect(result.body.data.resource.originalName).toBe(fixture.name);
    }

    // 数据库中该资源只有一条，任务 COMPLETED、分片登记清空、最终文件字节一致
    const resource = await expectMergedResource(fixture, task.uploadId);
    expect(succeeded[0].body.data.resource.id).toBe(resource.id);
    const [completed] = await taskRows(task.uploadId);
    expect(completed.status).toBe('COMPLETED');
    expect(completed.lock_at).toBeNull();
    expect(await chunkRows(task.uploadId)).toHaveLength(0);

    // 完成后重复合并幂等：返回同一资源，不新增 resources 记录
    const replay = await client.post<UploadMergeResult>(`/uploads/${task.uploadId}/merge`, {
      uploadId: task.uploadId,
      fileHash: fixture.contentHash,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.resource.id).toBe(resource.id);
    expect(replay.body.data.sha256).toBe(fixture.contentHash);
    expect(await resourceRowsByFileKey(user.id, fixture.fileKey)).toHaveLength(1);

    // 已完成任务的重复合并若摘要不一致：按状态冲突拒绝，不覆盖文件
    const mismatchReplay = await client.post(`/uploads/${task.uploadId}/merge`, {
      uploadId: task.uploadId,
      fileHash: sha256(Buffer.from('another-content')),
    });
    expect(mismatchReplay.status).toBe(409);
    expect(mismatchReplay.body.code).toBe(ErrorCode.TASK_CONFLICT);
  });

  it('合并中途重启：启动恢复清理半截文件并回退 UPLOADING，重启后可重新合并且临时目录为空', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);
    const fixture = buildFixture('restart');
    const task = await initTask(client, fixture);
    for (let index = 0; index < fixture.chunks.length; index += 1) {
      const result = await uploadChunk(client, task.uploadId, index, fixture.chunks[index]);
      expect(result.status).toBe(200);
    }
    const [beforeRestart] = await taskRows(task.uploadId);
    expect(beforeRestart.status).toBe('UPLOADING');
    const relativeTargetPath = beforeRestart.relative_target_path;

    // 模拟进程在合并中途退出：任务处于 MERGING + lock_at 非空 + 留下半截最终文件
    const halfFinalFile = join(server.storageRoot, relativeTargetPath);
    writeFileSync(halfFinalFile, Buffer.from('half-merged-content'));
    await executeSql("UPDATE upload_tasks SET status = 'MERGING', lock_at = NOW(3) WHERE id = ?", [
      task.uploadId,
    ]);

    const oldRunRoot = server.runRoot;
    await server.stop({ keepRoot: true });
    try {
      server = await startTestServer({ runRoot: oldRunRoot });
    } catch (err) {
      rmSync(oldRunRoot, { recursive: true, force: true });
      throw err;
    }

    // 重启恢复：任务回退 UPLOADING、锁释放、半截最终文件被清理、临时分片保留
    const [afterRestart] = await taskRows(task.uploadId);
    expect(afterRestart.status).toBe('UPLOADING');
    expect(afterRestart.lock_at).toBeNull();
    expect(existsSync(halfFinalFile)).toBe(false);
    expect(await chunkRows(task.uploadId)).toHaveLength(TOTAL_CHUNKS);
    expect(await resourceRowsByFileKey(user.id, fixture.fileKey)).toHaveLength(0);

    // 重启后重新合并成功：资源仅一条、字节一致、临时目录已清空
    const restartedClient = createTestClient(server);
    await restartedClient.loginAs(user);
    const merged = await restartedClient.post<UploadMergeResult>(
      `/uploads/${task.uploadId}/merge`,
      { uploadId: task.uploadId, fileHash: fixture.contentHash },
    );
    expect(merged.status).toBe(200);
    expect(merged.body.data.sha256).toBe(fixture.contentHash);
    expect(merged.body.data.size).toBe(fixture.size);
    await expectMergedResource(fixture, task.uploadId);
    expect(readdirSync(server.tempRoot)).toEqual([]);
  });
});
