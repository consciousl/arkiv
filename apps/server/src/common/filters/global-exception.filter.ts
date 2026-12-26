import { randomUUID } from 'node:crypto';
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_MESSAGES, ErrorCode, getErrorMessage } from '@arkiv/shared';
import { AppError } from '../errors/app-error';

interface ResolvedError {
  status: number;
  code: number;
  message: string;
  /** 仅写服务器日志，绝不进入响应体 */
  stack?: string;
  cause?: unknown;
}

function safeUrl(url: string): string {
  try {
    const parsed = new URL(url, 'http://localhost');
    for (const key of [...parsed.searchParams.keys()]) {
      if (/pass|token|secret|key/i.test(key)) parsed.searchParams.set(key, '<redacted>');
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '<invalid-url>';
  }
}

function resolveError(exception: unknown): ResolvedError {
  if (exception instanceof AppError) {
    return {
      status: exception.httpStatus,
      code: exception.code,
      message: exception.exposeMessage,
      stack: exception.stack,
      cause: exception.internalCause,
    };
  }

  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    if (exception.code === 'P2002') {
      return {
        status: HttpStatus.CONFLICT,
        code: ErrorCode.CONFLICT,
        message: ERROR_MESSAGES[ErrorCode.CONFLICT],
        stack: exception.stack,
        cause: exception.meta,
      };
    }
    if (exception.code === 'P2025') {
      return {
        status: HttpStatus.NOT_FOUND,
        code: ErrorCode.NOT_FOUND,
        message: ERROR_MESSAGES[ErrorCode.NOT_FOUND],
        stack: exception.stack,
      };
    }
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      code: ErrorCode.INTERNAL_ERROR,
      message: ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR],
      stack: exception.stack,
      cause: exception.code,
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const response = exception.getResponse();
    // 允许守卫/管道通过 { code, message } 透出明确业务错误码，其余一律映射为安全文案
    const body =
      typeof response === 'object' && response !== null
        ? (response as Record<string, unknown>)
        : {};
    const explicitCode = typeof body.code === 'number' ? body.code : undefined;
    const codeByStatus: Record<number, ErrorCode> = {
      [HttpStatus.BAD_REQUEST]: ErrorCode.BAD_REQUEST,
      [HttpStatus.UNAUTHORIZED]: ErrorCode.UNAUTHORIZED,
      [HttpStatus.FORBIDDEN]: ErrorCode.FORBIDDEN,
      [HttpStatus.NOT_FOUND]: ErrorCode.NOT_FOUND,
      [HttpStatus.METHOD_NOT_ALLOWED]: ErrorCode.METHOD_NOT_ALLOWED,
      [HttpStatus.CONFLICT]: ErrorCode.CONFLICT,
      [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.PAYLOAD_TOO_LARGE,
      [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.RATE_LIMITED,
    };
    const code =
      explicitCode && getErrorMessage(explicitCode) !== ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR]
        ? explicitCode
        : (codeByStatus[status] ?? ErrorCode.INTERNAL_ERROR);
    return {
      status,
      code,
      message: getErrorMessage(code),
      stack: status >= 500 ? exception.stack : undefined,
    };
  }

  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: ErrorCode.INTERNAL_ERROR,
    message: ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR],
    stack: exception instanceof Error ? exception.stack : String(exception),
    cause: exception,
  };
}

/**
 * 全局异常过滤器（T-2.1 / §6.2 / §6.4）：
 * - 响应体只包含 { code, message, data: null }，绝不泄露堆栈、SQL 或磁盘路径
 * - 堆栈、内部原因写入结构化服务端日志，便于按 requestId 定位
 * - T-2.2 接入 pino 后把日志输出替换为结构化日志器
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<{
      id?: string;
      method?: string;
      originalUrl?: string;
      url?: string;
      headers?: Record<string, string | undefined>;
    }>();
    const response = ctx.getResponse<{
      status: (code: number) => { json: (body: unknown) => void };
    }>();
    const resolved = resolveError(exception);
    const requestId = request.id ?? request.headers?.['x-request-id'] ?? randomUUID();
    const logEntry = {
      event: 'http.exception',
      requestId,
      method: request.method ?? 'UNKNOWN',
      url: safeUrl(request.originalUrl ?? request.url ?? ''),
      status: resolved.status,
      code: resolved.code,
      message: resolved.message,
      stack: resolved.stack,
      cause: resolved.cause instanceof Error ? resolved.cause.message : resolved.cause,
    };

    if (resolved.status >= 500) {
      this.logger.error(JSON.stringify(logEntry));
    } else {
      this.logger.warn(JSON.stringify(logEntry));
    }

    response.status(resolved.status).json({
      code: resolved.code,
      message: resolved.message,
      data: null,
    });
  }
}
