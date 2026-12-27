import { createHash, randomUUID } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCode, formatBytes, type UploadChunkResult } from '@arkiv/shared';
import type { Request } from 'express';
import { assertUploadTaskOwner, type OwnershipActor } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { mapDiskFullError } from '../../common/errors/disk-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
import { UploadTempPaths } from './upload-temp-paths';
import {
  UPLOAD_TASK_STATUS,
  assertChunkUploadAllowed,
  assertValidChunkIndex,
} from './upload-task-state';

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * FR-81 分片上传（T-5.5 / T-5.6 / §5.2 步骤 4 / §5.4）：
 * - 请求体为原始二进制流，经 pipeline 边收边算 SHA-256 边写 `<upload_id>/<index>.part-<token>`，
 *   校验通过后原子重命名为 `<upload_id>/<index>`，不整包入内存
 * - 校验归属、状态、索引范围、单片大小（末片允许小于 chunk_size）与分片摘要
 * - 重复/并发上传同一索引幂等成功，不覆盖已提交分片、不误删他人分片
 * - 任务状态推进与 upload_chunks 登记在同一 MySQL 事务内完成，依赖 (upload_id, chunk_index) 唯一约束；
 *   事务或写盘失败时回滚登记并删除本次分片文件
 */
@Injectable()
export class UploadChunkService {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactions: TransactionRunner,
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

    const token = randomUUID();
    const digest = createHash('sha256');
    let received = 0;
    let overflowed = false;
    // 超出预期大小后不再写盘/计入摘要，但继续排空请求体，避免中途销毁连接污染 keep-alive 复用；
    // 超过 2 倍预期才直接中断，防止恶意超大请求无限占用带宽。
    const maxDrainBytes = expectedSize * 2;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback): void {
        received += chunk.length;
        if (overflowed || received > expectedSize) {
          if (received > maxDrainBytes) {
            cb(AppError.invalidChunk('分片大小超过预期，请重新上传该分片'));
            return;
          }
          overflowed = true;
          cb();
          return;
        }
        digest.update(chunk);
        cb(null, chunk);
      },
    });

    let committed = false;
    try {
      const writable = await this.paths.openChunkPartForWrite(
        task.id,
        index,
        token,
        task.totalChunks,
      );
      await pipeline(request, counter, writable);
      if (overflowed || received !== expectedSize) {
        throw AppError.invalidChunk(
          `分片大小与预期不符（预期 ${expectedSize} 字节，实际 ${received} 字节）`,
        );
      }
      const actualHash = digest.digest('hex');
      if (actualHash !== hash) {
        throw AppError.chunkHashMismatch('分片校验失败，请重新上传该分片');
      }

      // 原子提交：并发同索引已有胜出分片时只清理自身 .part，绝不覆盖或误删已提交分片与登记
      committed = await this.paths.commitChunkPart(task.id, index, token, task.totalChunks);
      if (!committed) {
        return { uploadId: task.id, index, accepted: true };
      }
      await this.recordChunk(task.id, index, received, hash, relativePath, actor.userId);
      this.logger.info(
        { event: 'upload.chunk_received', uploadId: task.id, index, size: received, hash },
        'upload.chunk_received',
      );
      return { uploadId: task.id, index, accepted: true };
    } catch (err) {
      const orphan = committed
        ? this.paths.chunkPath(task.id, index, task.totalChunks)
        : this.paths.chunkPartPath(task.id, index, token, task.totalChunks);
      try {
        if (committed) await this.paths.deleteChunk(task.id, index, task.totalChunks);
        else await this.paths.deleteChunkPart(task.id, index, token, task.totalChunks);
      } catch (cleanupErr) {
        this.logger.error(
          {
            event: 'upload.cleanup_failed',
            uploadId: task.id,
            relativePath: orphan,
            reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          },
          'upload.cleanup_failed',
        );
      }
      const diskFull = mapDiskFullError(err, '服务器磁盘空间不足，分片写入失败，请清理磁盘后重试');
      this.logger.warn(
        {
          event: 'upload.chunk_rejected',
          uploadId: task.id,
          index,
          reason:
            diskFull?.exposeMessage ??
            (err instanceof AppError ? err.exposeMessage : 'chunk stream error'),
        },
        'upload.chunk_rejected',
      );
      if (diskFull) {
        this.logger.error(
          { event: 'upload.disk_full', stage: 'chunk', uploadId: task.id, index },
          'upload.disk_full',
        );
        throw diskFull;
      }
      throw err;
    }
  }

  /** 事务内推进任务状态并登记分片，依赖 (upload_id, chunk_index) 唯一约束防重复 */
  private async recordChunk(
    uploadId: string,
    index: number,
    size: number,
    hash: string,
    relativePath: string,
    uploaderId: string,
  ): Promise<void> {
    try {
      await this.transactions.run(async (tx) => {
        await tx.uploadTask.updateMany({
          where: { id: uploadId, uploaderId, status: UPLOAD_TASK_STATUS.INIT },
          data: { status: UPLOAD_TASK_STATUS.UPLOADING },
        });
        await tx.uploadChunk.upsert({
          where: { uploadId_chunkIndex: { uploadId, chunkIndex: index } },
          create: { uploadId, chunkIndex: index, size, hash, relativePath },
          update: { size, hash, relativePath },
        });
      });
    } catch (err) {
      // 并发同索引插入命中唯一约束时，已有相同摘要登记即视为幂等成功
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.database.client.uploadChunk.findUnique({
          where: { uploadId_chunkIndex: { uploadId, chunkIndex: index } },
        });
        if (winner && winner.hash === hash) return;
      }
      throw err;
    }
  }

  /**
   * 已登记分片复用判定（§5.3 摘要不符/大小异常不污染已收数据）：
   * - 磁盘文件缺失或大小异常时，清理失效登记以便重收
   * - 磁盘文件完好但请求摘要与已收摘要不符时，拒绝并保留已收分片，绝不覆盖或删除
   * - 磁盘文件与摘要均一致时幂等确认成功
   */
  private async tryReuseExistingChunk(
    uploadId: string,
    index: number,
    totalChunks: number,
    expectedSize: number,
    recordedHash: string,
    requestHash: string,
    chunkRowId: string,
  ): Promise<boolean> {
    let info;
    try {
      info = await this.paths.statChunk(uploadId, index, totalChunks);
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
        await this.database.client.uploadChunk.delete({ where: { id: chunkRowId } });
        return false;
      }
      throw err;
    }
    if (!info.isFile || info.size !== expectedSize) {
      await this.paths.deleteChunk(uploadId, index, totalChunks);
      await this.database.client.uploadChunk.delete({ where: { id: chunkRowId } });
      return false;
    }
    if (recordedHash !== requestHash) {
      throw AppError.chunkHashMismatch('分片校验失败，请重新上传该分片');
    }
    return true;
  }

  private parseIndex(raw: unknown): number {
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
    return Number.NaN;
  }
}
