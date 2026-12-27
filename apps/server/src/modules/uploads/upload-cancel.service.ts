import { Injectable } from '@nestjs/common';
import type { UploadCancelResult } from '@arkiv/shared';
import { assertUploadTaskOwner, type OwnershipActor } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
import { UploadTempPaths } from './upload-temp-paths';
import { UPLOAD_TASK_STATUS, assertCancelAllowed, assertValidUploadId } from './upload-task-state';

/**
 * 取消上传任务（T-5.9 / §5.5 取消 / §5.3 用户主动取消）：
 * - 校验归属与状态；他人与不存在统一 403，不泄露任务是否存在
 * - MERGING 策略：明确拒绝（1010），避免与合并事务/最终文件写入竞态；
 *   状态机中的 MERGING -> CANCELLED 流转保留给过期回收等服务端兜底场景
 * - 同一事务内删除 upload_tasks（级联删 upload_chunks），事务提交成功后清理临时分片目录
 * - 清理失败记结构化错误日志，不阻塞已提交的取消结果，便于巡检残留
 */
@Injectable()
export class UploadCancelService {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactions: TransactionRunner,
    private readonly paths: UploadTempPaths,
    private readonly logger: AppLoggerService,
  ) {}

  async handle(
    uploadIdRaw: unknown,
    rawBody: unknown,
    actor: OwnershipActor,
  ): Promise<UploadCancelResult> {
    const uploadId = assertValidUploadId(uploadIdRaw);
    UploadTempPaths.assertNoClientPathFields(rawBody);
    const body = (rawBody ?? {}) as { uploadId?: unknown };
    if (body.uploadId !== undefined && body.uploadId !== uploadId) {
      throw AppError.badRequest('上传任务标识与路径不一致');
    }

    const task = await this.database.client.uploadTask.findFirst({
      where: { id: uploadId, uploaderId: actor.userId },
    });
    if (!task) throw AppError.forbidden();
    assertUploadTaskOwner(actor, task.uploaderId);
    assertCancelAllowed(task.status, task.expiresAt);
    if (task.status === UPLOAD_TASK_STATUS.MERGING) {
      throw AppError.taskConflict('文件正在合并中，请稍后重试');
    }

    const deleted = await this.transactions.run(async (tx) => {
      const result = await tx.uploadTask.deleteMany({
        where: {
          id: uploadId,
          uploaderId: actor.userId,
          status: { in: [UPLOAD_TASK_STATUS.INIT, UPLOAD_TASK_STATUS.UPLOADING] },
        },
      });
      return result.count;
    });
    if (deleted !== 1) {
      throw AppError.taskConflict('上传任务状态已变化，请刷新后重试');
    }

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

    this.logger.info({ event: 'upload.cancelled', uploadId }, 'upload.cancelled');
    return { uploadId, cancelled: true };
  }
}
