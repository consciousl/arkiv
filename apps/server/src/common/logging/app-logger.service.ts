import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import pino, { type Logger } from 'pino';
import { AppConfigService } from '../../config/config.service';

/**
 * pino 结构化应用日志（T-2.2 / FR-63 / §6.4）。
 *
 * 与 `audit_logs`（业务操作日志，落 MySQL）物理与用途分离：本服务只写应用日志（stdout 或 LOG_FILE）。
 * 所有请求绑定 requestId（经 AsyncLocalStorage 透传到服务层日志）；上传任务链路通过
 * `child({ uploadId })` 绑定 uploadId，便于按 upload_id 检索完整链路。
 * 敏感字段（cookie / password / DATABASE_URL）由 pino redact 脱敏。
 */
@Injectable()
export class AppLoggerService implements OnApplicationShutdown {
  private readonly logger: Logger;
  private readonly requestContext = new AsyncLocalStorage<string>();
  readonly slowRequestMs: number;

  constructor(private readonly config: AppConfigService) {
    const { level, file, slowRequestMs } = config.logging;
    this.slowRequestMs = slowRequestMs;
    const options = {
      level,
      base: { app: 'arkiv' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          'req.headers.cookie',
          'cookie',
          'password',
          '*.password',
          'passwordHash',
          '*.passwordHash',
          'DATABASE_URL',
          '*.DATABASE_URL',
        ],
        censor: '[REDACTED]',
      },
    };
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      this.logger = pino(options, pino.destination({ dest: file, sync: false }));
    } else {
      this.logger = pino(options);
    }
  }

  /** 在请求生命周期内透传 requestId，使服务层日志自动携带同一链路标识 */
  runWithRequestId<T>(requestId: string, fn: () => T): T {
    return this.requestContext.run(requestId, fn);
  }

  child(bindings: Record<string, unknown>): Logger {
    const requestId = this.requestContext.getStore();
    return this.logger.child({ ...(requestId ? { requestId } : {}), ...bindings });
  }

  /** 上传任务链路日志：强制绑定 uploadId，便于异常排查 */
  forUploadTask(uploadId: string, extra: Record<string, unknown> = {}): Logger {
    return this.child({ uploadId, ...extra });
  }

  private withContext(obj: unknown): Record<string, unknown> {
    const requestId = this.requestContext.getStore();
    const payload = (typeof obj === 'object' && obj !== null ? obj : { msg: obj }) as Record<
      string,
      unknown
    >;
    return requestId ? { requestId, ...payload } : payload;
  }

  debug(obj: unknown, msg?: string): void {
    this.logger.debug(this.withContext(obj), msg);
  }
  info(obj: unknown, msg?: string): void {
    this.logger.info(this.withContext(obj), msg);
  }
  warn(obj: unknown, msg?: string): void {
    this.logger.warn(this.withContext(obj), msg);
  }
  error(obj: unknown, msg?: string): void {
    this.logger.error(this.withContext(obj), msg);
  }

  onApplicationShutdown(): void {
    this.logger.flush();
  }
}
