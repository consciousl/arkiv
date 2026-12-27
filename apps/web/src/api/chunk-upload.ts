/**
 * 分片上传初始化 / 续传入口封装（T-6.3 / FR-80 / FR-82 / FR-85 / §5.5）
 *
 * 统一构造 `POST /api/uploads/init` 请求，返回新任务、未完成任务（含已上传分片索引）
 * 或可秒传三类响应；已上传索引由 `pendingChunkIndexes` 从待传队列剔除。
 */
import {
  ERROR_MESSAGES,
  ErrorCode,
  type UploadCancelResult,
  type UploadChunkResult,
  type UploadInitRequest,
  type UploadInitResult,
} from '@arkiv/shared';
import { ApiError, request } from './client';

export interface UploadChunkOptions {
  uploadId: string;
  index: number;
  hash: string;
  /** 单片字节（由 Blob.slice 按需切出，单片 ≤20MB） */
  blob: Blob;
  signal?: AbortSignal;
}

/** POST /api/uploads/:upload_id/chunks：原始二进制流上传单片 */
export async function uploadChunk(options: UploadChunkOptions): Promise<UploadChunkResult> {
  const { uploadId, index, hash, blob, signal } = options;
  const path = `/api/uploads/${encodeURIComponent(uploadId)}/chunks?index=${index}&hash=${encodeURIComponent(hash)}`;
  // 单片 ≤20MB，读取为 ArrayBuffer 后以原始二进制流提交（避免浏览器 Blob 跨环境兼容问题）
  const body = await blob.arrayBuffer();
  return request<UploadChunkResult>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body,
    signal,
  });
}

export async function initChunkUpload(input: UploadInitRequest): Promise<UploadInitResult> {
  const data = await request<unknown>('/api/uploads/init', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (
    !data ||
    typeof data !== 'object' ||
    typeof (data as UploadInitResult).uploadId !== 'string' ||
    !Array.isArray((data as UploadInitResult).uploadedChunkIndexes) ||
    typeof (data as UploadInitResult).canInstantUpload !== 'boolean'
  ) {
    throw new ApiError(ErrorCode.INVALID_RESPONSE, ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE], 200);
  }
  return data as UploadInitResult;
}

/** POST /api/uploads/:upload_id/cancel：取消上传任务并清理服务端临时分片 */
export async function cancelChunkUpload(uploadId: string): Promise<UploadCancelResult> {
  return request<UploadCancelResult>(`/api/uploads/${encodeURIComponent(uploadId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ uploadId }),
  });
}

/** 从 0..totalChunks-1 中剔除已上传索引，去重并升序返回待传分片索引 */
export function pendingChunkIndexes(
  totalChunks: number,
  uploadedChunkIndexes: readonly number[],
): number[] {
  if (!Number.isInteger(totalChunks) || totalChunks < 0) return [];
  const uploaded = new Set(
    uploadedChunkIndexes.filter(
      (index) => Number.isInteger(index) && index >= 0 && index < totalChunks,
    ),
  );
  const pending: number[] = [];
  for (let index = 0; index < totalChunks; index += 1) {
    if (!uploaded.has(index)) pending.push(index);
  }
  return pending;
}
