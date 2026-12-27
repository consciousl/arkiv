/**
 * 分片切割与每片摘要计算（T-6.2 / §5.2 步骤 1/4 / FR-80）
 *
 * 仅用 `Blob.slice` 逐片读取（单片 ≤20MB），逐片用 Web Crypto 计算 SHA-256；
 * 优先在 Web Worker 执行，无 Worker 或构造失败时降级主线程逐片 + 让出事件循环。
 */
import { buildChunkPlan, iterateChunkRanges, type ChunkPlan, type ChunkRange } from './chunk-plan';
import type {
  ChunkHashesWorkerRequest,
  IdentifyWorkerResponse,
} from '../workers/file-identity.worker';

export interface ChunkHashesProgress {
  completed: number;
  total: number;
  percent: number;
}

export interface ChunkHashesResult {
  plan: ChunkPlan;
  ranges: ChunkRange[];
  chunkHashes: string[];
}

export interface ChunkHashesOptions {
  signal?: AbortSignal;
  /** 供测试或不支持 Worker 的环境强制走主线程降级 */
  forceMainThread?: boolean;
}

async function sha256BufferAsync(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function computeChunkHashesInMainThread(
  file: File,
  chunkSize: number,
  onProgress?: (progress: ChunkHashesProgress) => void,
  signal?: AbortSignal,
): Promise<ChunkHashesResult> {
  const plan = buildChunkPlan(file.size, chunkSize);
  const ranges: ChunkRange[] = [];
  const chunkHashes: string[] = [];
  for (const range of iterateChunkRanges(plan)) {
    if (signal?.aborted) throw new DOMException('分片摘要计算已取消', 'AbortError');
    const buffer = await file.slice(range.start, range.end).arrayBuffer();
    chunkHashes.push(await sha256BufferAsync(buffer));
    ranges.push(range);
    onProgress?.({
      completed: ranges.length,
      total: plan.totalChunks,
      percent: Math.min(100, Math.round((ranges.length / plan.totalChunks) * 100)),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return { plan, ranges, chunkHashes };
}

export async function computeChunkHashes(
  file: File,
  chunkSize: number,
  onProgress?: (progress: ChunkHashesProgress) => void,
  options: ChunkHashesOptions = {},
): Promise<ChunkHashesResult> {
  const signal = options.signal;
  if (signal?.aborted) throw new DOMException('分片摘要计算已取消', 'AbortError');
  // 提前校验分片计划，避免无效配置进入 Worker
  buildChunkPlan(file.size, chunkSize);

  if (typeof Worker === 'undefined' || options.forceMainThread) {
    return computeChunkHashesInMainThread(file, chunkSize, onProgress, signal);
  }

  return new Promise<ChunkHashesResult>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../workers/file-identity.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      void computeChunkHashesInMainThread(file, chunkSize, onProgress, signal).then(
        resolve,
        reject,
      );
      return;
    }

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('分片摘要计算已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<IdentifyWorkerResponse>) => {
      const message = event.data;
      if (message.type === 'chunk_progress') {
        onProgress?.({
          completed: message.completed,
          total: message.total,
          percent: Math.min(100, Math.round((message.completed / message.total) * 100)),
        });
      } else if (message.type === 'chunk_done') {
        cleanup();
        const plan = buildChunkPlan(file.size, message.chunkSize);
        resolve({
          plan,
          ranges: Array.from(iterateChunkRanges(plan)),
          chunkHashes: message.chunkHashes,
        });
      } else if (message.type === 'error') {
        cleanup();
        reject(new Error(message.message));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      cleanup();
      reject(new Error(event.message || '分片摘要计算失败，请重试'));
    };

    const request: ChunkHashesWorkerRequest = { type: 'chunkHashes', file, chunkSize };
    worker.postMessage(request);
  });
}
