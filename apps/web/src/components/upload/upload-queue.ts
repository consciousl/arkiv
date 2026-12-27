/**
 * 上传队列的纯判定逻辑（T-4.6 / FR-11 / FR-12）：
 * 先按后端下发的扩展名白名单预检，再调用 T-4.2 同源策略决定直传/分片；
 * 分片链路在阶段 5/6 落地，本任务只做明确分流与提示，不提前实现分片上传。
 */
import { formatBytes, type DirectUploadResult, type UploadConfigResult } from '@arkiv/shared';
import type { UploadStrategyDecision } from '@arkiv/shared';

export type UploadQueueStatus = 'queued' | 'uploading' | 'success' | 'failed';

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
  result?: DirectUploadResult;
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
        status: 'failed',
        message: `文件大小 ${formatBytes(file.size)} 超过直传阈值 ${formatBytes(
          config.chunkThresholdBytes,
        )}，需走分片上传；分片链路将在后续任务接入`,
      };
    }
    return { ...base, decision, retryable: true };
  });
}
