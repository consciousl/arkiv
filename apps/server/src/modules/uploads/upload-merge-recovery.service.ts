import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { UploadTempPaths } from './upload-temp-paths';
import { UPLOAD_TASK_STATUS } from './upload-task-state';

/**
 * 合并中断恢复（T-7.5 / §5.3 第 6 行）：
 * - 进程在合并中途退出会留下 `status = MERGING`、`lock_at` 非空与可能的半截最终文件；
 * - 单实例部署下，应用启动监听端口前将残留 `MERGING` 任务收敛：无对应资源时删除半截最终文件并回退 `UPLOADING`，
 *   已有资源（事务已提交）时直接置 `COMPLETED` 且保留文件；
 * - 启动恢复完成后，客户端重试合并即可成功，不产生重复资源或半截文件。
 */
@Injectable()
export class UploadMergeRecoveryService implements OnApplicationBootstrap {
  constructor(
    private readonly database: DatabaseService,
    private readonly paths: UploadTempPaths,
    private readonly logger: AppLoggerService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.recoverStaleMerges();
  }

  /** 返回本次收敛的任务数；单个任务恢复失败只记日志，不阻塞服务启动 */
  async recoverStaleMerges(): Promise<number> {
    const stuck = await this.database.client.uploadTask.findMany({
      where: { status: UPLOAD_TASK_STATUS.MERGING },
    });
    let recovered = 0;
    for (const task of stuck) {
      try {
        const resource = await this.database.client.resource.findFirst({
          where: { storedName: task.relativeTargetPath, uploaderId: task.uploaderId },
        });
        if (resource) {
          const result = await this.database.client.uploadTask.updateMany({
            where: { id: task.id, status: UPLOAD_TASK_STATUS.MERGING },
            data: { status: UPLOAD_TASK_STATUS.COMPLETED, lockAt: null },
          });
          if (result.count === 1) {
            recovered += 1;
            this.logger.warn(
              {
                event: 'upload.merge_recovered',
                uploadId: task.id,
                mode: 'resource_exists',
                resourceId: resource.id,
              },
              'upload.merge_recovered',
            );
          }
          continue;
        }

        // 先删半截最终文件再回退状态：客户端必须等接口可用，恢复完成后才可能重试合并
        await this.paths.deleteFinal(task.relativeTargetPath);
        const result = await this.database.client.uploadTask.updateMany({
          where: { id: task.id, status: UPLOAD_TASK_STATUS.MERGING },
          data: { status: UPLOAD_TASK_STATUS.UPLOADING, lockAt: null },
        });
        if (result.count === 1) {
          recovered += 1;
          this.logger.warn(
            {
              event: 'upload.merge_recovered',
              uploadId: task.id,
              mode: 'rollback_uploading',
            },
            'upload.merge_recovered',
          );
        }
      } catch (err) {
        this.logger.error(
          {
            event: 'upload.merge_recovery_failed',
            uploadId: task.id,
            reason: err instanceof Error ? err.message : String(err),
          },
          'upload.merge_recovery_failed',
        );
      }
    }
    return recovered;
  }
}
