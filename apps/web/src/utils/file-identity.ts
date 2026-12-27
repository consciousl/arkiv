/**
 * 浏览器端 SHA-256 与 file_key 计算（T-4.5 / §2 文件标识 / FR-18）
 *
 * 与服务端 `FileIdentityService` 共用 `@arkiv/shared` 的 `buildFileKeyInput`，
 * 使用 Web Crypto 保证「同一文件前后端算出的 file_key 完全一致」。
 * `computeIdentityForFile` 仅用于直传范围（≤ 分片阈值）；大文件由分片链路逐片算摘要。
 */
import { computeFileKeyWithAsync, type FileIdentityInput } from '@arkiv/shared';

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
