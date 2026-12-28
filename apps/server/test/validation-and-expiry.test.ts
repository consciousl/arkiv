import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode, type DirectUploadResult, type UploadInitResult } from '@arkiv/shared';
import {
  cleanupTestUsers,
  createTestClient,
  createTestUser,
  executeSql,
  getTestDbConfig,
  queryRows,
  ROOT,
  startTestServer,
  uniqueUsername,
  type JsonResult,
  type TestClient,
  type TestServer,
  type TestUser,
} from './helpers';
import {
  buildChunkedFixture,
  buildInitPayload,
  initChunkedUpload,
  mergeChunks,
  uploadChunkRequest,
} from './helpers/chunked';

/**
 * T-14.6 文件校验 / 秒传 / 过期清理补充测试（FR-14/18 / §5.3）
 *
 * 覆盖：格式白名单、MIME 与文件头（magic）三重校验与失败零残留；同名共存与本人同文件复用；
 * 秒传开关关闭时的独立落盘与冲突清理；过期任务的接口拒绝（410/1009）、重新初始化懒回收、
 * 重启启动巡检回收过期任务与孤儿临时目录（保留未过期任务）；畸形分片与非法参数错误码；
 * 磁盘空间不足（初始化预检、创建目录 ENOSPC、分片写入中途 ENOSPC）返回 1007 并清理半截文件。
 */

const runPrefix = `__test_t146_${Date.now()}_${process.pid}_`;
const MB = 1024 * 1024;
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let server: TestServer;
let owner: TestUser;
let other: TestUser;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function uniqueContent(label: string): Buffer {
  return Buffer.from(`ARKIV_T146_${label}_${Date.now()}_${Math.random().toString(16)}`, 'utf8');
}

function listRootFiles(target: TestServer = server): string[] {
  return readdirSync(target.storageRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

function listDirectFiles(target: TestServer = server): string[] {
  const directDir = join(target.storageRoot, 'direct');
  return existsSync(directDir) ? readdirSync(directDir).sort() : [];
}

function makeForm(filename: string, content: Buffer, mime = 'text/plain'): FormData {
  const form = new FormData();
  form.append('file', new Blob([content], { type: mime }), filename);
  return form;
}

async function expectHttpError(
  promise: Promise<JsonResult>,
  status: number,
  code: number,
  messagePart?: string,
): Promise<void> {
  const result = await promise;
  expect(result.status).toBe(status);
  expect(result.body.code).toBe(code);
  expect(result.body.data).toBeNull();
  if (messagePart) expect(result.body.message).toContain(messagePart);
}

async function expectRejected(
  promise: Promise<unknown>,
  status: number,
  code: number,
  part?: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeTruthy();
  const appError = caught as { httpStatus?: number; code?: number; exposeMessage?: string };
  expect(appError.httpStatus).toBe(status);
  expect(appError.code).toBe(code);
  if (part) expect(appError.exposeMessage ?? '').toContain(part);
}

function uploadDirectRaw(
  client: TestClient,
  filename: string,
  content: Buffer,
  mime = 'text/plain',
): Promise<JsonResult<DirectUploadResult>> {
  return client.postForm<DirectUploadResult>('/uploads/direct', makeForm(filename, content, mime));
}

async function uploadDirectOk(
  client: TestClient,
  filename: string,
  content: Buffer,
  mime = 'text/plain',
): Promise<DirectUploadResult> {
  const result = await uploadDirectRaw(client, filename, content, mime);
  expect(result.status).toBe(200);
  expect(result.body.code).toBe(ErrorCode.SUCCESS);
  return result.body.data;
}

async function deleteResource(client: TestClient, id: string): Promise<void> {
  const result = await client.delete(`/resources/${id}`);
  expect(result.status).toBe(200);
}

interface TaskRow {
  id: string;
  status: string;
}

async function taskRow(id: string): Promise<TaskRow | null> {
  const rows = await queryRows<TaskRow>('SELECT id, status FROM upload_tasks WHERE id = ?', [id]);
  return rows[0] ?? null;
}

async function countTasks(uploaderId: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM upload_tasks WHERE uploader_id = ?',
    [uploaderId],
  );
  return Number(rows[0].c);
}

async function chunkCount(uploadId: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?',
    [uploadId],
  );
  return Number(rows[0].c);
}

async function resourceCountByFileKey(uploaderId: string, fileKey: string): Promise<number> {
  const rows = await queryRows<{ c: number | string }>(
    'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ? AND file_key = ?',
    [uploaderId, fileKey],
  );
  return Number(rows[0].c);
}

interface StorageFaultOptions {
  freeSpaceBytes?: number;
  failEnsureDir?: boolean;
  failWriteAfterBytes?: number;
}

interface ServiceGraph {
  initService: {
    init(body: unknown, uploaderId: string): Promise<UploadInitResult>;
  };
  chunkService: {
    handle(
      request: unknown,
      uploadId: string,
      index: unknown,
      hash: unknown,
      actor: { userId: string; role: string },
    ): Promise<unknown>;
  };
  dispose(): Promise<void>;
}

type StorageLike = {
  freeSpace(): Promise<number>;
  ensureDir(path: string): Promise<void>;
  writeStream(path: string, options?: unknown): Promise<Writable>;
};

/** 包装真实存储适配器，按需模拟限额目录/可用空间不足（freeSpace）、创建目录 ENOSPC 与写入中途 ENOSPC */
function wrapFaultyAdapter(inner: StorageLike, options: StorageFaultOptions): StorageLike {
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === 'freeSpace' && options.freeSpaceBytes !== undefined) {
        return async () => options.freeSpaceBytes as number;
      }
      if (property === 'ensureDir' && options.failEnsureDir) {
        return async () => {
          const error = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
          throw error;
        };
      }
      if (property === 'writeStream' && options.failWriteAfterBytes !== undefined) {
        const failAfterBytes = options.failWriteAfterBytes;
        return async (relativePath: string, writeOptions: unknown = {}) => {
          const fileStream = await target.writeStream(relativePath, writeOptions);
          let written = 0;
          let failed = false;
          return new Writable({
            write(chunk: Buffer, _encoding, callback) {
              if (failed) {
                callback(new Error('stream already failed'));
                return;
              }
              if (written + chunk.length > failAfterBytes) {
                const remaining = Math.max(0, failAfterBytes - written);
                if (remaining > 0) fileStream.write(chunk.subarray(0, remaining));
                written += remaining;
                failed = true;
                fileStream.once('close', () => {
                  const error = Object.assign(new Error('no space left on device'), {
                    code: 'ENOSPC',
                  });
                  callback(error);
                });
                fileStream.end();
                return;
              }
              written += chunk.length;
              if (fileStream.write(chunk)) callback();
              else fileStream.once('drain', () => callback());
            },
            final(callback) {
              fileStream.end(() => callback());
            },
            destroy(error, callback) {
              if (!fileStream.destroyed) fileStream.destroy();
              callback(error);
            },
          });
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * 加载 dist 中真实上传服务并注入存储故障（仅替换 TEMP_LOCAL 存储适配器的 freeSpace/ensureDir/writeStream）：
 * 用于服务级验证「初始化预检不足 / 创建临时目录 ENOSPC / 分片流式写入中途 ENOSPC」的 1007 错误与清理行为。
 */
function createServiceGraph(
  storageRoot: string,
  tempRoot: string,
  faults: StorageFaultOptions,
): ServiceGraph {
  const requireDist = createRequire(import.meta.url);
  const dist = (relative: string): string => join(ROOT, 'apps', 'server', 'dist', relative);
  const { loadAppConfig } = requireDist(dist('config/config-loader.js')) as {
    loadAppConfig: () => unknown;
  };
  const { AppConfigService } = requireDist(dist('config/config.service.js')) as {
    AppConfigService: { fromConfig: (config: unknown) => unknown };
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
    LocalStorageAdapter: new (root: string) => StorageLike;
  };
  const { FileSafetyService } = requireDist(dist('common/security/file-safety.js')) as {
    FileSafetyService: new (config: unknown) => unknown;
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
    ) => unknown;
  };
  const { UploadConfigService } = requireDist(dist('modules/uploads/upload-config.service.js')) as {
    UploadConfigService: new (config: unknown, fileSafety: unknown) => unknown;
  };
  const { UploadTempPaths } = requireDist(dist('modules/uploads/upload-temp-paths.js')) as {
    UploadTempPaths: new (
      tempStorage: unknown,
      finalStorage: unknown,
      fileSafety: unknown,
    ) => unknown;
  };
  const { UploadTaskChunkSync } = requireDist(dist('modules/uploads/upload-task-chunks.js')) as {
    UploadTaskChunkSync: new (database: unknown, paths: unknown) => unknown;
  };
  const { UploadInitService } = requireDist(dist('modules/uploads/upload-init.service.js')) as {
    UploadInitService: new (
      database: unknown,
      config: unknown,
      fileSafety: unknown,
      uploadConfig: unknown,
      resources: unknown,
      paths: unknown,
      chunkSync: unknown,
      logger: unknown,
    ) => ServiceGraph['initService'];
  };
  const { UploadChunkService } = requireDist(dist('modules/uploads/upload-chunk.service.js')) as {
    UploadChunkService: new (
      database: unknown,
      transactions: unknown,
      paths: unknown,
      logger: unknown,
    ) => ServiceGraph['chunkService'];
  };

  // 与测试后端子进程连接同一个库（支持 TEST_DB_NAME 覆盖），避免读写落到 .env 默认库
  const baseConfig = loadAppConfig() as { database: Record<string, unknown> } & Record<
    string,
    unknown
  >;
  const db = getTestDbConfig();
  const databaseConfig = {
    ...baseConfig.database,
    host: db.host,
    port: db.port,
    name: db.database,
    user: db.user,
    password: db.password,
    url: `mysql://${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}@${db.host}:${db.port}/${db.database}`,
  };
  const configService = AppConfigService.fromConfig({
    ...baseConfig,
    database: databaseConfig,
  });
  const silentLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  const database = new DatabaseService(configService, silentLogger);
  const transactions = new TransactionRunner(database, configService);
  const finalStorage = new LocalStorageAdapter(storageRoot);
  const tempStorage = wrapFaultyAdapter(new LocalStorageAdapter(tempRoot), faults);
  const fileSafety = new FileSafetyService(configService);
  const paths = new UploadTempPaths(tempStorage, finalStorage, fileSafety);
  const chunkSync = new UploadTaskChunkSync(database, paths);
  const resources = new ResourcesService(
    database,
    new FileIdentityService(),
    configService,
    finalStorage,
    silentLogger,
    transactions,
  );
  const initService = new UploadInitService(
    database,
    configService,
    fileSafety,
    new UploadConfigService(configService, fileSafety),
    resources,
    paths,
    chunkSync,
    silentLogger,
  );
  const chunkService = new UploadChunkService(database, transactions, paths, silentLogger);
  return {
    initService,
    chunkService,
    dispose: () => database.onApplicationShutdown(),
  };
}

function chunkRequest(chunk: Buffer): Readable {
  const stream = Readable.from([chunk]);
  (stream as Readable & { headers: Record<string, string> }).headers = {
    'content-type': 'application/octet-stream',
  };
  return stream;
}

describe('T-14.6 文件校验 / 秒传 / 过期清理', () => {
  beforeAll(async () => {
    server = await startTestServer();
    owner = await createTestUser({ username: uniqueUsername('owner', runPrefix) });
    other = await createTestUser({ username: uniqueUsername('other', runPrefix) });
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    await cleanupTestUsers(runPrefix);
  });

  it('文件校验：扩展名白名单、MIME 与文件头三重校验，拒绝时错误码正确且无文件/记录残留', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);
    const baselineRoot = listRootFiles();
    const baselineDirect = listDirectFiles();
    const baselineResourceRows = await queryRows<{ c: number | string }>(
      'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
      [owner.id],
    );
    const before = Number(baselineResourceRows[0].c);

    // 扩展名不在白名单：1002
    await expectHttpError(
      uploadDirectRaw(
        client,
        '危险脚本.exe',
        Buffer.from('MZ fake binary'),
        'application/octet-stream',
      ),
      400,
      ErrorCode.INVALID_FORMAT,
      '格式',
    );
    // 声明 MIME 与扩展名不匹配：1002
    await expectHttpError(
      uploadDirectRaw(client, '标签写错.png', Buffer.from('plain text'), 'text/plain'),
      400,
      ErrorCode.INVALID_FORMAT,
      '不匹配',
    );
    // 文件头（magic）与扩展名不符：1002（伪装格式）
    await expectHttpError(
      uploadDirectRaw(client, '伪装图片.png', Buffer.from('this is not a png'), 'image/png'),
      400,
      ErrorCode.INVALID_FORMAT,
    );
    // 缺少文件字段 / 非 multipart：1001
    const noFile = new FormData();
    noFile.append('remark', '只有备注');
    await expectHttpError(client.postForm('/uploads/direct', noFile), 400, ErrorCode.BAD_REQUEST);
    await expectHttpError(
      client.post('/uploads/direct', { file: 'not-multipart' }),
      400,
      ErrorCode.BAD_REQUEST,
      'multipart',
    );

    // 合法 PNG（magic 通过）可上传
    const png = Buffer.from(PNG_1X1_BASE64, 'base64');
    const validPng = await uploadDirectOk(client, '合法图片.png', png, 'image/png');
    expect(validPng.originalName).toBe('合法图片.png');
    expect(validPng.size).toBe(png.length);

    // 分片初始化侧的校验：白名单/文件名/参数/路径字段错误码
    const fixture = buildChunkedFixture('init-validate');
    const beforeTasks = await countTasks(owner.id);
    await expectHttpError(
      client.post(
        '/uploads/init',
        buildInitPayload(fixture, { name: '危险脚本.exe', mime: 'application/octet-stream' }),
      ),
      400,
      ErrorCode.INVALID_FORMAT,
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { name: 'bad/name.zip' })),
      400,
      ErrorCode.INVALID_FORMAT,
      '文件名不合法',
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { size: 1024 })),
      400,
      ErrorCode.BAD_REQUEST,
      '普通直传',
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { size: 2 * 1024 * MB + 1 })),
      413,
      ErrorCode.FILE_TOO_LARGE,
      '超过',
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { chunkSize: 4 * MB })),
      400,
      ErrorCode.INVALID_CHUNK,
      '分片大小',
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { totalChunks: 3 })),
      400,
      ErrorCode.INVALID_CHUNK,
      '总分片数',
    );
    await expectHttpError(
      client.post(
        '/uploads/init',
        buildInitPayload(fixture, { chunkHashes: fixture.chunkHashes.slice(0, 3) }),
      ),
      400,
      ErrorCode.BAD_REQUEST,
      '摘要',
    );
    await expectHttpError(
      client.post('/uploads/init', buildInitPayload(fixture, { fileKey: 'not-a-sha256' })),
      400,
      ErrorCode.BAD_REQUEST,
      '文件标识',
    );
    await expectHttpError(
      client.post('/uploads/init', { ...buildInitPayload(fixture), tempDir: '/tmp/evil' }),
      400,
      ErrorCode.BAD_REQUEST,
      '存储路径',
    );
    // 全部初始化失败均未创建任务
    expect(await countTasks(owner.id)).toBe(beforeTasks);

    // 直接失败的直传不留下任何文件（存储根与 direct 目录不变、无新记录），仅合法的 PNG 增 1 条
    const afterRows = await queryRows<{ c: number | string }>(
      'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ?',
      [owner.id],
    );
    expect(Number(afterRows[0].c)).toBe(before + 1);
    expect(listDirectFiles()).toEqual(baselineDirect);
    expect(listRootFiles().length).toBe(baselineRoot.length + 1);

    await deleteResource(client, validPng.id);
    expect(listRootFiles()).toEqual(baselineRoot);
  });

  it('畸形分片与非法请求：错误码符合约定且任务/分片登记/临时目录不变', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);
    const fixture = buildChunkedFixture('malformed');
    const task = await initChunkedUpload(client, fixture);
    const taskDir = join(server.tempRoot, task.uploadId);

    // 分片索引非法（非数字 / 越界 / 负数 / 缺失）：1008
    await expectHttpError(
      uploadChunkRequest(client, task.uploadId, Number.NaN, fixture.chunks[0]),
      400,
      ErrorCode.INVALID_CHUNK,
    );
    await expectHttpError(
      client.postBinary(
        `/uploads/${task.uploadId}/chunks?index=abc&hash=${fixture.chunkHashes[0]}`,
        fixture.chunks[0],
      ),
      400,
      ErrorCode.INVALID_CHUNK,
    );
    await expectHttpError(
      client.postBinary(
        `/uploads/${task.uploadId}/chunks?index=5&hash=${fixture.chunkHashes[0]}`,
        fixture.chunks[0],
      ),
      400,
      ErrorCode.INVALID_CHUNK,
    );
    await expectHttpError(
      client.postBinary(
        `/uploads/${task.uploadId}/chunks?index=-1&hash=${fixture.chunkHashes[0]}`,
        fixture.chunks[0],
      ),
      400,
      ErrorCode.INVALID_CHUNK,
    );
    await expectHttpError(
      client.postBinary(
        `/uploads/${task.uploadId}/chunks?hash=${fixture.chunkHashes[0]}`,
        fixture.chunks[0],
      ),
      400,
      ErrorCode.INVALID_CHUNK,
    );

    // 摘要格式非法 / JSON 请求体：1001
    await expectHttpError(
      client.postBinary(`/uploads/${task.uploadId}/chunks?index=0&hash=not-hex`, fixture.chunks[0]),
      400,
      ErrorCode.BAD_REQUEST,
      '摘要',
    );
    await expectHttpError(
      client.post(`/uploads/${task.uploadId}/chunks?index=0&hash=${fixture.chunkHashes[0]}`, {
        body: 'json',
      }),
      400,
      ErrorCode.BAD_REQUEST,
      '二进制流',
    );

    // 末片超出预期大小（末片应为 4096B，发送 8192B）：1008，且不落盘不登记
    const oversizedLast = Buffer.concat([fixture.chunks[4], fixture.chunks[4]]);
    await expectHttpError(
      uploadChunkRequest(client, task.uploadId, 4, oversizedLast, sha256(oversizedLast)),
      400,
      ErrorCode.INVALID_CHUNK,
      '分片大小',
    );

    // 合并参数非法：uploadId 格式不合法（1008）、整体摘要格式不合法（1001）、携带路径字段（1001）
    await expectHttpError(
      client.post('/uploads/short/merge', { uploadId: 'short', fileHash: fixture.contentHash }),
      400,
      ErrorCode.INVALID_CHUNK,
      '上传任务标识',
    );
    await expectHttpError(
      client.post(`/uploads/${task.uploadId}/merge`, {
        uploadId: task.uploadId,
        fileHash: 'abc',
      }),
      400,
      ErrorCode.BAD_REQUEST,
      '整体摘要',
    );
    await expectHttpError(
      client.post(`/uploads/${task.uploadId}/merge`, {
        uploadId: task.uploadId,
        fileHash: fixture.contentHash,
        relativePath: 'evil',
      }),
      400,
      ErrorCode.BAD_REQUEST,
      '存储路径',
    );
    await expectHttpError(
      client.post(`/uploads/${task.uploadId}/cancel`, {
        uploadId: task.uploadId,
        tempDir: 'evil',
      }),
      400,
      ErrorCode.BAD_REQUEST,
      '存储路径',
    );

    // 任务状态/分片登记/临时目录均未变化，也无残留 .part 文件
    const row = await taskRow(task.uploadId);
    expect(row?.status).toBe('INIT');
    expect(await chunkCount(task.uploadId)).toBe(0);
    expect(readdirSync(taskDir)).toEqual([]);

    // 清理任务
    const cancelled = await client.post(`/uploads/${task.uploadId}/cancel`, {
      uploadId: task.uploadId,
    });
    expect(cancelled.status).toBe(200);
    expect(existsSync(taskDir)).toBe(false);
  });

  it('同名共存与秒传（开启）：同名不同内容独立落盘；同名同内容本人复用；他人命中共享物理文件', async () => {
    const ownerClient = createTestClient(server);
    await ownerClient.loginAs(owner);
    const otherClient = createTestClient(server);
    await otherClient.loginAs(other);
    const name = '同名文件.txt';
    const contentA = uniqueContent('same-name-a');
    const contentB = uniqueContent('same-name-b');

    // 同名不同内容：各自独立物理文件与记录
    const a = await uploadDirectOk(ownerClient, name, contentA);
    const b = await uploadDirectOk(ownerClient, name, contentB);
    expect(a.id).not.toBe(b.id);
    expect(a.storedName).not.toBe(b.storedName);
    expect(a.instantUpload).toBe(false);
    expect(b.instantUpload).toBe(false);
    const rows = await queryRows<{ id: string; relative_path: string; original_name: string }>(
      'SELECT id, relative_path, original_name FROM resources WHERE uploader_id = ? AND original_name = ?',
      [owner.id, name],
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.relative_path)).size).toBe(2);
    expect(existsSync(join(server.storageRoot, a.storedName))).toBe(true);
    expect(existsSync(join(server.storageRoot, b.storedName))).toBe(true);

    const downloadA = await ownerClient.download(`/resources/${a.id}/download`);
    expect(Buffer.from(await downloadA.arrayBuffer()).equals(contentA)).toBe(true);
    const downloadB = await ownerClient.download(`/resources/${b.id}/download`);
    expect(Buffer.from(await downloadB.arrayBuffer()).equals(contentB)).toBe(true);

    // 本人重复上传同名同内容：秒传命中，复用同一资源不新增记录/文件
    const aAgain = await uploadDirectOk(ownerClient, name, contentA);
    expect(aAgain.instantUpload).toBe(true);
    expect(aAgain.id).toBe(a.id);
    expect(aAgain.storedName).toBe(a.storedName);
    expect(await resourceCountByFileKey(owner.id, a.fileKey)).toBe(1);

    // 另一上传者同名同内容：秒传命中，新建引用记录共享物理文件
    const sharedByOther = await uploadDirectOk(otherClient, name, contentA);
    expect(sharedByOther.instantUpload).toBe(true);
    expect(sharedByOther.id).not.toBe(a.id);
    expect(sharedByOther.storedName).toBe(a.storedName);

    await deleteResource(ownerClient, a.id);
    await deleteResource(ownerClient, b.id);
    await deleteResource(otherClient, sharedByOther.id);
  });

  it('秒传开关关闭：同文件重复上传不命中秒传，独立落盘；本人重复上传冲突 409 且新文件已清理', async () => {
    const serverA = server;
    const ownerClient = createTestClient(serverA);
    await ownerClient.loginAs(owner);
    const name = '秒传开关样本.txt';
    const content = uniqueContent('switch');
    const first = await uploadDirectOk(ownerClient, name, content);
    expect(first.instantUpload).toBe(false);

    const serverDisabled = await startTestServer({ env: { INSTANT_UPLOAD_ENABLED: 'false' } });
    try {
      const otherClient = createTestClient(serverDisabled);
      await otherClient.loginAs(other);

      // 他人上传同一文件：秒传关闭 → 不命中，独立落盘为不同物理文件
      const otherUpload = await uploadDirectOk(otherClient, name, content);
      expect(otherUpload.instantUpload).toBe(false);
      expect(otherUpload.id).not.toBe(first.id);
      expect(otherUpload.storedName).not.toBe(first.storedName);
      expect(existsSync(join(serverDisabled.storageRoot, otherUpload.storedName))).toBe(true);
      expect(existsSync(join(serverDisabled.storageRoot, first.storedName))).toBe(false);

      // 本人再次上传同一文件：唯一约束冲突 409，且新写入文件被清理，不产生孤儿
      const filesBefore = listRootFiles(serverDisabled);
      const conflict = await uploadDirectRaw(otherClient, name, content);
      expect(conflict.status).toBe(409);
      expect(conflict.body.code).toBe(ErrorCode.CONFLICT);
      expect(listRootFiles(serverDisabled)).toEqual(filesBefore);
      const conflictRows = await queryRows<{ c: number | string }>(
        'SELECT COUNT(*) AS c FROM resources WHERE uploader_id = ? AND file_key = ?',
        [other.id, otherUpload.fileKey],
      );
      expect(Number(conflictRows[0].c)).toBe(1);

      // 秒传关闭时同一次初始化不会复用已完成任务的历史资源：清理本次资源前，直传结果已证明独立落盘
      await deleteResource(otherClient, otherUpload.id);
      expect(existsSync(join(serverDisabled.storageRoot, otherUpload.storedName))).toBe(false);
    } finally {
      await serverDisabled.stop();
    }

    await deleteResource(ownerClient, first.id);
  });

  it('过期任务：接口返回 410/1009，重新初始化懒回收旧任务并创建新任务', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);
    const fixture = buildChunkedFixture('expire-lazy', { name: `expire-lazy-${Date.now()}.zip` });
    const task = await initChunkedUpload(client, fixture);
    const firstChunk = await uploadChunkRequest(client, task.uploadId, 0, fixture.chunks[0]);
    expect(firstChunk.status).toBe(200);
    const oldDir = join(server.tempRoot, task.uploadId);
    expect(existsSync(oldDir)).toBe(true);

    await executeSql(
      'UPDATE upload_tasks SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR) WHERE id = ?',
      [task.uploadId],
    );

    // 过期后进度/分片/合并/取消均拒绝为 410 / 1009
    await expectHttpError(
      client.get(`/uploads/${task.uploadId}/progress`),
      410,
      ErrorCode.TASK_EXPIRED,
    );
    await expectHttpError(
      uploadChunkRequest(client, task.uploadId, 1, fixture.chunks[1]),
      410,
      ErrorCode.TASK_EXPIRED,
    );
    await expectHttpError(
      mergeChunks(client, task.uploadId, fixture.contentHash),
      410,
      ErrorCode.TASK_EXPIRED,
    );
    await expectHttpError(
      client.post(`/uploads/${task.uploadId}/cancel`, { uploadId: task.uploadId }),
      410,
      ErrorCode.TASK_EXPIRED,
    );

    // 拒绝请求不改变数据
    expect((await taskRow(task.uploadId))?.status).toBe('UPLOADING');
    expect(await chunkCount(task.uploadId)).toBe(1);

    // 同一 file_key 重新初始化：懒回收旧任务（记录 + 临时目录），创建新任务
    const refreshed = await client.post<UploadInitResult>(
      '/uploads/init',
      buildInitPayload(fixture),
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.code).toBe(ErrorCode.SUCCESS);
    const newTask = refreshed.body.data;
    expect(newTask.uploadId).not.toBe(task.uploadId);
    expect(newTask.status).toBe('INIT');
    expect(newTask.uploadedChunkIndexes).toEqual([]);
    expect(await taskRow(task.uploadId)).toBeNull();
    expect(await chunkCount(task.uploadId)).toBe(0);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(join(server.tempRoot, newTask.uploadId))).toBe(true);

    const cancelled = await client.post(`/uploads/${newTask.uploadId}/cancel`, {
      uploadId: newTask.uploadId,
    });
    expect(cancelled.status).toBe(200);
    expect(existsSync(join(server.tempRoot, newTask.uploadId))).toBe(false);
  });

  it('磁盘空间不足：初始化预检/创建目录 ENOSPC/分片写入 ENOSPC 返回 1007 且无半截文件残留', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);
    const actor = { userId: owner.id, role: 'SUB_ADMIN' };

    // 1. 初始化可用空间预检不足：1007，不创建任务与临时目录
    const smallFixture = buildChunkedFixture('disk-init', { name: `disk-init-${Date.now()}.zip` });
    const tasksBefore = await countTasks(owner.id);
    const graphPreflight = createServiceGraph(server.storageRoot, server.tempRoot, {
      freeSpaceBytes: 1024,
    });
    try {
      await expectRejected(
        graphPreflight.initService.init(buildInitPayload(smallFixture), owner.id),
        507,
        ErrorCode.INSUFFICIENT_DISK_SPACE,
        '可用空间不足',
      );
    } finally {
      await graphPreflight.dispose();
    }
    expect(await countTasks(owner.id)).toBe(tasksBefore);
    const initTaskRows = await queryRows<{ c: number | string }>(
      'SELECT COUNT(*) AS c FROM upload_tasks WHERE uploader_id = ? AND file_key = ?',
      [owner.id, smallFixture.fileKey],
    );
    expect(Number(initTaskRows[0].c)).toBe(0);

    // 2. 创建临时目录 ENOSPC：1007，任务创建失败且目录被兜底清理
    const graphEnsureDir = createServiceGraph(server.storageRoot, server.tempRoot, {
      failEnsureDir: true,
    });
    try {
      await expectRejected(
        graphEnsureDir.initService.init(buildInitPayload(smallFixture), owner.id),
        507,
        ErrorCode.INSUFFICIENT_DISK_SPACE,
        '创建上传临时目录',
      );
    } finally {
      await graphEnsureDir.dispose();
    }
    expect(await countTasks(owner.id)).toBe(tasksBefore);

    // 3. 分片写入中途 ENOSPC：1007，半截 .part 被清理、不登记分片
    const fixture = buildChunkedFixture('disk-chunk', { name: `disk-chunk-${Date.now()}.zip` });
    const task = await initChunkedUpload(client, fixture);
    const taskDir = join(server.tempRoot, task.uploadId);
    const graphChunk = createServiceGraph(server.storageRoot, server.tempRoot, {
      failWriteAfterBytes: 1024,
    });
    try {
      await expectRejected(
        graphChunk.chunkService.handle(
          chunkRequest(fixture.chunks[0]),
          task.uploadId,
          0,
          fixture.chunkHashes[0],
          actor,
        ),
        507,
        ErrorCode.INSUFFICIENT_DISK_SPACE,
        '磁盘空间不足',
      );
    } finally {
      await graphChunk.dispose();
    }
    expect(await chunkCount(task.uploadId)).toBe(0);
    expect(readdirSync(taskDir)).toEqual([]);

    // 4. 分片预检可用空间不足：1007，不写盘不登记
    const graphChunkPreflight = createServiceGraph(server.storageRoot, server.tempRoot, {
      freeSpaceBytes: 1024,
    });
    try {
      await expectRejected(
        graphChunkPreflight.chunkService.handle(
          chunkRequest(fixture.chunks[0]),
          task.uploadId,
          0,
          fixture.chunkHashes[0],
          actor,
        ),
        507,
        ErrorCode.INSUFFICIENT_DISK_SPACE,
        '可用空间不足',
      );
    } finally {
      await graphChunkPreflight.dispose();
    }
    expect(await chunkCount(task.uploadId)).toBe(0);
    expect(readdirSync(taskDir)).toEqual([]);

    // 清理任务
    const cancelled = await client.post(`/uploads/${task.uploadId}/cancel`, {
      uploadId: task.uploadId,
    });
    expect(cancelled.status).toBe(200);
  });

  it('过期回收（启动巡检）：重启后回收过期任务与孤儿临时目录，保留未过期任务', async () => {
    const client = createTestClient(server);
    await client.loginAs(owner);

    // 过期任务：已上传 1 片（临时目录非空、有分片登记）
    const expiredFixture = buildChunkedFixture('expire-sweep', {
      name: `expire-sweep-${Date.now()}.zip`,
    });
    const expiredTask = await initChunkedUpload(client, expiredFixture);
    const uploadExpired = await uploadChunkRequest(
      client,
      expiredTask.uploadId,
      0,
      expiredFixture.chunks[0],
    );
    expect(uploadExpired.status).toBe(200);
    await executeSql(
      'UPDATE upload_tasks SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR) WHERE id = ?',
      [expiredTask.uploadId],
    );

    // 未过期任务：同样上传 1 片，重启后必须保留
    const liveFixture = buildChunkedFixture('expire-live', {
      name: `expire-live-${Date.now()}.zip`,
    });
    const liveTask = await initChunkedUpload(client, liveFixture);
    const uploadLive = await uploadChunkRequest(
      client,
      liveTask.uploadId,
      0,
      liveFixture.chunks[0],
    );
    expect(uploadLive.status).toBe(200);

    // 孤儿临时目录：无对应任务记录，重启巡检应回收
    const orphanDirId = '99999999-9999-4999-8999-999999999999';
    const orphanDir = join(server.tempRoot, orphanDirId);
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, '0'), Buffer.from('orphan chunk'));

    // 重启同一隔离目录触发启动过期巡检
    const oldRunRoot = server.runRoot;
    await server.stop({ keepRoot: true });
    try {
      server = await startTestServer({ runRoot: oldRunRoot });
    } catch (error) {
      rmSync(oldRunRoot, { recursive: true, force: true });
      throw error;
    }

    // 过期任务：记录删除、分片登记清空、临时目录清理
    expect(await taskRow(expiredTask.uploadId)).toBeNull();
    expect(await chunkCount(expiredTask.uploadId)).toBe(0);
    expect(existsSync(join(server.tempRoot, expiredTask.uploadId))).toBe(false);
    // 孤儿临时目录被回收
    expect(existsSync(orphanDir)).toBe(false);
    // 未过期任务：记录、分片登记与临时文件保留
    const liveRow = await taskRow(liveTask.uploadId);
    expect(liveRow?.status).toBe('UPLOADING');
    expect(await chunkCount(liveTask.uploadId)).toBe(1);
    expect(existsSync(join(server.tempRoot, liveTask.uploadId, '0'))).toBe(true);
    expect(readdirSync(server.tempRoot)).toEqual([liveTask.uploadId]);

    // 重启后未过期任务可继续上传剩余分片并合并成功
    const restartedClient = createTestClient(server);
    await restartedClient.loginAs(owner);
    for (let index = 1; index < liveFixture.chunks.length; index += 1) {
      const uploaded = await uploadChunkRequest(
        restartedClient,
        liveTask.uploadId,
        index,
        liveFixture.chunks[index],
      );
      expect(uploaded.status).toBe(200);
    }
    const merged = await mergeChunks(restartedClient, liveTask.uploadId, liveFixture.contentHash);
    expect(merged.status).toBe(200);
    expect(merged.body.code).toBe(ErrorCode.SUCCESS);
    expect(merged.body.data.sha256).toBe(liveFixture.contentHash);
    expect(readdirSync(server.tempRoot)).toEqual([]);

    // 合并完成后任务保留 COMPLETED 供重复合并幂等回放；这里核对状态后清理记录便于后续残留检查
    expect((await taskRow(liveTask.uploadId))?.status).toBe('COMPLETED');
    await executeSql('DELETE FROM upload_tasks WHERE id = ?', [liveTask.uploadId]);

    // 清理合并生成的资源
    const resourceId = merged.body.data.resource.id;
    await deleteResource(restartedClient, resourceId);
  });

  it('清理核对：测试账号无任务与分片残留，临时目录为空', async () => {
    const rows = await queryRows<{ c: number | string }>(
      'SELECT COUNT(*) AS c FROM upload_tasks WHERE uploader_id IN (?, ?)',
      [owner.id, other.id],
    );
    expect(Number(rows[0].c)).toBe(0);
    expect(readdirSync(server.tempRoot)).toEqual([]);
  });
});
