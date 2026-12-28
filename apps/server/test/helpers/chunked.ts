import { createHash } from 'node:crypto';
import type { UploadChunkResult, UploadInitResult, UploadMergeResult } from '@arkiv/shared';
import type { JsonResult, TestClient } from './http';

/** 分片测试样本公共构造与上传辅助（T-14.2 起共用口径：5MB 分片、>20MB 阈值、file_key §2 算法） */

export const MB = 1024 * 1024;
export const CHUNK_SIZE = 5 * MB;
export const LAST_MODIFIED = 1760000000000;

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 生成确定性、内容随标签与偏移变化的测试字节（每 4KB 写入偏移量与标签，避免跨用例撞哈希） */
export function makeDeterministicContent(tag: string, size: number): Buffer {
  const buffer = Buffer.alloc(size);
  const tagBuffer = Buffer.from(tag, 'ascii');
  for (let offset = 0; offset < size; offset += 4096) {
    buffer.writeUInt32BE(offset >>> 0, offset);
    tagBuffer.copy(buffer, offset + 8, 0, Math.min(tagBuffer.length, 4088));
  }
  return buffer;
}

export function splitIntoChunks(content: Buffer, chunkSize = CHUNK_SIZE): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < content.length; offset += chunkSize) {
    chunks.push(content.subarray(offset, Math.min(offset + chunkSize, content.length)));
  }
  return chunks;
}

/** file_key 算法（§2）：sha256(小写文件名|大小|最后修改时间|内容 SHA-256) */
export function computeFileKeyFor(
  name: string,
  size: number,
  lastModified: number,
  contentHash: string,
): string {
  return sha256Hex(
    `${name.trim().toLowerCase()}|${Math.trunc(size)}|${Math.trunc(lastModified)}|${contentHash.trim().toLowerCase()}`,
  );
}

export interface ChunkedFixture {
  name: string;
  mime: string;
  size: number;
  lastModified: number;
  chunkSize: number;
  content: Buffer;
  chunks: Buffer[];
  chunkHashes: string[];
  contentHash: string;
  fileKey: string;
}

export interface BuildChunkedFixtureOptions {
  name?: string;
  mime?: string;
  content?: Buffer;
  size?: number;
  lastModified?: number;
  chunkSize?: number;
}

/** 构造一个可直接初始化的分片样本（默认 `5MB×4 + 4KB = 20,975,616 B`，5 片，`.zip`/`application/zip`） */
export function buildChunkedFixture(
  label: string,
  options: BuildChunkedFixtureOptions = {},
): ChunkedFixture {
  const name = options.name ?? `${label}.zip`;
  const mime = options.mime ?? 'application/zip';
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  const lastModified = options.lastModified ?? LAST_MODIFIED;
  const content =
    options.content ??
    makeDeterministicContent(
      `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      options.size ?? chunkSize * 4 + 4096,
    );
  const chunks = splitIntoChunks(content, chunkSize);
  const contentHash = sha256Hex(content);
  return {
    name,
    mime,
    size: content.length,
    lastModified,
    chunkSize,
    content,
    chunks,
    chunkHashes: chunks.map((chunk) => sha256Hex(chunk)),
    contentHash,
    fileKey: computeFileKeyFor(name, content.length, lastModified, contentHash),
  };
}

export function buildInitPayload(
  fixture: ChunkedFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    fileKey: fixture.fileKey,
    name: fixture.name,
    size: fixture.size,
    mime: fixture.mime,
    lastModified: fixture.lastModified,
    chunkSize: fixture.chunkSize,
    totalChunks: fixture.chunks.length,
    chunkHashes: fixture.chunkHashes,
    ...overrides,
  };
}

export function uploadChunkRequest(
  client: TestClient,
  uploadId: string,
  index: number,
  chunk: Buffer,
  hash: string = sha256Hex(chunk),
): Promise<JsonResult<UploadChunkResult>> {
  return client.postBinary<UploadChunkResult>(
    `/uploads/${uploadId}/chunks?index=${index}&hash=${hash}`,
    chunk,
  );
}

export async function initChunkedUpload(
  client: TestClient,
  fixture: ChunkedFixture,
  overrides: Record<string, unknown> = {},
): Promise<UploadInitResult> {
  const result = await client.post<UploadInitResult>(
    '/uploads/init',
    buildInitPayload(fixture, overrides),
  );
  if (result.status !== 200 || result.body.code !== 0) {
    throw new Error(`分片初始化失败：${result.status} ${result.body.message}`);
  }
  return result.body.data;
}

/** 按序上传全部分片并断言每个分片均被接受 */
export async function uploadAllChunks(
  client: TestClient,
  fixture: ChunkedFixture,
  uploadId: string,
): Promise<void> {
  for (let index = 0; index < fixture.chunks.length; index += 1) {
    const result = await uploadChunkRequest(client, uploadId, index, fixture.chunks[index]);
    if (result.status !== 200 || result.body.code !== 0 || !result.body.data.accepted) {
      throw new Error(`分片 ${index} 上传失败：${result.status} ${result.body.message}`);
    }
  }
}

export function mergeChunks(
  client: TestClient,
  uploadId: string,
  fileHash: string,
  remark?: string,
): Promise<JsonResult<UploadMergeResult>> {
  const body: Record<string, unknown> = { uploadId, fileHash };
  if (remark !== undefined) body.remark = remark;
  return client.post<UploadMergeResult>(`/uploads/${uploadId}/merge`, body);
}
