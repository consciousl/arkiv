import { ERROR_MESSAGES, ErrorCode } from '@arkiv/shared';

/** 业务错误码 → HTTP 状态码映射（T-2.1 / §6.2） */
export const HTTP_STATUS_BY_ERROR_CODE: Record<number, number> = {
  [ErrorCode.BAD_REQUEST]: 400,
  [ErrorCode.INVALID_FORMAT]: 400,
  [ErrorCode.INVALID_CHUNK]: 400,
  [ErrorCode.FILE_TOO_LARGE]: 413,
  [ErrorCode.PAYLOAD_TOO_LARGE]: 413,
  [ErrorCode.TASK_NOT_FOUND]: 404,
  [ErrorCode.TASK_EXPIRED]: 410,
  [ErrorCode.RESOURCE_NOT_FOUND]: 404,
  [ErrorCode.NOT_FOUND]: 404,
  [ErrorCode.CHUNK_MISSING]: 409,
  [ErrorCode.CHUNK_HASH_MISMATCH]: 422,
  [ErrorCode.TASK_CONFLICT]: 409,
  [ErrorCode.CONFLICT]: 409,
  [ErrorCode.INSUFFICIENT_DISK_SPACE]: 507,
  [ErrorCode.INVALID_CREDENTIALS]: 401,
  [ErrorCode.UNAUTHORIZED]: 401,
  [ErrorCode.FORBIDDEN]: 403,
  [ErrorCode.METHOD_NOT_ALLOWED]: 405,
  [ErrorCode.RATE_LIMITED]: 429,
  [ErrorCode.INTERNAL_ERROR]: 500,
};

/**
 * 可安全展示给前端的业务异常（T-2.1）。
 * `cause` 仅供服务端日志记录，绝不进入响应体；业务消息默认使用共享错误码表里的中文提示，
 * 也可传入不含堆栈/SQL/磁盘路径的自定义可展示文案。
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly exposeMessage: string;
  readonly internalCause?: unknown;
  /** 可安全展示给前端的业务明细（如缺失分片索引）；绝不含堆栈、SQL 或磁盘路径 */
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message?: string,
    httpStatus?: number,
    cause?: unknown,
    details?: Record<string, unknown>,
  ) {
    super(message ?? ERROR_MESSAGES[code] ?? ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR]);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus ?? HTTP_STATUS_BY_ERROR_CODE[code] ?? 500;
    this.exposeMessage =
      message ?? ERROR_MESSAGES[code] ?? ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR];
    this.internalCause = cause;
    this.details = details;
  }

  static badRequest(message?: string, cause?: unknown): AppError {
    return new AppError(ErrorCode.BAD_REQUEST, message, undefined, cause);
  }
  static invalidFormat(message?: string): AppError {
    return new AppError(ErrorCode.INVALID_FORMAT, message);
  }
  static fileTooLarge(message?: string): AppError {
    return new AppError(ErrorCode.FILE_TOO_LARGE, message);
  }
  static taskNotFound(message?: string): AppError {
    return new AppError(ErrorCode.TASK_NOT_FOUND, message);
  }
  static taskExpired(message?: string): AppError {
    return new AppError(ErrorCode.TASK_EXPIRED, message);
  }
  static taskConflict(message?: string): AppError {
    return new AppError(ErrorCode.TASK_CONFLICT, message);
  }
  static chunkMissing(message?: string, details?: Record<string, unknown>): AppError {
    return new AppError(ErrorCode.CHUNK_MISSING, message, undefined, undefined, details);
  }
  static chunkHashMismatch(message?: string): AppError {
    return new AppError(ErrorCode.CHUNK_HASH_MISMATCH, message);
  }
  static invalidChunk(message?: string): AppError {
    return new AppError(ErrorCode.INVALID_CHUNK, message);
  }
  static insufficientDiskSpace(message?: string): AppError {
    return new AppError(ErrorCode.INSUFFICIENT_DISK_SPACE, message);
  }
  static unauthorized(message?: string): AppError {
    return new AppError(ErrorCode.UNAUTHORIZED, message);
  }
  static invalidCredentials(message?: string): AppError {
    return new AppError(ErrorCode.INVALID_CREDENTIALS, message);
  }
  static forbidden(message?: string): AppError {
    return new AppError(ErrorCode.FORBIDDEN, message);
  }
  static notFound(message?: string): AppError {
    return new AppError(ErrorCode.NOT_FOUND, message);
  }
  static resourceNotFound(message?: string): AppError {
    return new AppError(ErrorCode.RESOURCE_NOT_FOUND, message);
  }
  static conflict(message?: string): AppError {
    return new AppError(ErrorCode.CONFLICT, message);
  }
  static rateLimited(message?: string): AppError {
    return new AppError(ErrorCode.RATE_LIMITED, message);
  }
  static internal(cause?: unknown, message?: string): AppError {
    return new AppError(ErrorCode.INTERNAL_ERROR, message, 500, cause);
  }
}
