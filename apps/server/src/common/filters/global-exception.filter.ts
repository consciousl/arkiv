import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';

/**
 * 全局异常过滤器挂载点（T-0.6）。
 * T-2.1 会在此补齐业务错误码表、结构化日志与「不泄露堆栈/SQL/磁盘路径」的完整策略。
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    const message =
      exception instanceof HttpException ? exception.message : '服务器内部错误，请稍后重试';
    response.status(status).json({ code: status, message, data: null });
  }
}
