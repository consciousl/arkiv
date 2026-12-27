/**
 * 浏览器端 SHA-256 与 file_key 计算（T-4.5 / T-6.1 / §2 文件标识 / FR-18）
 *
 * 与服务端 `FileIdentityService` 共用 `@arkiv/shared` 的 `buildFileKeyInput` 与流式
 * `createSha256`，保证「同一文件前后端算出的 file_key 完全一致」。
 * - `computeIdentityForFile`：直传范围（≤ 分片阈值）的小文件，Web Crypto 一次性摘要；
 * - `computeLargeFileIdentity`：大文件走 Web Worker + `Blob.slice` 分块喂入增量 SHA-256，
 *   计算期间回调进度，主线程不阻塞；无 Worker 环境退化为分块 + 让出事件循环。
 */
import { computeFileKeyWithAsync, createSha256, type FileIdentityInput } from '@arkiv/shared';
import type {
  IdentifyWorkerRequest,
  IdentifyWorkerResponse,
} from '../workers/file-identity.worker';

/** 大文件摘要单次读取块大小（4MB），单次常驻内存仅一个块 */
export const IDENTITY_CHUNK_BYTES = 4 * 1024 * 1024;

export interface FileIdentityProgress {
  percent: number;
  bytesRead: number;
}

export interface FileIdentityResult {
  contentHash: string;
  fileKey: string;
}

export interface LargeFileIdentityOptions {
  chunkBytes?: number;
  signal?: AbortSignal;
  /** 供测试或不支持 Worker 的环境强制走主线程分块降级 */
  forceMainThread?: boolean;
}

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256HexAsync(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bufferToHex(digest);
}

export async function sha256BlobAsync(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return bufferToHex(digest);
}

export async function computeFileKeyAsync(file: FileIdentityInput): Promise<string> {
  return computeFileKeyWithAsync(sha256HexAsync, file);
}

export async function computeIdentityForFile(
  file: Pick<File, 'name' | 'size' | 'lastModified'> & { content: Blob },
): Promise<{ contentHash: string; fileKey: string }> {
  const contentHash = await sha256BlobAsync(file.content);
  const fileKey = await computeFileKeyAsync({
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    contentHash,
  });
  return { contentHash, fileKey };
}

/** 主线程分块降级路径：每读一块让出事件循环，避免长任务卡死页面 */
export async function computeLargeFileIdentityInMainThread(
  file: File,
  onProgress?: (progress: FileIdentityProgress) => void,
  chunkBytes = IDENTITY_CHUNK_BYTES,
  signal?: AbortSignal,
): Promise<FileIdentityResult> {
  const hasher = createSha256();
  const size = file.size;
  let offset = 0;
  while (offset < size) {
    if (signal?.aborted) throw new DOMException('文件识别已取消', 'AbortError');
    const end = Math.min(offset + chunkBytes, size);
    const buffer = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset += buffer.byteLength;
    onProgress?.({
      percent: Math.min(100, Math.round((offset / size) * 100)),
      bytesRead: offset,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (signal?.aborted) throw new DOMException('文件识别已取消', 'AbortError');
  const contentHash = hasher.digestHex();
  const fileKey = await computeFileKeyAsync({
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    contentHash,
  });
  return { contentHash, fileKey };
}

/** 大文件 file_key 计算入口：优先 Web Worker，失败或无 Worker 时降级主线程分块 */
export async function computeLargeFileIdentity(
  file: File,
  onProgress?: (progress: FileIdentityProgress) => void,
  options: LargeFileIdentityOptions = {},
): Promise<FileIdentityResult> {
  const chunkBytes = options.chunkBytes ?? IDENTITY_CHUNK_BYTES;
  const signal = options.signal;
  if (signal?.aborted) throw new DOMException('文件识别已取消', 'AbortError');

  if (typeof Worker === 'undefined' || options.forceMainThread) {
    return computeLargeFileIdentityInMainThread(file, onProgress, chunkBytes, signal);
  }

  return new Promise<FileIdentityResult>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../workers/file-identity.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      void computeLargeFileIdentityInMainThread(file, onProgress, chunkBytes, signal).then(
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
      reject(new DOMException('文件识别已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (event: MessageEvent<IdentifyWorkerResponse>) => {
      const message = event.data;
      if (message.type === 'progress') {
        onProgress?.({ percent: message.percent, bytesRead: message.bytesRead });
      } else if (message.type === 'done') {
        cleanup();
        resolve({ contentHash: message.contentHash, fileKey: message.fileKey });
      } else if (message.type === 'error') {
        cleanup();
        reject(new Error(message.message));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      cleanup();
      reject(new Error(event.message || '文件识别失败，请重试'));
    };

    const request: IdentifyWorkerRequest = { type: 'identity', file, chunkBytes };
    worker.postMessage(request);
  });
}
