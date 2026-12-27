/**
 * Web Worker：分块流式计算大文件内容摘要、file_key 与每片摘要（T-6.1 / T-6.2）
 *
 * 主线程只传入 File 引用（结构化克隆不复制文件内容），Worker 通过 `Blob.slice`
 * 逐块读取；单次仅持有一个分块的 ArrayBuffer，避免 2GB 文件阻塞主线程或撑爆内存。
 */
import { computeFileKeyWithAsync, createSha256 } from '@arkiv/shared';

export interface IdentityWorkerRequest {
  type: 'identity';
  file: File;
  chunkBytes: number;
}

export interface ChunkHashesWorkerRequest {
  type: 'chunkHashes';
  file: File;
  chunkSize: number;
}

export type IdentifyWorkerRequest = IdentityWorkerRequest | ChunkHashesWorkerRequest;

export type IdentifyWorkerResponse =
  | { type: 'progress'; percent: number; bytesRead: number }
  | { type: 'done'; contentHash: string; fileKey: string }
  | { type: 'chunk_progress'; completed: number; total: number }
  | { type: 'chunk_done'; totalChunks: number; chunkSize: number; chunkHashes: string[] }
  | { type: 'error'; message: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<IdentifyWorkerRequest>) => void) | null;
  postMessage: (message: IdentifyWorkerResponse) => void;
};

const scope = self as unknown as WorkerScope;

async function sha256HexAsync(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256BufferAsync(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function identify(request: IdentityWorkerRequest): Promise<void> {
  const { file, chunkBytes } = request;
  const hasher = createSha256();
  const size = file.size;
  let offset = 0;

  while (offset < size) {
    const end = Math.min(offset + chunkBytes, size);
    const buffer = await file.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset += buffer.byteLength;
    scope.postMessage({
      type: 'progress',
      percent: Math.min(100, Math.round((offset / size) * 100)),
      bytesRead: offset,
    });
  }

  const contentHash = hasher.digestHex();
  const fileKey = await computeFileKeyWithAsync(sha256HexAsync, {
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    contentHash,
  });
  scope.postMessage({ type: 'done', contentHash, fileKey });
}

async function computeChunkHashes(request: ChunkHashesWorkerRequest): Promise<void> {
  const { file, chunkSize } = request;
  const totalChunks = Math.ceil(file.size / chunkSize);
  const chunkHashes: string[] = [];
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const buffer = await file.slice(start, end).arrayBuffer();
    chunkHashes.push(await sha256BufferAsync(buffer));
    scope.postMessage({ type: 'chunk_progress', completed: index + 1, total: totalChunks });
  }
  scope.postMessage({ type: 'chunk_done', totalChunks, chunkSize, chunkHashes });
}

scope.onmessage = (event: MessageEvent<IdentifyWorkerRequest>) => {
  const request = event.data;
  const task = request.type === 'chunkHashes' ? computeChunkHashes(request) : identify(request);
  void task.catch((err: unknown) => {
    scope.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : '文件识别失败，请重试',
    });
  });
};
