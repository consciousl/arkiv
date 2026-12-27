/**
 * 上传路径判定与上限提示（T-4.2 / FR-12 / §5.1）
 *
 * 前后端共用同一纯函数与配置阈值，避免「前端认为可直传、服务端拒收」：
 * - size > maxFileSizeBytes            → rejected（提示具体上限）
 * - size <= chunkThresholdBytes       → direct
 * - size > chunkThresholdBytes        → chunked（按 chunkSizeBytes 估算总分片数）
 */

export type UploadStrategy = 'direct' | 'chunked' | 'rejected';
export type UploadRejectReason = 'FILE_TOO_LARGE' | 'INVALID_SIZE';

export interface UploadPolicy {
  maxFileSizeBytes: number;
  chunkThresholdBytes: number;
  chunkSizeBytes: number;
}

export interface UploadStrategyDecision {
  strategy: UploadStrategy;
  reason?: UploadRejectReason;
  /** 面向用户的中文原因与处理建议（rejected 时必有） */
  message?: string;
  /** chunked 时的分片大小与总分片数 */
  chunkSizeBytes?: number;
  totalChunks?: number;
  policy: UploadPolicy;
}

/** 将字节数格式化为可读中文提示（保留精确字节数以避免歧义） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const text = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `${text} ${units[unitIndex]}`;
}

/** 统一判定上传路径：服务端与前端必须调用本函数，阈值全部来自配置 */
export function resolveUploadStrategy(size: number, policy: UploadPolicy): UploadStrategyDecision {
  const { maxFileSizeBytes, chunkThresholdBytes, chunkSizeBytes } = policy;
  if (!Number.isFinite(size) || size <= 0) {
    return {
      strategy: 'rejected',
      reason: 'INVALID_SIZE',
      message: '文件内容为空或大小无效，请重新选择文件',
      policy,
    };
  }
  if (size > maxFileSizeBytes) {
    return {
      strategy: 'rejected',
      reason: 'FILE_TOO_LARGE',
      message: `文件大小 ${formatBytes(size)}（${size} 字节）超过单文件上限 ${formatBytes(
        maxFileSizeBytes,
      )}（${maxFileSizeBytes} 字节），请拆分或压缩后再上传`,
      policy,
    };
  }
  if (size <= chunkThresholdBytes) {
    return { strategy: 'direct', policy };
  }
  return {
    strategy: 'chunked',
    chunkSizeBytes,
    totalChunks: Math.ceil(size / chunkSizeBytes),
    policy,
  };
}
