import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfigService } from '../config/config.service';
import { DatabaseService } from './database.service';

export type TransactionClient = Prisma.TransactionClient;

export interface TransactionOptions {
  /** 等待事务开始的最长时间（毫秒），默认 10s */
  maxWait?: number;
  /** 事务总超时（毫秒），默认读取 DB_TRANSACTION_TIMEOUT_MS */
  timeout?: number;
}

/**
 * 统一事务工具（T-1.8 / §6.1 事务）：
 * 合并写 resources 与清理上传任务等操作必须在同一个事务内，任一失败全部回滚。
 * 所有写操作均使用 ORM 参数化接口，不拼接 SQL。
 */
@Injectable()
export class TransactionRunner {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: AppConfigService,
  ) {}

  async run<T>(
    work: (tx: TransactionClient) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    return this.database.client.$transaction(work, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: options.maxWait ?? 10_000,
      timeout: options.timeout ?? this.config.database.transactionTimeoutMs,
    });
  }
}
