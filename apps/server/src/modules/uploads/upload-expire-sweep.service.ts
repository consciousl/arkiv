import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { AppConfigService } from '../../config/config.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
import { UploadTempPaths } from './upload-temp-paths';
import { UPLOAD_TASK_STATUS, isValidUploadId } from './upload-task-state';

export interface UploadExpireSweepResult {
  /** 本次由 INIT/UPLOADING 收敛为 EXPIRED 的任务数 */
  expired: number;
  /** 本次删除的 EXPIRED 任务记录数（含临时目录清理成功） */
  recordsPurged: number;
  /** 本次回收的孤儿临时目录数（任务记录已不存在） */
  orphanDirs: number;
  /** 失败的任务/目录数（留待下次巡检重试） */
  failed: number;
}

/**
 * 过期任务回收（T-7.7 / §5.3 第 8 行 / FR-70）：
 * - 启动时执行一次清理，之后按 `upload.expireSweepIntervalMinutes` 定时巡检；
 * - 超过 `expiresAt` 的 INIT/UPLOADING 任务在事务内收敛为 EXPIRED（清 lock_at）并删除分片登记；
 * - 临时目录清理成功后再删除 EXPIRED 任务记录（级联兜底）；清理失败保留 EXPIRED 记录并在下次巡检重试；
 * - 临时根目录下不存在对应任务记录的孤儿目录一并回收（覆盖合并完成但清理失败、崩溃残留等场景）；
 * - 过期/清理/失败均写结构化应用日志，未过期任务与进行中（MERGING）任务不受影响。
 */
@Injectable()
export class UploadExpireSweepService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly transactions: TransactionRunner,
    private readonly paths: UploadTempPaths,
    private readonly config: AppConfigService,
    private readonly logger: AppLoggerService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.sweepSafely();
    const intervalMs = Math.max(
      100,
      Math.round(this.config.upload.expireSweepIntervalMinutes * 60_000),
    );
    this.timer = setInterval(() => {
      void this.sweepSafely();
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async sweepSafely(): Promise<void> {
    try {
      await this.sweepExpired();
    } catch (err) {
      this.logger.error(
        {
          event: 'upload.expire_sweep_failed',
          reason: err instanceof Error ? err.message : String(err),
        },
        'upload.expire_sweep_failed',
      );
    }
  }

  /** 执行一轮回收；同一时刻只允许一个巡检循环，避免启动清理与定时器重叠 */
  async sweepExpired(now: Date = new Date()): Promise<UploadExpireSweepResult> {
    const result: UploadExpireSweepResult = {
      expired: 0,
      recordsPurged: 0,
      orphanDirs: 0,
      failed: 0,
    };
    if (this.running) return result;
    this.running = true;
    try {
      const due = await this.database.client.uploadTask.findMany({
        where: {
          expiresAt: { lte: now },
          status: { in: [UPLOAD_TASK_STATUS.INIT, UPLOAD_TASK_STATUS.UPLOADING] },
        },
      });

      for (const task of due) {
        try {
          const transitioned = await this.transactions.run(async (tx) => {
            const updated = await tx.uploadTask.updateMany({
              where: {
                id: task.id,
                status: task.status,
                expiresAt: { lte: now },
              },
              data: { status: UPLOAD_TASK_STATUS.EXPIRED, lockAt: null },
            });
            if (updated.count !== 1) return false;
            await tx.uploadChunk.deleteMany({ where: { uploadId: task.id } });
            return true;
          });
          if (transitioned) result.expired += 1;
        } catch (err) {
          result.failed += 1;
          this.logger.error(
            {
              event: 'upload.expire_failed',
              stage: 'transition',
              uploadId: task.id,
              reason: err instanceof Error ? err.message : String(err),
            },
            'upload.expire_failed',
          );
        }
      }

      const expiredRows = await this.database.client.uploadTask.findMany({
        where: { status: UPLOAD_TASK_STATUS.EXPIRED },
      });
      for (const task of expiredRows) {
        try {
          await this.paths.removeTaskDir(task.id);
        } catch (err) {
          result.failed += 1;
          this.logger.error(
            {
              event: 'upload.cleanup_failed',
              source: 'expire_sweep',
              uploadId: task.id,
              relativePath: this.paths.taskDir(task.id),
              reason: err instanceof Error ? err.message : String(err),
            },
            'upload.cleanup_failed',
          );
          continue;
        }
        try {
          const deleted = await this.database.client.uploadTask.deleteMany({
            where: { id: task.id, status: UPLOAD_TASK_STATUS.EXPIRED },
          });
          if (deleted.count === 1) {
            result.recordsPurged += 1;
            this.logger.info(
              {
                event: 'upload.task_expired',
                uploadId: task.id,
                uploaderId: task.uploaderId,
                totalChunks: task.totalChunks,
                expiresAt: task.expiresAt.toISOString(),
                tempDirRemoved: true,
              },
              'upload.task_expired',
            );
          }
        } catch (err) {
          result.failed += 1;
          this.logger.error(
            {
              event: 'upload.expire_failed',
              stage: 'purge_record',
              uploadId: task.id,
              reason: err instanceof Error ? err.message : String(err),
            },
            'upload.expire_failed',
          );
        }
      }

      const dirs = (await this.paths.listTaskDirs()).filter(isValidUploadId);
      if (dirs.length > 0) {
        const existing = await this.database.client.uploadTask.findMany({
          where: { id: { in: dirs } },
        });
        const live = new Set(existing.map((row) => row.id));
        for (const dir of dirs) {
          if (live.has(dir)) continue;
          try {
            await this.paths.removeTaskDir(dir);
            result.orphanDirs += 1;
            this.logger.warn(
              { event: 'upload.orphan_temp_cleaned', uploadId: dir },
              'upload.orphan_temp_cleaned',
            );
          } catch (err) {
            result.failed += 1;
            this.logger.error(
              {
                event: 'upload.cleanup_failed',
                source: 'expire_sweep_orphan',
                uploadId: dir,
                reason: err instanceof Error ? err.message : String(err),
              },
              'upload.cleanup_failed',
            );
          }
        }
      }

      if (
        result.expired > 0 ||
        result.recordsPurged > 0 ||
        result.orphanDirs > 0 ||
        result.failed > 0
      ) {
        this.logger.info({ event: 'upload.expire_sweep', ...result }, 'upload.expire_sweep');
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}
