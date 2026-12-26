import { ERROR_MESSAGES, ErrorCode, type ApiResponse } from '@arkiv/shared';

/** 统一成功响应构造（T-2.1 / §6.2） */
export function ok<T>(data: T): ApiResponse<T> {
  return { code: ErrorCode.SUCCESS, message: ERROR_MESSAGES[ErrorCode.SUCCESS], data };
}
