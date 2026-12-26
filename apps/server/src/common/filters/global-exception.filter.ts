import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { ERROR_MESSAGES, ErrorCode } from '@arkiv/shared';

/**
 * 全局异常过滤器挂载点（T-0.6 / T-0.7 接入共享错误码）。
 * T-2.1 会在此补齐业务错误码表、结构化日志与「不泄露堆栈/SQL/磁盘路径」的完整策略。
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    const message =
      exception instanceof HttpException
        ? exception.message
        : ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR];
    response.status(status).json({ code: status, message, data: null });
  }
}
