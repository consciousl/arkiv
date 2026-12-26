import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { AppConfigService } from '../config/config.service';
import { AppLoggerService } from '../common/logging/app-logger.service';

export interface SlowQueryEntry {
  at: string;
  durationMs: number;
  target: string;
  /** 仅记录 SQL 片段，不记录 params，避免敏感数据落日志 */
  query: string;
}

type QueryLogOptions = {
  datasources: { db: { url: string } };
  log: [{ emit: 'event'; level: 'query' }];
};
type QueryLogPrismaClient = PrismaClient<QueryLogOptions, 'query'>;

/** 把配置中的 poolSize 注入 Prisma 连接串（connection_limit），保证连接池大小统一由配置决定 */
export function withConnectionLimit(url: string, poolSize: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set('connection_limit', String(poolSize));
  parsed.searchParams.set('pool_timeout', '10');
  return parsed.toString();
}

/**
 * 统一数据访问入口（T-1.8 / §6.1 / §6.4）：
 * - 连接池大小由 `DB_POOL_SIZE` 配置化（Prisma connection_limit）
 * - 全部 ORM 参数化查询，禁止字符串拼接 SQL
 * - 慢查询结构化日志入口（超过 `DB_SLOW_QUERY_MS` 触发，不记录绑定参数）
 */
@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  readonly client: QueryLogPrismaClient;
  readonly slowQueryMs: number;
  private readonly slowListeners = new Set<(entry: SlowQueryEntry) => void>();

  constructor(
    private readonly config: AppConfigService,
    private readonly logger: AppLoggerService,
  ) {
    const db = config.database;
    this.slowQueryMs = db.slowQueryMs;
    this.client = new PrismaClient<QueryLogOptions, 'query'>({
      datasources: { db: { url: withConnectionLimit(db.url, db.poolSize) } },
      log: [{ emit: 'event', level: 'query' }],
    });
    this.client.$on('query', (event: Prisma.QueryEvent) => {
      if (event.duration < this.slowQueryMs) return;
      const entry: SlowQueryEntry = {
        at: new Date().toISOString(),
        durationMs: event.duration,
        target: event.target,
        query: event.query.slice(0, 500),
      };
      this.logger.warn({ event: 'db.slow_query', ...entry }, 'db.slow_query');
      for (const listener of this.slowListeners) {
        try {
          listener(entry);
        } catch {
          // 监听器异常不影响业务请求
        }
      }
    });
  }

  /** 注册慢查询日志监听器（供 T-2.6 pino 结构化日志接入） */
  onSlowQuery(listener: (entry: SlowQueryEntry) => void): () => void {
    this.slowListeners.add(listener);
    return () => this.slowListeners.delete(listener);
  }

  get poolSize(): number {
    return this.config.database.poolSize;
  }

  get connectionUrl(): string {
    return withConnectionLimit(this.config.database.url, this.config.database.poolSize);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client.$disconnect();
  }
}
