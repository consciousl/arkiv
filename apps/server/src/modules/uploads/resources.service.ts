import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DirectUploadResult } from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';
import type { DirectUploadPayload } from './direct-upload.service';
import { FileIdentityService } from './file-identity.service';

interface ResourceRow {
  id: string;
  originalName: string;
  extension: string;
  mime: string;
  size: bigint;
  contentHash: string;
  fileKey: string;
  storedName: string;
  remark: string | null;
  uploaderId: string;
  createdAt: Date;
}

/**
 * 资源元信息落库与秒传（T-4.4 / T-4.5 / FR-15 / FR-16 / FR-18 / Q2）：
 * - 记录原始文件名、大小、类型、上传者、上传时间、备注、相对存储路径、整体摘要与 file_key
 * - 内部名由服务端 UUID 生成，允许同名共存、不覆盖；group_id 预留不启用
 * - 秒传仅命中「同一上传者 + 同一 file_key」，不泄露他人资源；关闭时按冲突拒绝
 * - 落库失败或冲突时删除已落盘文件，杜绝「有文件无记录」
 */
@Injectable()
export class ResourcesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly files: FileIdentityService,
    private readonly config: AppConfigService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly logger: AppLoggerService,
  ) {}

  async createFromDirectUpload(
    payload: DirectUploadPayload,
    uploaderId: string,
  ): Promise<DirectUploadResult> {
    const fileKey = this.files.computeFileKey({
      name: payload.originalName,
      size: payload.size,
      lastModified: payload.lastModified,
      contentHash: payload.sha256,
    });

    const toResult = (row: ResourceRow, instantUpload: boolean): DirectUploadResult =>
      ResourcesService.toDirectUploadResult(row, instantUpload);

    // 秒传：仅复用当前上传者自己的资源，避免跨用户泄露文件元信息
    if (this.config.upload.instantUploadEnabled) {
      const existing = await this.database.client.resource.findFirst({
        where: { fileKey, uploaderId },
      });
      if (existing) {
        await this.cleanupFailedUpload(payload.relativePath);
        this.logger.info(
          { event: 'upload.instant_hit', uploaderId, fileKey },
          'upload.instant_hit',
        );
        return toResult(existing, true);
      }
    }

    try {
      const created = await this.database.client.resource.create({
        data: {
          originalName: payload.originalName,
          storedName: payload.storedName,
          relativePath: payload.relativePath,
          size: BigInt(payload.size),
          mime: payload.mime,
          extension: payload.extension,
          fileKey,
          contentHash: payload.sha256,
          remark: payload.remark || null,
          uploaderId,
        },
      });
      return toResult(created, false);
    } catch (err) {
      await this.cleanupFailedUpload(payload.relativePath);
      this.logger.warn(
        {
          event: 'resource.create_failed',
          uploaderId,
          originalName: payload.originalName,
          reason: err instanceof Error ? err.message : String(err),
        },
        'resource.create_failed',
      );
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // 并发重复上传：若秒传开启且同上传者已有胜出记录，返回秒传结果
        if (this.config.upload.instantUploadEnabled) {
          const winner = await this.database.client.resource.findFirst({
            where: { fileKey, uploaderId },
          });
          if (winner) return toResult(winner, true);
        }
        throw AppError.conflict('相同文件已存在，无需重复上传');
      }
      throw err;
    }
  }

  /** 资源行 → 对外 DTO（直传与分片秒传共用，不暴露磁盘相对路径） */
  static toDirectUploadResult(row: ResourceRow, instantUpload: boolean): DirectUploadResult {
    return {
      id: row.id,
      originalName: row.originalName,
      extension: row.extension,
      mime: row.mime,
      size: Number(row.size),
      sha256: row.contentHash,
      fileKey: row.fileKey,
      storedName: row.storedName,
      remark: row.remark ?? '',
      uploaderId: row.uploaderId,
      createdAt: row.createdAt.toISOString(),
      instantUpload,
    };
  }

  /** 上传链路任一环节失败后删除已落盘文件；清理失败记结构化错误日志，便于巡检孤儿文件 */
  async cleanupFailedUpload(relativePath: string): Promise<void> {
    try {
      await this.storage.delete(relativePath);
    } catch (err) {
      this.logger.error(
        {
          event: 'upload.cleanup_failed',
          relativePath,
          reason: err instanceof Error ? err.message : String(err),
        },
        'upload.cleanup_failed',
      );
    }
  }
}
