import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';

/**
 * 全局拦截器挂载点（T-0.6）。
 * T-2.2 将在此接入 request id / 耗时 / 状态码 / 慢请求的 pino 结构化日志。
 */
@Injectable()
export class RequestLogInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle();
  }
}
