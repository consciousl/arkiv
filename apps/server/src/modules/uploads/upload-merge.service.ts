import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  formatBytes,
  type DirectUploadResult,
  type UploadMergeRequest,
  type UploadMergeResult,
} from '@arkiv/shared';
import { Prisma, type UploadTask } from '@prisma/client';
import { assertUploadTaskOwner, type OwnershipActor } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { FileIdentityService } from './file-identity.service';
import { ResourcesService } from './resources.service';
import { UploadTempPaths } from './upload-temp-paths';
import { UPLOAD_TASK_STATUS, assertMergeAllowed, assertValidUploadId } from './upload-task-state';

const SHA256_HEX = /^[0-9a-f]{64}$/;

function formatMissingIndexes(indexes: number[]): string {
  const shown = indexes.slice(0, 20).join('、');
  return indexes.length > 20 ? `${shown} 等 ${indexes.length} 片` : shown;
}

/**
 * FR-83 合并接口（T-5.7 / T-5.8 / §5.2 步骤 6 / §5.4 合并约束）：
 * - 校验归属、状态与过期时间；他人与不存在统一 403，不泄露任务是否存在
 * - 检查 0..totalChunks-1 全部到齐（DB 登记 + 磁盘文件存在且大小匹配），缺失时返回精确索引列表
 * - 通过 `UPLOADING -> MERGING` + `lock_at` 条件更新抢合并锁，并发重复合并仅一次生效
 * - 按索引顺序用 `stream.pipeline` 串行拼接，单流背压，常驻内存与文件大小无关
 * - 校验拼接字节数、整体摘要与 file_key 一致；不符时不产生资源记录与最终文件
 * - 同一 MySQL 事务内写 `resources`、删 `upload_chunks`、置 `COMPLETED` 并清 `lock_at`；
 *   事务提交成功后清理临时分片目录并写 UPLOAD_COMPLETE 操作日志
 * - 任一失败删除半截最终文件并释放锁回退 UPLOADING，任务保持可重试
 */
@Injectable()
export class UploadMergeService {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactions: TransactionRunner,
    private readonly paths: UploadTempPaths,
    private readonly identity: FileIdentityService,
    private readonly audit: AuditService,
    private readonly logger: AppLoggerService,
  ) {}

  async handle(
    uploadIdRaw: unknown,
    rawBody: unknown,
    actor: OwnershipActor,
    ip?: string,
    actorUsername?: string,
  ): Promise<UploadMergeResult> {
    const uploadId = assertValidUploadId(uploadIdRaw);
    UploadTempPaths.assertNoClientPathFields(rawBody);
    const body = (rawBody ?? {}) as Partial<UploadMergeRequest>;
    if (body.uploadId !== undefined && body.uploadId !== uploadId) {
      throw AppError.badRequest('上传任务标识与路径不一致');
    }
    if (typeof body.fileHash !== 'string' || !SHA256_HEX.test(body.fileHash)) {
      throw AppError.badRequest('整体摘要格式不合法');
    }
    const remark = body.remark === undefined ? '' : body.remark;
    if (typeof remark !== 'string' || remark.length > 500) {
      throw AppError.badRequest('备注不合法或超出 500 字');
    }
    const fileHash = body.fileHash.toLowerCase();

    // 1. 归属与状态校验（他人与不存在统一 403）
    const task = await this.database.client.uploadTask.findFirst({
      where: { id: uploadId, uploaderId: actor.userId },
    });
    if (!task) throw AppError.forbidden();
    assertUploadTaskOwner(actor, task.uploaderId);
    // 幂等：已完成任务的重复合并请求返回同一资源，不重复写库或覆盖文件（T-7.5 / FR-83）
    if (task.status === UPLOAD_TASK_STATUS.COMPLETED) {
      return this.replayCompletedMerge(task, fileHash);
    }
    assertMergeAllowed(task.status, task.expiresAt);

    // 2. 最终文件路径必须由服务端规则生成，避免数据库登记被篡改
    this.paths.assertExpectedFinalPath(task.relativeTargetPath);
    this.paths.taskDir(task.id);

    // 3. 全部分片到齐检查（数据库登记 + 磁盘实际存在且大小匹配）
    const missing = await this.findMissingChunks(task);
    if (missing.length > 0) {
      this.logger.warn(
        {
          event: 'upload.merge_chunks_missing',
          uploadId: task.id,
          missingChunkIndexes: missing,
        },
        'upload.merge_chunks_missing',
      );
      throw AppError.chunkMissing(
        `分片未上传完整，缺失分片索引：${formatMissingIndexes(missing)}，请补传后重试合并`,
        { missingChunkIndexes: missing },
      );
    }

    // 4. 磁盘空间预检，避免写入中途 ENOSPC 留下半截最终文件
    if ((await this.paths.finalFreeSpace()) < Number(task.size)) {
      throw AppError.insufficientDiskSpace(
        `服务器可用空间不足（合并需要 ${formatBytes(Number(task.size))}），请清理磁盘后重试`,
      );
    }

    // 5. 抢合并锁：状态 UPLOADING -> MERGING 且 lock_at 为空，受影响行数 1 才视为成功
    const locked = await this.acquireMergeLock(task, fileHash, remark);
    if (!locked) {
      this.logger.warn(
        { event: 'upload.merge_lock_conflict', uploadId: task.id },
        'upload.merge_lock_conflict',
      );
      throw AppError.taskConflict('该上传任务正在合并中，请勿重复提交');
    }

    const startedAt = Date.now();
    try {
      const streamed = await this.concatenateChunks(task);
      this.assertContentMatchesFileKey(task, fileHash, streamed);

      const resource = await this.commitTask(task, streamed, remark);
      await this.cleanupTaskDir(task.id);
      await this.audit.record({
        action: AUDIT_ACTIONS.UPLOAD_COMPLETE,
        userId: task.uploaderId,
        actor: actorUsername,
        resourceName: resource.originalName,
        ip,
        result: 'SUCCESS',
        detail: `上传完成（${formatBytes(resource.size)}，分片合并）`,
      });
      this.logger.info(
        {
          event: 'upload.merge_completed',
          uploadId: task.id,
          resourceId: resource.id,
          size: streamed.size,
          sha256: streamed.sha256,
          durationMs: Date.now() - startedAt,
        },
        'upload.merge_completed',
      );
      return { uploadId: task.id, size: streamed.size, sha256: streamed.sha256, resource };
    } catch (err) {
      await this.cleanupFailedMerge(task, err);
      throw err;
    }
  }

  /**
   * 已完成任务的重复合并（T-7.5 / FR-83）：返回同一资源详情，不重复写库或覆盖文件；
   * 摘要与已合并文件不一致或资源已不存在时按状态冲突拒绝。
   */
  private async replayCompletedMerge(
    task: UploadTask,
    fileHash: string,
  ): Promise<UploadMergeResult> {
    const resource = await this.database.client.resource.findFirst({
      where: { uploaderId: task.uploaderId, fileKey: task.fileKey },
    });
    if (!resource || resource.contentHash !== fileHash) {
      throw AppError.taskConflict('上传任务已完成，请勿重复提交合并');
    }
    this.logger.info(
      { event: 'upload.merge_idempotent_hit', uploadId: task.id, resourceId: resource.id },
      'upload.merge_idempotent_hit',
    );
    return {
      uploadId: task.id,
      size: Number(resource.size),
      sha256: resource.contentHash,
      resource: ResourcesService.toDirectUploadResult(resource, false),
    };
  }

  /** 逐片核对数据库登记与磁盘文件大小，返回缺失索引（0..totalChunks-1） */
  private async findMissingChunks(task: UploadTask): Promise<number[]> {
    const rows = await this.database.client.uploadChunk.findMany({
      where: { uploadId: task.id },
    });
    const byIndex = new Map(rows.map((row) => [row.chunkIndex, row]));
    const totalSize = Number(task.size);
    const missing: number[] = [];

    for (let index = 0; index < task.totalChunks; index += 1) {
      const expectedSize =
        index === task.totalChunks - 1
          ? totalSize - (task.totalChunks - 1) * task.chunkSize
          : task.chunkSize;
      if (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > task.chunkSize) {
        throw AppError.invalidChunk('分片大小规则异常，请重新初始化上传任务');
      }
      const row = byIndex.get(index);
      if (!row) {
        missing.push(index);
        continue;
      }
      let valid = false;
      try {
        this.paths.assertExpectedChunkPath(task.id, index, row.relativePath);
        const info = await this.paths.statChunk(task.id, index, task.totalChunks);
        valid = info.isFile && info.size === expectedSize;
      } catch (err) {
        if (
          err instanceof AppError &&
          (err.code === ErrorCode.NOT_FOUND || err.code === ErrorCode.INVALID_CHUNK)
        ) {
          // 与进度查询一致：磁盘分片不存在或登记路径被篡改时清理失效登记
          await this.database.client.uploadChunk.delete({ where: { id: row.id } });
        } else {
          throw err;
        }
      }
      if (!valid) missing.push(index);
    }
    return missing;
  }

  private async acquireMergeLock(
    task: UploadTask,
    fileHash: string,
    remark: string,
  ): Promise<boolean> {
    const result = await this.database.client.uploadTask.updateMany({
      where: {
        id: task.id,
        uploaderId: task.uploaderId,
        status: UPLOAD_TASK_STATUS.UPLOADING,
        lockAt: null,
        expiresAt: { gt: new Date() },
      },
      data: {
        status: UPLOAD_TASK_STATUS.MERGING,
        lockAt: new Date(),
        contentHash: fileHash,
        remark,
      },
    });
    return result.count === 1;
  }

  /** 按 0..totalChunks-1 惰性打开单个分片流，pipeline 背压保证同时仅一个分片在途 */
  private async *iterateChunks(task: UploadTask): AsyncGenerator<Buffer> {
    for (let index = 0; index < task.totalChunks; index += 1) {
      const stream = await this.paths.openChunkForRead(task.id, index, task.totalChunks);
      try {
        for await (const piece of stream) {
          yield Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
        }
      } finally {
        stream.destroy();
      }
    }
  }

  private async concatenateChunks(task: UploadTask): Promise<{ size: number; sha256: string }> {
    const digest = createHash('sha256');
    let written = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback): void {
        written += chunk.length;
        digest.update(chunk);
        cb(null, chunk);
      },
    });
    const source = Readable.from(this.iterateChunks(task), {
      objectMode: true,
      highWaterMark: 1,
    });
    const writable = await this.paths.openFinalForWrite(task.relativeTargetPath);
    await pipeline(source, counter, writable);
    return { size: written, sha256: digest.digest('hex') };
  }

  /** 校验流式计算的整体摘要与 file_key（§2 算法）完全吻合，不符则拒绝落库并删除最终文件 */
  private assertContentMatchesFileKey(
    task: UploadTask,
    fileHash: string,
    streamed: { size: number; sha256: string },
  ): void {
    if (streamed.size !== Number(task.size) || streamed.sha256 !== fileHash) {
      throw AppError.chunkHashMismatch('合并文件整体摘要与提交摘要不符，请重新上传');
    }
    const expectedFileKey = this.identity.computeFileKey({
      name: task.originalName,
      size: Number(task.size),
      lastModified: Number(task.lastModified),
      contentHash: streamed.sha256,
    });
    if (expectedFileKey !== task.fileKey) {
      this.logger.warn(
        { event: 'upload.merge_file_key_mismatch', uploadId: task.id },
        'upload.merge_file_key_mismatch',
      );
      throw AppError.chunkHashMismatch('合并文件内容与上传标识不符，请重新上传');
    }
  }

  /** 同一事务内写 resources、删 upload_chunks、置 COMPLETED 并清锁 */
  private async commitTask(
    task: UploadTask,
    streamed: { size: number; sha256: string },
    remark: string,
  ): Promise<DirectUploadResult> {
    const storedName = task.relativeTargetPath;
    const extension = extname(storedName).toLowerCase();
    try {
      return await this.transactions.run(async (tx) => {
        const created = await tx.resource.create({
          data: {
            originalName: task.originalName,
            storedName,
            relativePath: storedName,
            size: BigInt(streamed.size),
            mime: task.mime,
            extension,
            fileKey: task.fileKey,
            contentHash: streamed.sha256,
            remark: remark || null,
            uploaderId: task.uploaderId,
          },
        });
        await tx.uploadChunk.deleteMany({ where: { uploadId: task.id } });
        const released = await tx.uploadTask.updateMany({
          where: {
            id: task.id,
            uploaderId: task.uploaderId,
            status: UPLOAD_TASK_STATUS.MERGING,
            lockAt: { not: null },
          },
          data: { status: UPLOAD_TASK_STATUS.COMPLETED, lockAt: null },
        });
        if (released.count !== 1) {
          throw AppError.taskConflict('上传任务状态发生变化，请重新发起合并');
        }
        return ResourcesService.toDirectUploadResult(created, false);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw AppError.conflict('相同文件已存在，无需重复合并');
      }
      throw err;
    }
  }

  /** 事务提交成功后清理临时分片目录；清理失败记日志，不影响已提交的资源 */
  private async cleanupTaskDir(uploadId: string): Promise<void> {
    try {
      await this.paths.removeTaskDir(uploadId);
    } catch (err) {
      this.logger.error(
        {
          event: 'upload.cleanup_failed',
          uploadId,
          relativePath: this.paths.taskDir(uploadId),
          reason: err instanceof Error ? err.message : String(err),
        },
        'upload.cleanup_failed',
      );
    }
  }

  /** 合并失败：删除半截最终文件，释放锁并回退 UPLOADING 保持任务可重试 */
  private async cleanupFailedMerge(task: UploadTask, err: unknown): Promise<void> {
    try {
      await this.paths.deleteFinal(task.relativeTargetPath);
    } catch (cleanupErr) {
      this.logger.error(
        {
          event: 'upload.cleanup_failed',
          uploadId: task.id,
          reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        },
        'upload.cleanup_failed',
      );
    }
    try {
      await this.transactions.run(async (tx) => {
        await tx.uploadTask.updateMany({
          where: {
            id: task.id,
            uploaderId: task.uploaderId,
            status: UPLOAD_TASK_STATUS.MERGING,
            lockAt: { not: null },
          },
          data: { status: UPLOAD_TASK_STATUS.UPLOADING, lockAt: null },
        });
      });
    } catch (releaseErr) {
      this.logger.error(
        {
          event: 'upload.merge_lock_release_failed',
          uploadId: task.id,
          reason: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
        },
        'upload.merge_lock_release_failed',
      );
    }
    this.logger.warn(
      {
        event: 'upload.merge_failed',
        uploadId: task.id,
        reason: err instanceof AppError ? err.exposeMessage : 'merge stream error',
      },
      'upload.merge_failed',
    );
  }
}
