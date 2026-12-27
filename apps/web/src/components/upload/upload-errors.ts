/**
 * 上传失败的具体可操作中文提示（T-4.7 / FR-13 / §6.6）
 * 按错误码给出「原因 + 当前上限/允许扩展名 + 怎么改」，不暴露堆栈、SQL 或磁盘路径。
 */
import { ERROR_MESSAGES, ErrorCode, formatBytes, type UploadConfigResult } from '@arkiv/shared';
import { ApiError } from '../../api/client';

export function describeUploadError(
  err: unknown,
  config: UploadConfigResult | null,
  fileName: string,
): string {
  const allowed = config?.allowedExtensionsHint ?? '';
  const max = config ? formatBytes(config.maxFileSizeBytes) : '配置上限';
  const serverMessage = err instanceof ApiError ? err.message : '';

  if (err instanceof ApiError) {
    switch (err.code) {
      case ErrorCode.FILE_TOO_LARGE:
      case ErrorCode.PAYLOAD_TOO_LARGE:
        return `「${fileName}」超过单文件上限 ${max}；请拆分或压缩后再上传${allowed ? `（当前支持：${allowed}）` : ''}`;
      case ErrorCode.INVALID_FORMAT:
        return decorateFormatMessage(
          serverMessage || ERROR_MESSAGES[ErrorCode.INVALID_FORMAT],
          allowed,
        );
      case ErrorCode.RATE_LIMITED:
        return '上传过于频繁，请稍后再试（约 1 分钟后点击「重试」）';
      case ErrorCode.UNAUTHORIZED:
        return '登录已失效，请重新登录后再上传';
      case ErrorCode.FORBIDDEN:
        return '上传请求被安全策略拒绝，请刷新页面后重试';
      case ErrorCode.NETWORK_ERROR:
        return serverMessage || ERROR_MESSAGES[ErrorCode.NETWORK_ERROR];
      case ErrorCode.CONFLICT:
        return serverMessage || '相同文件已存在，无需重复上传';
      default:
        return serverMessage
          ? `${serverMessage}${err.code >= 500 ? '；请稍后点击「重试」' : ''}`
          : ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR];
    }
  }
  return '上传失败，请点击「重试」；若持续失败请检查文件是否损坏';
}

/** 格式/大小/冲突类失败需要用户先修改文件，重试不会成功；其余（网络、限流、5xx）可重试 */
export function isRetryableUploadError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return ![
    ErrorCode.INVALID_FORMAT,
    ErrorCode.FILE_TOO_LARGE,
    ErrorCode.PAYLOAD_TOO_LARGE,
    ErrorCode.CONFLICT,
    ErrorCode.FORBIDDEN,
    ErrorCode.UNAUTHORIZED,
  ].includes(err.code);
}

function decorateFormatMessage(message: string, allowed: string): string {
  const hint = allowed
    ? `当前支持：${allowed}；请将文件另存为上述格式后重试`
    : '请另存为允许的格式后重试';
  // 服务端 T-2.9 已给出具体原因与另存/重新导出建议时不重复拼接
  if (message.includes('另存') || message.includes('重新导出')) return message;
  if (message.includes('当前支持') || message.includes('当前允许')) {
    return `${message}；请将文件另存为上述格式后重试`;
  }
  return `${message}；${hint}`;
}
