/**
 * Web Worker：分块流式计算大文件内容摘要与 file_key（T-6.1 / §2 / §5.2 步骤 1）
 *
 * 主线程只传入 File 引用（结构化克隆不复制文件内容），Worker 通过 `Blob.slice`
 * 逐块读取并喂入增量 SHA-256；同时只持有一个分块的 ArrayBuffer，避免 2GB 文件
 * 阻塞主线程或撑爆内存。
 */
import { computeFileKeyWithAsync, createSha256 } from '@arkiv/shared';

export interface IdentifyWorkerRequest {
  file: File;
  chunkBytes: number;
}

export type IdentifyWorkerResponse =
  | { type: 'progress'; percent: number; bytesRead: number }
  | { type: 'done'; contentHash: string; fileKey: string }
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

async function identify(request: IdentifyWorkerRequest): Promise<void> {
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

scope.onmessage = (event: MessageEvent<IdentifyWorkerRequest>) => {
  void identify(event.data).catch((err: unknown) => {
    scope.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : '文件识别失败，请重试',
    });
  });
};
