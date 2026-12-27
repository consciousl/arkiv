/**
 * 上传队列的纯判定逻辑（T-4.6 / FR-11 / FR-12）：
 * 先按后端下发的扩展名白名单预检，再调用 T-4.2 同源策略决定直传/分片；
 * 分片文件依次进入「正在识别文件」（T-6.1）、「正在计算分片摘要」（T-6.2）、
 * 「正在检查续传」（T-6.3 初始化/秒传判定）与「续传就绪」状态。
 */
import type { DirectUploadResult, UploadConfigResult, UploadStrategyDecision } from '@arkiv/shared';

export type UploadQueueStatus =
  | 'queued'
  | 'identifying'
  | 'hashing'
  | 'initializing'
  | 'identified'
  | 'ready'
  | 'resume_confirm'
  | 'uploading'
  | 'merging'
  | 'paused'
  | 'success'
  | 'failed';

export interface UploadQueueItem {
  id: string;
  file: File;
  name: string;
  size: number;
  status: UploadQueueStatus;
  percent: number;
  message: string;
  /** 是否允许「重试」：仅网络/限流/服务端临时错误可重试，格式校验类失败需先改文件 */
  retryable: boolean;
  decision: UploadStrategyDecision | null;
  /** T-6.1 / T-6.2 大文件识别与分片摘要结果，供后续初始化/上传使用 */
  fileKey?: string;
  contentHash?: string;
  chunkHashes?: string[];
  chunkSize?: number;
  totalChunks?: number;
  /** T-6.3 初始化/续传结果 */
  uploadId?: string;
  uploadedChunkIndexes?: number[];
  pendingChunkIndexes?: number[];
  /** 已成功分片字节数（T-6.4 / T-6.6 进度按字节计算） */
  uploadedBytes?: number;
  /** 实时上传速度（字节/秒）与剩余秒数（T-6.6 / FR-86） */
  speedBytesPerSec?: number;
  remainingSeconds?: number | null;
  /** 暂停原因：断网自动暂停仅在网络恢复后继续，手动暂停需用户点击「继续」（T-6.7） */
  pauseReason?: 'network' | 'manual';
  expiresAt?: string;
  result?: DirectUploadResult;
}

/** 将服务端下发的任务过期时刻格式化为本地中文时间（T-6.9 / §5.1 续传识别） */
export function formatExpiryTime(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

let sequence = 0;

function nextQueueId(): string {
  sequence += 1;
  return `uq-${Date.now()}-${sequence}`;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

/** 将一次选择/拖入的文件转为队列条目，非法文件直接标记 failed 并给出可操作提示 */
export function createQueueItems(
  files: File[],
  config: UploadConfigResult | null,
  decide: (size: number) => UploadStrategyDecision | null,
): UploadQueueItem[] {
  return files.map((file) => {
    const base: UploadQueueItem = {
      id: nextQueueId(),
      file,
      name: file.name,
      size: file.size,
      status: 'queued',
      percent: 0,
      message: '',
      retryable: false,
      decision: null,
    };
    if (!config) {
      return { ...base, status: 'failed', message: '上传配置尚未加载，请稍后重新选择文件' };
    }

    const ext = extensionOf(file.name);
    if (!ext || !config.allowedExtensions.includes(ext)) {
      return {
        ...base,
        status: 'failed',
        message: `不支持的文件类型「${ext || '无扩展名'}」，仅允许 ${config.allowedExtensionsHint}；请另存为上述格式后再上传`,
      };
    }

    const decision = decide(file.size);
    if (!decision) {
      return { ...base, status: 'failed', message: '上传配置尚未加载，请稍后重新选择文件' };
    }
    if (decision.strategy === 'rejected') {
      return {
        ...base,
        decision,
        status: 'failed',
        message: decision.message || '文件不符合上传要求',
      };
    }
    if (decision.strategy === 'chunked') {
      return {
        ...base,
        decision,
        status: 'identifying',
        message: '正在识别文件（计算内容摘要）…',
      };
    }
    return { ...base, decision, retryable: true };
  });
}
