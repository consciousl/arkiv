import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';

/** 仅回收符合 UUID 命名规则的最终文件，绝不误删在途 .part 或人工放置文件 */
export const FINAL_FILE_NAME_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;

export interface OrphanSweepResult {
  scanned: number;
  removed: number;
  failed: number;
}

/**
 * 启动孤儿最终文件巡检（T-11.2 / FR-56 / §6.4）：
 * - 事务提交后删文件失败时，DB 记录已删除但物理文件可能残留
 * - 启动时对照 `resources.relative_path` 与存储根 UUID 最终文件，回收无引用孤儿
 * - 秒传共享引用仍在 DB 中，因此不会被误删；`direct/*.part` 在途文件不在扫描范围
 * - 巡检异常只记应用日志，绝不阻断服务启动
 */
@Injectable()
export class OrphanFileSweepService implements OnModuleInit {
  constructor(
    private readonly database: DatabaseService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly logger: AppLoggerService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.sweep();
    } catch (err) {
      this.logger.error(
        {
          event: 'resource.orphan_sweep_failed',
          reason: err instanceof Error ? err.message : String(err),
        },
        'resource.orphan_sweep_failed',
      );
    }
  }

  async sweep(): Promise<OrphanSweepResult> {
    const rows = await this.database.client.resource.findMany();
    const referenced = new Set(rows.map((row) => row.relativePath));
    const files = await this.storage.listFiles('');
    const candidates = files.filter(
      (name) => FINAL_FILE_NAME_PATTERN.test(name) && !referenced.has(name),
    );
    let removed = 0;
    let failed = 0;
    for (const name of candidates) {
      try {
        await this.storage.delete(name);
        removed++;
        this.logger.info(
          { event: 'resource.orphan_file_swept', relativePath: name },
          'resource.orphan_file_swept',
        );
      } catch (err) {
        failed++;
        this.logger.error(
          {
            event: 'resource.orphan_sweep_failed',
            relativePath: name,
            reason: err instanceof Error ? err.message : String(err),
          },
          'resource.orphan_sweep_failed',
        );
      }
    }
    if (candidates.length > 0) {
      this.logger.info(
        {
          event: 'resource.orphan_sweep',
          candidates: candidates.length,
          removed,
          failed,
        },
        'resource.orphan_sweep',
      );
    }
    return { scanned: candidates.length, removed, failed };
  }
}
