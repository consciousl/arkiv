import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DirectUploadResult } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';
import type { DirectUploadPayload } from './direct-upload.service';
import { FileIdentityService } from './file-identity.service';

/**
 * 资源元信息落库（T-4.4 / FR-15 / FR-16 / Q2）：
 * - 原始文件名、大小、类型、上传者、上传时间、备注、相对存储路径、整体摘要与 file_key
 * - 内部名由服务端 UUID 生成，允许同名共存、不覆盖
 * - group_id 预留字段本版不启用
 * - 落库失败（含 file_key 唯一冲突）时删除已落盘文件，杜绝「有文件无记录」
 */
@Injectable()
export class ResourcesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly files: FileIdentityService,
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
      return {
        id: created.id,
        originalName: created.originalName,
        extension: created.extension,
        mime: created.mime,
        size: Number(created.size),
        sha256: created.contentHash,
        fileKey: created.fileKey,
        storedName: created.storedName,
        remark: created.remark ?? '',
        uploaderId: created.uploaderId,
        createdAt: created.createdAt.toISOString(),
      };
    } catch (err) {
      await this.storage.delete(payload.relativePath).catch(() => {});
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
        throw AppError.conflict('相同文件已存在，无需重复上传');
      }
      throw err;
    }
  }
}
