import { Injectable } from '@nestjs/common';
import type { UploadProgressResult } from '@arkiv/shared';
import { assertUploadTaskOwner, type OwnershipActor } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import { UploadTaskChunkSync } from './upload-task-chunks';
import { UPLOAD_TASK_STATUS, isTaskExpired } from './upload-task-state';

/**
 * 查询上传进度（T-5.3 / §5.5 / FR-82）：
 * - 查询范围限定当前用户，他人与不存在的 upload_id 返回同一 403，不泄露任务是否存在（§3 / §5.3）
 * - 已过期任务返回 TASK_EXPIRED，提示重新上传
 * - 已上传索引经磁盘实际分片核对，与磁盘完全一致
 */
@Injectable()
export class UploadProgressService {
  constructor(
    private readonly database: DatabaseService,
    private readonly chunkSync: UploadTaskChunkSync,
  ) {}

  async getProgress(uploadId: string, actor: OwnershipActor): Promise<UploadProgressResult> {
    const task = await this.database.client.uploadTask.findFirst({
      where: { id: uploadId, uploaderId: actor.userId },
    });
    if (!task) {
      throw AppError.forbidden();
    }
    assertUploadTaskOwner(actor, task.uploaderId);
    if (isTaskExpired(task.expiresAt) || task.status === UPLOAD_TASK_STATUS.EXPIRED) {
      throw AppError.taskExpired();
    }

    const uploadedChunkIndexes = await this.chunkSync.listPersistedChunks(task.id);
    return {
      uploadId: task.id,
      status: task.status,
      uploadedChunkIndexes,
      expiresAt: task.expiresAt.toISOString(),
      totalChunks: task.totalChunks,
    };
  }
}
