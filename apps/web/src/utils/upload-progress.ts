/**
 * 上传进度、速度与剩余时间计算（T-6.6 / FR-86）
 *
 * 进度以「已成功分片字节数 / 总字节数」为准；速度由最近窗口内的字节增量
 * 与时间差计算，暂停时清空样本避免进度虚涨，续传从已有字节继续累计。
 */
export interface UploadProgressSample {
  uploadedBytes: number;
  atMs: number;
}

/** 默认的滑动窗口长度（毫秒） */
export const UPLOAD_SPEED_WINDOW_MS = 5000;

/** 追加一个进度样本，并裁剪掉超出窗口的旧样本（保留窗口起点前一个样本用于差分） */
export function appendProgressSample(
  samples: readonly UploadProgressSample[],
  uploadedBytes: number,
  atMs: number,
  windowMs = UPLOAD_SPEED_WINDOW_MS,
): UploadProgressSample[] {
  const safeBytes = Number.isFinite(uploadedBytes) && uploadedBytes > 0 ? uploadedBytes : 0;
  const next = [...samples, { uploadedBytes: safeBytes, atMs }];
  const cutoff = atMs - windowMs;
  // 保留最后一个早于 cutoff 的样本作为差分起点，避免刚过窗口时速度突变为 0
  let keepFrom = 0;
  for (let i = next.length - 2; i >= 0; i -= 1) {
    if (next[i].atMs < cutoff) {
      keepFrom = i;
      break;
    }
  }
  return next.slice(keepFrom);
}

/** 由窗口内首尾样本计算平均速度（字节/秒）；样本不足时为 0 */
export function speedFromSamples(
  samples: readonly UploadProgressSample[],
  windowMs = UPLOAD_SPEED_WINDOW_MS,
): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  const cutoff = last.atMs - windowMs;
  let first = samples[0];
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    if (samples[i].atMs <= cutoff) {
      first = samples[i];
      break;
    }
  }
  const elapsedMs = last.atMs - first.atMs;
  const deltaBytes = last.uploadedBytes - first.uploadedBytes;
  if (elapsedMs <= 0 || deltaBytes <= 0) return 0;
  return (deltaBytes * 1000) / elapsedMs;
}

/** 剩余秒数（向上取整）；速度为 0 或已完成时返回 null */
export function estimateRemainingSeconds(
  size: number,
  uploadedBytes: number,
  speedBytesPerSec: number,
): number | null {
  if (
    !Number.isFinite(size) ||
    size <= 0 ||
    !Number.isFinite(speedBytesPerSec) ||
    speedBytesPerSec <= 0
  ) {
    return null;
  }
  const remaining = Math.max(0, size - Math.max(0, uploadedBytes));
  if (remaining <= 0) return null;
  return Math.ceil(remaining / speedBytesPerSec);
}

/** 剩余时间中文可读格式 */
export function formatRemainingTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '计算中';
  if (seconds < 60) return `剩余 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) {
    return restSeconds > 0 ? `剩余 ${minutes} 分 ${restSeconds} 秒` : `剩余 ${minutes} 分`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `剩余 ${hours} 小时 ${restMinutes} 分` : `剩余 ${hours} 小时`;
}
