import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ErrorCode,
  formatBytes,
  type UploadInitRequest,
  type UploadInitResult,
} from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { FileSafetyService } from '../../common/security/file-safety';
import { DatabaseService } from '../../database/database.service';
import {
  STORAGE_ADAPTER,
  TEMP_STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../storage/storage.interface';
import { ResourcesService } from './resources.service';
import {
  UPLOAD_TASK_STATUS,
  buildTaskTempDir,
  computeTaskExpiresAt,
  isTaskExpired,
  isTerminalUploadTaskStatus,
} from './upload-task-state';
import { UploadConfigService } from './upload-config.service';

const SHA256_HEX = /^[0-9a-f]{64}$/;

interface ValidatedInitInput {
  fileKey: string;
  originalName: string;
  extension: string;
  mime: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
}

interface ExistingTaskWithChunks {
  id: string;
  originalName: string;
  size: bigint;
  chunkSize: number;
  totalChunks: number;
  status: UploadInitResult['status'];
  expiresAt: Date;
  chunks: Array<{ id: string; chunkIndex: number; relativePath: string }>;
}

/**
 * FR-80 初始化 / 续传查询（T-5.2 / §5.2 步骤 1-2 / §5.5）：
 * - 校验登录态、格式白名单、总大小上限、分片参数与磁盘可用空间
 * - 秒传命中（同一上传者 + file_key）直接返回已有资源，不创建任务与临时目录
 * - 按 uploader_id + file_key 幂等复用未过期任务并返回已上传分片索引；过期或终态任务回收后重建
 * - 数据库只存相对路径；临时目录名完全由服务端 upload_id 决定，不接受客户端路径
 */
@Injectable()
export class UploadInitService {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: AppConfigService,
    private readonly fileSafety: FileSafetyService,
    private readonly uploadConfig: UploadConfigService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    @Inject(TEMP_STORAGE_ADAPTER) private readonly tempStorage: StorageAdapter,
    private readonly logger: AppLoggerService,
  ) {}

  async init(body: unknown, uploaderId: string): Promise<UploadInitResult> {
    const input = this.validate(body);
    // 空间不足在创建任务与临时目录之前拦截，保证无任务/目录残留
    await this.assertDiskSpace(input.size);

    if (this.config.upload.instantUploadEnabled) {
      const existing = await this.database.client.resource.findFirst({
        where: { fileKey: input.fileKey, uploaderId },
      });
      if (existing) {
        this.logger.info(
          { event: 'upload.init_instant_hit', uploaderId, fileKey: input.fileKey },
          'upload.init_instant_hit',
        );
        return {
          uploadId: '',
          uploadedChunkIndexes: [],
          canInstantUpload: true,
          expiresAt: '',
          status: 'INSTANT',
          resource: ResourcesService.toDirectUploadResult(existing, true),
        };
      }
    }

    const existingTask = await this.database.client.uploadTask.findUnique({
      where: { uploaderId_fileKey: { uploaderId, fileKey: input.fileKey } },
      include: {
        chunks: {
          orderBy: { chunkIndex: 'asc' },
        },
      },
    });

    if (existingTask) {
      if (
        isTaskExpired(existingTask.expiresAt) ||
        isTerminalUploadTaskStatus(existingTask.status)
      ) {
        await this.cleanupTask(existingTask.id, existingTask.tempDir);
      } else {
        if (
          existingTask.originalName !== input.originalName ||
          existingTask.size !== BigInt(input.size) ||
          existingTask.chunkSize !== input.chunkSize ||
          existingTask.totalChunks !== input.totalChunks
        ) {
          throw AppError.taskConflict('上传任务参数与当前文件不一致，请重新上传');
        }
        const uploadedChunkIndexes = await this.syncUploadedChunks(existingTask.chunks);
        return {
          uploadId: existingTask.id,
          uploadedChunkIndexes,
          canInstantUpload: false,
          expiresAt: existingTask.expiresAt.toISOString(),
          status: existingTask.status,
        };
      }
    }

    return this.createTask(input, uploaderId);
  }

  private validate(raw: unknown): ValidatedInitInput {
    if (typeof raw !== 'object' || raw === null) {
      throw AppError.badRequest('请求参数不正确');
    }
    const body = raw as Partial<UploadInitRequest>;
    if (typeof body.fileKey !== 'string' || !SHA256_HEX.test(body.fileKey)) {
      throw AppError.badRequest('文件标识不合法，请重新选择文件');
    }
    if (typeof body.name !== 'string' || typeof body.mime !== 'string') {
      throw AppError.badRequest('文件名或文件类型不合法');
    }
    const meta = this.fileSafety.validateMeta(body.name, body.mime);

    const { maxFileSizeBytes, minChunkSizeBytes, maxChunkSizeBytes, chunkSizeBytes } =
      this.config.upload;
    if (typeof body.size !== 'number' || !Number.isInteger(body.size) || body.size <= 0) {
      throw AppError.badRequest('文件大小不合法');
    }
    if (body.size > maxFileSizeBytes) {
      throw AppError.fileTooLarge(this.uploadConfig.resolveStrategy(maxFileSizeBytes + 1).message);
    }
    const decision = this.uploadConfig.resolveStrategy(body.size);
    if (decision.strategy !== 'chunked') {
      throw AppError.badRequest('该文件应通过普通直传上传，无需分片初始化');
    }

    if (
      typeof body.chunkSize !== 'number' ||
      !Number.isInteger(body.chunkSize) ||
      body.chunkSize < minChunkSizeBytes ||
      body.chunkSize > maxChunkSizeBytes ||
      body.chunkSize !== chunkSizeBytes
    ) {
      throw AppError.invalidChunk('分片大小与服务端配置不一致，请刷新页面后重试');
    }
    const expectedTotalChunks = Math.ceil(body.size / body.chunkSize);
    if (body.totalChunks !== expectedTotalChunks) {
      throw AppError.invalidChunk('总分片数与文件大小、分片大小不匹配');
    }
    if (
      !Array.isArray(body.chunkHashes) ||
      body.chunkHashes.length !== expectedTotalChunks ||
      !body.chunkHashes.every((hash) => typeof hash === 'string' && SHA256_HEX.test(hash))
    ) {
      throw AppError.badRequest('每片摘要不合法或数量与总分片数不一致');
    }

    return {
      fileKey: body.fileKey,
      originalName: meta.originalName,
      extension: meta.extension,
      mime: meta.mime,
      size: body.size,
      chunkSize: body.chunkSize,
      totalChunks: expectedTotalChunks,
    };
  }

  private async assertDiskSpace(size: number): Promise<void> {
    const [finalFree, tempFree] = await Promise.all([
      this.storage.freeSpace(),
      this.tempStorage.freeSpace(),
    ]);
    if (Math.min(finalFree, tempFree) < size) {
      throw AppError.insufficientDiskSpace(
        `服务器可用空间不足（需要 ${formatBytes(size)}），请清理磁盘后重试`,
      );
    }
  }

  private async createTask(
    input: ValidatedInitInput,
    uploaderId: string,
  ): Promise<UploadInitResult> {
    const uploadId = randomUUID();
    const tempDir = buildTaskTempDir(uploadId);
    const relativeTargetPath = this.fileSafety.generateStoredName(input.extension);
    const expiresAt = computeTaskExpiresAt(new Date(), this.config.upload.taskTtlHours);

    await this.tempStorage.ensureDir(tempDir);
    try {
      const created = await this.database.client.uploadTask.create({
        data: {
          id: uploadId,
          uploaderId,
          fileKey: input.fileKey,
          originalName: input.originalName,
          size: BigInt(input.size),
          mime: input.mime,
          chunkSize: input.chunkSize,
          totalChunks: input.totalChunks,
          relativeTargetPath,
          tempDir,
          status: UPLOAD_TASK_STATUS.INIT,
          expiresAt,
        },
      });
      this.logger.info(
        {
          event: 'upload.init',
          uploadId: created.id,
          uploaderId,
          size: input.size,
          totalChunks: input.totalChunks,
          expiresAt: created.expiresAt.toISOString(),
        },
        'upload.init',
      );
      return {
        uploadId: created.id,
        uploadedChunkIndexes: [],
        canInstantUpload: false,
        expiresAt: created.expiresAt.toISOString(),
        status: created.status,
      };
    } catch (err) {
      await this.cleanupTaskDir(tempDir);
      // 并发初始化同一 uploader_id + file_key：命中唯一约束时返回胜出任务，保证幂等
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.database.client.uploadTask.findUnique({
          where: { uploaderId_fileKey: { uploaderId, fileKey: input.fileKey } },
          include: {
            chunks: {
              orderBy: { chunkIndex: 'asc' },
            },
          },
        });
        if (
          winner &&
          !isTaskExpired(winner.expiresAt) &&
          !isTerminalUploadTaskStatus(winner.status)
        ) {
          return {
            uploadId: winner.id,
            uploadedChunkIndexes: await this.syncUploadedChunks(winner.chunks),
            canInstantUpload: false,
            expiresAt: winner.expiresAt.toISOString(),
            status: winner.status,
          };
        }
      }
      throw err;
    }
  }

  /** 仅返回磁盘确实存在的已登记分片；不一致的登记即时清理，保证进度与磁盘一字不差 */
  private async syncUploadedChunks(chunks: ExistingTaskWithChunks['chunks']): Promise<number[]> {
    const valid: number[] = [];
    for (const chunk of chunks) {
      let exists = false;
      try {
        const info = await this.tempStorage.stat(chunk.relativePath);
        exists = info.isFile && info.size > 0;
      } catch (err) {
        if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
          exists = false;
        } else {
          throw err;
        }
      }
      if (exists) valid.push(chunk.chunkIndex);
      else await this.database.client.uploadChunk.delete({ where: { id: chunk.id } });
    }
    return valid.sort((a, b) => a - b);
  }

  /** 回收过期/终态任务：先删数据库记录（级联删分片登记），再删临时目录 */
  private async cleanupTask(uploadId: string, tempDir: string): Promise<void> {
    await this.database.client.uploadTask.delete({ where: { id: uploadId } });
    await this.cleanupTaskDir(tempDir);
    this.logger.info({ event: 'upload.task_reclaimed', uploadId }, 'upload.task_reclaimed');
  }

  private async cleanupTaskDir(tempDir: string): Promise<void> {
    try {
      await this.tempStorage.removeDir(tempDir);
    } catch (err) {
      this.logger.error(
        {
          event: 'upload.cleanup_failed',
          relativePath: tempDir,
          reason: err instanceof Error ? err.message : String(err),
        },
        'upload.cleanup_failed',
      );
    }
  }
}
