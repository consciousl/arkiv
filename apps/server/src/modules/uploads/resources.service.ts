import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCode, type DirectUploadResult } from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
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
  relativePath: string;
  remark: string | null;
  uploaderId: string;
  createdAt: Date;
}

export interface InstantUploadMeta {
  uploaderId: string;
  originalName: string;
  remark?: string;
  /** 可选校验：已知整体摘要/大小时必须与命中的正常资源一致 */
  contentHash?: string;
  size?: number;
}

export interface InstantUploadHit {
  resource: ResourceRow;
  /** true 表示本次新建了一条共享物理文件的引用元数据行 */
  referenceCreated: boolean;
  /** 被引用的源资源 ID（本人命中时与 resource.id 相同） */
  sourceResourceId: string;
}

/**
 * 资源元信息落库与秒传（T-4.4 / T-4.5 / T-7.10 / FR-15 / FR-16 / FR-18 / FR-85 / Q2）：
 * - 记录原始文件名、大小、类型、上传者、上传时间、备注、相对存储路径、整体摘要与 file_key
 * - 内部名由服务端 UUID 生成，允许同名共存、不覆盖；group_id 预留不启用
 * - 秒传按 file_key 命中已有**正常**资源（物理文件存在且大小一致），跳过全部传输；
 *   本人已有记录直接复用，其他上传者命中时生成独立元数据行共享同一物理文件（`uploader_id + file_key` 唯一）
 * - 删除策略：仅当没有任何 `resources` 行再引用同一物理文件时才删除磁盘文件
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
    private readonly transactions: TransactionRunner,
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

    // 秒传：命中已有正常资源时跳过落库，删除本次新落盘文件（可复用源物理文件或新建引用行）
    if (this.config.upload.instantUploadEnabled) {
      const hit = await this.resolveInstantUpload(fileKey, {
        uploaderId,
        originalName: payload.originalName,
        remark: payload.remark,
        contentHash: payload.sha256,
        size: payload.size,
      });
      if (hit) {
        await this.cleanupFailedUpload(payload.relativePath);
        this.logger.info(
          {
            event: 'upload.instant_hit',
            uploaderId,
            fileKey,
            resourceId: hit.resource.id,
            sourceResourceId: hit.sourceResourceId,
            referenceCreated: hit.referenceCreated,
          },
          'upload.instant_hit',
        );
        return toResult(hit.resource, true);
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
        // 并发重复上传：秒传开启且本人已有可用记录时返回秒传结果，否则按冲突拒绝
        if (this.config.upload.instantUploadEnabled) {
          const winner = await this.database.client.resource.findFirst({
            where: { fileKey, uploaderId },
          });
          if (winner && (await this.isUsableResource(winner))) {
            return toResult(winner, true);
          }
        }
        throw AppError.conflict('相同文件已存在，无需重复上传');
      }
      throw err;
    }
  }

  /**
   * 秒传判定与引用落库（初始化与直传共用）：
   * - 仅接受物理文件存在且大小与登记一致的「正常」资源；
   * - 本人已有资源直接复用（不新建行）；其他上传者命中时新建独立元数据行共享物理文件；
   * - 无可用命中返回 null，由调用方走正常上传流程。
   */
  async resolveInstantUpload(
    fileKey: string,
    meta: InstantUploadMeta,
  ): Promise<InstantUploadHit | null> {
    const candidates = await this.database.client.resource.findMany({
      where: { fileKey },
      orderBy: { createdAt: 'asc' },
    });
    if (candidates.length === 0) return null;

    const own = candidates.find((row) => row.uploaderId === meta.uploaderId);
    if (own) {
      if (!(await this.isUsableResource(own))) return null;
      return { resource: own, referenceCreated: false, sourceResourceId: own.id };
    }

    for (const candidate of candidates) {
      if (meta.contentHash && candidate.contentHash !== meta.contentHash) continue;
      if (meta.size !== undefined && Number(candidate.size) !== meta.size) continue;
      if (!(await this.isUsableResource(candidate))) continue;
      const created = await this.createInstantReference(candidate, meta);
      return {
        resource: created.row,
        referenceCreated: created.created,
        sourceResourceId: candidate.id,
      };
    }
    return null;
  }

  /** 秒传命中正常资源判定：物理文件可 stat 且大小与元数据一致（排除已丢失/异常文件） */
  private async isUsableResource(row: ResourceRow): Promise<boolean> {
    try {
      const info = await this.storage.stat(row.relativePath);
      return info.isFile && info.size === Number(row.size) && info.size > 0;
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) return false;
      this.logger.warn(
        {
          event: 'upload.instant_candidate_unusable',
          resourceId: row.id,
          relativePath: row.relativePath,
          reason: err instanceof Error ? err.message : String(err),
        },
        'upload.instant_candidate_unusable',
      );
      return false;
    }
  }

  /** 为命中源资源的上传者创建独立元数据行（共享 stored_name / relative_path），幂等处理并发 P2002 */
  private async createInstantReference(
    source: ResourceRow,
    meta: InstantUploadMeta,
  ): Promise<{ row: ResourceRow; created: boolean }> {
    const existing = await this.database.client.resource.findFirst({
      where: { uploaderId: meta.uploaderId, fileKey: source.fileKey },
    });
    if (existing) return { row: existing, created: false };

    const remark = (meta.remark ?? '').trim().slice(0, 500);
    try {
      const created = await this.database.client.resource.create({
        data: {
          originalName: meta.originalName,
          storedName: source.storedName,
          relativePath: source.relativePath,
          size: source.size,
          mime: source.mime,
          extension: source.extension,
          fileKey: source.fileKey,
          contentHash: source.contentHash,
          remark: remark || null,
          uploaderId: meta.uploaderId,
        },
      });
      this.logger.info(
        {
          event: 'upload.instant_reference_created',
          uploaderId: meta.uploaderId,
          resourceId: created.id,
          sourceResourceId: source.id,
          fileKey: source.fileKey,
          storedName: source.storedName,
        },
        'upload.instant_reference_created',
      );
      return { row: created, created: true };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.database.client.resource.findFirst({
          where: { uploaderId: meta.uploaderId, fileKey: source.fileKey },
        });
        if (winner) return { row: winner, created: false };
      }
      throw err;
    }
  }

  /**
   * 按引用计数删除资源记录（T-7.10 删除策略 / T-11.2 复用）：
   * 事务内删除记录并统计同一物理文件的剩余引用数；仅当无其他任何 `resources` 行引用时才删除磁盘文件。
   * 文件删除失败记结构化日志，由后续启动巡检补偿（T-11.2）。
   */
  async removeResourceById(
    resourceId: string,
  ): Promise<{ deleted: boolean; fileDeleted: boolean }> {
    const outcome = await this.transactions.run(async (tx) => {
      const row = await tx.resource.findUnique({ where: { id: resourceId } });
      if (!row) return { deleted: false, fileDeleted: false, relativePath: null, remaining: 0 };
      await tx.resource.delete({ where: { id: resourceId } });
      const remaining = await tx.resource.count({
        where: { id: { not: resourceId }, relativePath: row.relativePath },
      });
      return {
        deleted: true,
        fileDeleted: remaining === 0,
        relativePath: row.relativePath,
        remaining,
      };
    });
    if (!outcome.deleted || !outcome.relativePath) {
      return { deleted: outcome.deleted, fileDeleted: false };
    }
    let fileDeleted = false;
    if (outcome.fileDeleted) {
      try {
        await this.storage.delete(outcome.relativePath);
        fileDeleted = true;
      } catch (err) {
        this.logger.error(
          {
            event: 'upload.cleanup_failed',
            resourceId,
            relativePath: outcome.relativePath,
            reason: err instanceof Error ? err.message : String(err),
          },
          'upload.cleanup_failed',
        );
      }
    }
    this.logger.info(
      {
        event: 'resource.deleted',
        resourceId,
        relativePath: outcome.relativePath,
        remainingReferences: outcome.remaining,
        physicalFileDeleted: fileDeleted,
      },
      'resource.deleted',
    );
    return { deleted: true, fileDeleted };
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
