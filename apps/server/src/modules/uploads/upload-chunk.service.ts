import { createHash } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Injectable } from '@nestjs/common';
import { ErrorCode, formatBytes, type UploadChunkResult } from '@arkiv/shared';
import type { Request } from 'express';
import { assertUploadTaskOwner, type OwnershipActor } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { UploadTempPaths } from './upload-temp-paths';
import { assertChunkUploadAllowed, assertValidChunkIndex } from './upload-task-state';

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * FR-81 分片上传（T-5.5 / §5.2 步骤 4 / §5.4）：
 * - 请求体为原始二进制流，经 pipeline 边收边算 SHA-256 边写临时分片，不整包入内存
 * - 校验归属、状态、索引范围、单片大小（末片允许小于 chunk_size）与分片摘要
 * - 重复上传同一索引且磁盘文件完好时幂等成功；写盘失败或校验失败删除残留分片
 * - 分片存储路径由 UploadTempPaths 依 upload_id + index 生成，不接受客户端路径
 */
@Injectable()
export class UploadChunkService {
  constructor(
    private readonly database: DatabaseService,
    private readonly paths: UploadTempPaths,
    private readonly logger: AppLoggerService,
  ) {}

  async handle(
    request: Request,
    uploadId: string,
    indexRaw: unknown,
    hashRaw: unknown,
    actor: OwnershipActor,
  ): Promise<UploadChunkResult> {
    const contentType = String(request.headers['content-type'] ?? '')
      .split(';')[0]
      .toLowerCase();
    if (contentType === 'application/json' || contentType === 'application/x-www-form-urlencoded') {
      throw AppError.badRequest('分片请求体应为原始二进制流');
    }

    // 与进度接口一致：限定本人查询，他人与不存在统一 403，不泄露任务是否存在
    const task = await this.database.client.uploadTask.findFirst({
      where: { id: uploadId, uploaderId: actor.userId },
    });
    if (!task) throw AppError.forbidden();
    assertUploadTaskOwner(actor, task.uploaderId);
    assertChunkUploadAllowed(task.status, task.expiresAt);

    const index = assertValidChunkIndex(this.parseIndex(indexRaw), task.totalChunks);
    if (typeof hashRaw !== 'string' || !SHA256_HEX.test(hashRaw)) {
      throw AppError.badRequest('分片摘要格式不合法');
    }
    const hash = hashRaw.toLowerCase();

    const totalSize = Number(task.size);
    const expectedSize =
      index === task.totalChunks - 1
        ? totalSize - (task.totalChunks - 1) * task.chunkSize
        : task.chunkSize;
    if (!Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > task.chunkSize) {
      throw AppError.invalidChunk('分片大小规则异常，请重新初始化上传任务');
    }
    if ((await this.paths.minFreeSpace()) < expectedSize) {
      throw AppError.insufficientDiskSpace(
        `服务器可用空间不足（需要 ${formatBytes(expectedSize)}），请清理磁盘后重试`,
      );
    }

    const relativePath = this.paths.chunkPath(task.id, index, task.totalChunks);
    const existing = await this.database.client.uploadChunk.findUnique({
      where: { uploadId_chunkIndex: { uploadId: task.id, chunkIndex: index } },
    });
    if (existing) {
      const reusable = await this.tryReuseExistingChunk(
        task.id,
        index,
        task.totalChunks,
        expectedSize,
        existing.hash,
        hash,
        existing.id,
      );
      if (reusable) {
        return { uploadId: task.id, index, accepted: true };
      }
    }

    const digest = createHash('sha256');
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback): void {
        received += chunk.length;
        if (received > expectedSize) {
          cb(AppError.invalidChunk('分片大小超过预期，请重新上传该分片'));
          return;
        }
        digest.update(chunk);
        cb(null, chunk);
      },
    });

    try {
      const writable = await this.paths.openChunkForWrite(task.id, index, task.totalChunks);
      await pipeline(request, counter, writable);
      if (received !== expectedSize) {
        throw AppError.invalidChunk(
          `分片大小与预期不符（预期 ${expectedSize} 字节，实际 ${received} 字节）`,
        );
      }
      const actualHash = digest.digest('hex');
      if (actualHash !== hash) {
        throw AppError.chunkHashMismatch('分片校验失败，请重新上传该分片');
      }

      // 首次写片时将 INIT 推进到 UPLOADING（状态机允许的唯一写入态）
      await this.database.client.uploadTask.updateMany({
        where: { id: task.id, uploaderId: actor.userId, status: 'INIT' },
        data: { status: 'UPLOADING' },
      });
      await this.database.client.uploadChunk.upsert({
        where: { uploadId_chunkIndex: { uploadId: task.id, chunkIndex: index } },
        create: {
          uploadId: task.id,
          chunkIndex: index,
          size: received,
          hash,
          relativePath,
        },
        update: { size: received, hash, relativePath },
      });
      this.logger.info(
        { event: 'upload.chunk_received', uploadId: task.id, index, size: received, hash },
        'upload.chunk_received',
      );
      return { uploadId: task.id, index, accepted: true };
    } catch (err) {
      try {
        await this.paths.deleteChunk(task.id, index, task.totalChunks);
      } catch (cleanupErr) {
        this.logger.error(
          {
            event: 'upload.cleanup_failed',
            uploadId: task.id,
            relativePath,
            reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          },
          'upload.cleanup_failed',
        );
      }
      this.logger.warn(
        {
          event: 'upload.chunk_rejected',
          uploadId: task.id,
          index,
          reason: err instanceof AppError ? err.exposeMessage : 'chunk stream error',
        },
        'upload.chunk_rejected',
      );
      throw err;
    }
  }

  /** 已登记且磁盘文件完好时直接确认成功；否则清理旧文件与登记以便重收 */
  private async tryReuseExistingChunk(
    uploadId: string,
    index: number,
    totalChunks: number,
    expectedSize: number,
    recordedHash: string,
    requestHash: string,
    chunkRowId: string,
  ): Promise<boolean> {
    try {
      const info = await this.paths.statChunk(uploadId, index, totalChunks);
      if (info.isFile && info.size === expectedSize && recordedHash === requestHash) {
        return true;
      }
      await this.paths.deleteChunk(uploadId, index, totalChunks);
      await this.database.client.uploadChunk.delete({ where: { id: chunkRowId } });
      return false;
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
        await this.database.client.uploadChunk.delete({ where: { id: chunkRowId } });
        return false;
      }
      throw err;
    }
  }

  private parseIndex(raw: unknown): number {
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
    return Number.NaN;
  }
}
