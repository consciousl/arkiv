/**
 * 前后端共享错误码与统一响应体（T-0.7 基线 / T-2.1 完整版 / §6.2 / §6.4）
 *
 * 码值约定：0 成功；负数为纯前端错误；1001～1099 为业务错误；400/401/403/404/405/409/413/429/500 对齐 HTTP 语义。
 * 已有码值保持不变，后续任务只增不改。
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
  INVALID_CHUNK = 1008,
  TASK_EXPIRED = 1009,
  TASK_CONFLICT = 1010,
  INVALID_CREDENTIALS = 1011,
  RESOURCE_NOT_FOUND = 1012,
  NETWORK_ERROR = -1,
  INVALID_RESPONSE = -2,
  UNAUTHORIZED = 401,
  FORBIDDEN = 403,
  NOT_FOUND = 404,
  METHOD_NOT_ALLOWED = 405,
  CONFLICT = 409,
  PAYLOAD_TOO_LARGE = 413,
  RATE_LIMITED = 429,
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
  [ErrorCode.INVALID_CHUNK]: '分片序号或大小不合法，请重新上传该分片',
  [ErrorCode.TASK_EXPIRED]: '上传任务已过期，请重新上传',
  [ErrorCode.TASK_CONFLICT]: '上传任务状态冲突，请刷新后重试',
  [ErrorCode.INVALID_CREDENTIALS]: '账号或密码错误',
  [ErrorCode.RESOURCE_NOT_FOUND]: '资源不存在或已被删除',
  [ErrorCode.NETWORK_ERROR]: '网络连接失败，请检查网络后重试',
  [ErrorCode.INVALID_RESPONSE]: '服务器返回异常，请稍后重试',
  [ErrorCode.UNAUTHORIZED]: '登录已失效，请重新登录',
  [ErrorCode.FORBIDDEN]: '无权执行此操作',
  [ErrorCode.NOT_FOUND]: '请求的资源不存在',
  [ErrorCode.METHOD_NOT_ALLOWED]: '不支持的请求方法',
  [ErrorCode.CONFLICT]: '数据冲突或记录已存在，请检查后重试',
  [ErrorCode.PAYLOAD_TOO_LARGE]: '请求体过大，请减小文件或改用分片上传',
  [ErrorCode.RATE_LIMITED]: '操作过于频繁，请稍后再试',
  [ErrorCode.INTERNAL_ERROR]: '服务器内部错误，请稍后重试',
};

/** 统一响应体结构（T-0.5 client.ts / T-2.1 共用） */
export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

/** 错误码对应的安全中文提示；未知码值一律回退到内部错误提示 */
export function getErrorMessage(code: number): string {
  return ERROR_MESSAGES[code as ErrorCode] ?? ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR];
}
