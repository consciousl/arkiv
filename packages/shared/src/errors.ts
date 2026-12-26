/**
 * 前后端共享的基础错误码与统一响应体（§6.2 / T-2.1 基线）。
 *
 * T-2.1 会在不改动已有码值的前提下补齐完整业务错误码表与异常过滤器实现。
 */

export enum ErrorCode {
  SUCCESS = 0,
  BAD_REQUEST = 1001,
  INVALID_FORMAT = 1002,
  FILE_TOO_LARGE = 1003,
  TASK_NOT_FOUND = 1004,
  CHUNK_MISSING = 1005,
  CHUNK_HASH_MISMATCH = 1006,
  INSUFFICIENT_DISK_SPACE = 1007,
  NETWORK_ERROR = -1,
  INVALID_RESPONSE = -2,
  UNAUTHORIZED = 401,
  FORBIDDEN = 403,
  NOT_FOUND = 404,
  INTERNAL_ERROR = 500,
}

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  [ErrorCode.SUCCESS]: '成功',
  [ErrorCode.BAD_REQUEST]: '请求参数不正确，请检查后重试',
  [ErrorCode.INVALID_FORMAT]: '文件格式不在允许范围内',
  [ErrorCode.FILE_TOO_LARGE]: '文件超过大小上限',
  [ErrorCode.TASK_NOT_FOUND]: '上传任务不存在或已过期，请重新上传',
  [ErrorCode.CHUNK_MISSING]: '存在缺失分片，请补传后重试合并',
  [ErrorCode.CHUNK_HASH_MISMATCH]: '分片校验失败，请重新上传该分片',
  [ErrorCode.INSUFFICIENT_DISK_SPACE]: '服务器磁盘空间不足，请稍后重试',
  [ErrorCode.NETWORK_ERROR]: '网络连接失败，请检查网络后重试',
  [ErrorCode.INVALID_RESPONSE]: '服务器返回异常，请稍后重试',
  [ErrorCode.UNAUTHORIZED]: '登录已失效，请重新登录',
  [ErrorCode.FORBIDDEN]: '无权执行此操作',
  [ErrorCode.NOT_FOUND]: '请求的资源不存在',
  [ErrorCode.INTERNAL_ERROR]: '服务器内部错误，请稍后重试',
};

/** 统一响应体结构（T-0.5 client.ts / T-2.1 共用） */
export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}
