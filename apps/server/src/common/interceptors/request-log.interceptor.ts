import { randomUUID } from 'node:crypto';
import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { AppError } from '../errors/app-error';
import { AppLoggerService } from '../logging/app-logger.service';
import { safeUrl } from '../logging/safe-url';
import { extractUploadIdFromRequestPath } from '../logging/upload-log-context';

interface HttpRequestLike {
  id?: string;
  method?: string;
  originalUrl?: string;
  url?: string;
  headers?: Record<string, string | undefined>;
  log?: ReturnType<AppLoggerService['child']>;
}
interface HttpResponseLike {
  statusCode?: number;
  setHeader?: (name: string, value: string) => void;
}

/**
 * 全局请求日志拦截器（T-2.2 / FR-63 / §6.4）：
 * - 分配/透传 requestId 并写入响应头 X-Request-Id，挂到 req.id 与 req.log（子 logger）
 * - 记录 method / url / status / durationMs，超过 LOG_SLOW_REQUEST_MS 时额外输出慢请求告警
 * - 绑定 upload_id（T-5.10）：分片任务接口的请求/慢任务/异常任务日志均带 uploadId，
 *   可按 upload_id 还原完整生命周期；与 audit_logs 分离，不写数据库
 */
@Injectable()
export class RequestLogInterceptor implements NestInterceptor {
  constructor(
    private readonly logger: AppLoggerService,
    private readonly apiPrefix = 'api',
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<HttpRequestLike>();
    const response = http.getResponse<HttpResponseLike>();
    const requestId =
      typeof request.headers?.['x-request-id'] === 'string' &&
      request.headers['x-request-id'].trim() !== ''
        ? request.headers['x-request-id'].trim()
        : randomUUID();
    request.id = requestId;
    response.setHeader?.('X-Request-Id', requestId);

    const url = safeUrl(request.originalUrl ?? request.url ?? '');
    const method = request.method ?? 'UNKNOWN';
    const uploadId = extractUploadIdFromRequestPath(url, this.apiPrefix);
    const log = this.logger.child({
      requestId,
      method,
      url,
      ...(uploadId ? { uploadId } : {}),
    });
    request.log = log;

    const startedAt = Date.now();
    return new Observable((subscriber) =>
      this.logger.runWithRequestId(requestId, () =>
        next
          .handle()
          .pipe(
            tap({
              next: () => this.finish(log, response.statusCode ?? 200, startedAt, uploadId),
              error: (err: unknown) => {
                // AppError 非 HttpException，须取 httpStatus 以免业务 401/403/429 被误记为 500
                const status =
                  err instanceof AppError
                    ? err.httpStatus
                    : err instanceof HttpException
                      ? err.getStatus()
                      : 500;
                this.finish(log, status, startedAt, uploadId);
              },
            }),
          )
          .subscribe(subscriber),
      ),
    );
  }

  private finish(
    log: ReturnType<AppLoggerService['child']>,
    status: number,
    startedAt: number,
    uploadId: string | null,
  ): void {
    const durationMs = Date.now() - startedAt;
    log.info({ event: 'http.request', status, durationMs }, 'http.request');
    const slow = durationMs >= this.logger.slowRequestMs;
    if (slow) {
      log.warn({ event: 'http.slow_request', status, durationMs }, 'http.slow_request');
      if (uploadId) {
        log.warn({ event: 'upload.task_slow', uploadId, status, durationMs }, 'upload.task_slow');
      }
    }
    if (uploadId && status >= 400) {
      log.warn(
        { event: 'upload.task_exception', uploadId, status, durationMs },
        'upload.task_exception',
      );
    }
  }
}
