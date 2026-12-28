import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode, type DirectUploadResult, type UploadInitResult } from '@arkiv/shared';
import {
  cleanupTestUsers,
  createTestClient,
  createTestUser,
  queryRows,
  startTestServer,
  uniqueUsername,
  type TestClient,
  type TestServer,
  type TestUser,
} from './helpers';
import {
  buildChunkedFixture,
  CHUNK_SIZE,
  computeFileKeyFor,
  initChunkedUpload,
  LAST_MODIFIED,
  makeDeterministicContent,
  MB,
  mergeChunks,
  sha256Hex,
  uploadAllChunks,
  uploadChunkRequest,
} from './helpers/chunked';

/**
 * T-14.4 下载字节一致性测试（§6.4 / §8.6 / FR-40 / FR-43 / FR-44）
 *
 * 覆盖：直传与分片两条链路上传后下载，SHA-256 与源文件一致；原始文件名（RFC 5987）还原；
 * 单段 Range 首/中/尾/open-ended/后缀/末端越界、越界 416、格式非法 400、多段忽略、If-Range 命中与不命中；
 * 默认缩比大样本为 5MB×4+4KB（20,975,616 B），另提供 `ARKIV_TEST_LARGE_DOWNLOAD=1` 时运行的 2GB 流式一致性用例。
 */

const runPrefix = `__test_t144_${Date.now()}_${process.pid}_`;
const DIRECT_NAME = '归档 报告 (最终版).txt';
const CHUNKED_NAME = '分片 大文件 (测试).zip';
const CHUNKED_SIZE = CHUNK_SIZE * 4 + 4096; // 20,975,616 B，5 片
const LARGE_ENABLED = process.env.ARKIV_TEST_LARGE_DOWNLOAD === '1';
const LARGE_SIZE = 2 * 1024 * MB; // 2GB = 2,147,483,648 B（单文件上限）
const LARGE_NAME = '2gb-archive.zip';

let server: TestServer;
let user: TestUser;

function makeDirectContent(): Buffer {
  let text = '';
  for (let index = 0; text.length < 120_000; index += 1) {
    text += `第 ${index} 行：Arkiv 下载一致性测试内容 abcdefghijklmnopqrstuvwxyz 0123456789\n`;
  }
  return Buffer.from(text, 'utf8');
}

async function uploadDirect(
  client: TestClient,
  filename: string,
  content: Buffer,
  mime = 'text/plain',
): Promise<DirectUploadResult> {
  const form = new FormData();
  form.append('file', new Blob([content], { type: mime }), filename);
  const result = await client.postForm<DirectUploadResult>('/uploads/direct', form);
  expect(result.status).toBe(200);
  expect(result.body.code).toBe(ErrorCode.SUCCESS);
  return result.body.data;
}

interface DownloadResult {
  status: number;
  headers: Headers;
  buffer: Buffer;
}

async function download(
  client: TestClient,
  resourceId: string,
  headers: Record<string, string> = {},
): Promise<DownloadResult> {
  const response = await client.download(`/resources/${resourceId}/download`, headers);
  const buffer = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, buffer };
}

function expectAttachmentDisposition(headers: Headers, originalName: string): void {
  const disposition = headers.get('content-disposition') ?? '';
  expect(disposition.startsWith('attachment;')).toBe(true);
  expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(originalName)}`);
  expect(/filename="[^"]*"/.test(disposition)).toBe(true);
}

interface RangeCase {
  range: string;
  start: number;
  end: number;
}

async function expectPartialRange(
  client: TestClient,
  resourceId: string,
  expected: Buffer,
  rangeCase: RangeCase,
): Promise<void> {
  const { range, start, end } = rangeCase;
  const result = await download(client, resourceId, { Range: range });
  expect(result.status).toBe(206);
  expect(result.headers.get('content-range')).toBe(`bytes ${start}-${end}/${expected.length}`);
  expect(result.headers.get('content-length')).toBe(String(end - start + 1));
  expect(result.headers.get('accept-ranges')).toBe('bytes');
  expect(result.headers.get('content-type')).not.toBeNull();
  expect(result.buffer.length).toBe(end - start + 1);
  expect(result.buffer.equals(expected.subarray(start, end + 1))).toBe(true);
}

/** 2GB 大样本分片内容：宽 4 字节字按（块号、块内字序号）确定性生成，可按块重建 */
function largeChunkBuffer(index: number, size: number): Buffer {
  const buffer = Buffer.alloc(size);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const base = Math.imul(index + 1, 2654435761) >>> 0;
  for (let offset = 0; offset + 4 <= size; offset += 4) {
    view.setUint32(offset, (base + Math.imul(offset >>> 2, 40503)) >>> 0);
  }
  return buffer;
}

describe('T-14.4 下载字节一致性', () => {
  beforeAll(async () => {
    server = await startTestServer();
    user = await createTestUser({ username: uniqueUsername('t144', runPrefix) });
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
    await cleanupTestUsers(runPrefix);
  });

  it('直传链路：全量下载字节与原文件名一致；Range 首/中/尾/开区间/后缀/越界/多段/If-Range 正确', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);
    const content = makeDirectContent();
    const sourceHash = sha256Hex(content);

    const resource = await uploadDirect(client, DIRECT_NAME, content);
    expect(resource.originalName).toBe(DIRECT_NAME);
    expect(resource.size).toBe(content.length);
    expect(resource.sha256).toBe(sourceHash);

    // 全量下载：字节、摘要、长度、文件名与响应头
    const full = await download(client, resource.id);
    expect(full.status).toBe(200);
    expect(full.buffer.length).toBe(content.length);
    expect(full.buffer.equals(content)).toBe(true);
    expect(sha256Hex(full.buffer)).toBe(sourceHash);
    expect(full.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(full.headers.get('content-length')).toBe(String(content.length));
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('cache-control')).toBe('private, no-store');
    expect(full.headers.get('etag')).toBe(`"${sourceHash}"`);
    expect(full.headers.get('x-content-type-options')).toBe('nosniff');
    expect(full.headers.get('content-range')).toBeNull();
    expectAttachmentDisposition(full.headers, DIRECT_NAME);

    // 库中登记的摘要与磁盘文件一致
    const [row] = await queryRows<{ content_hash: string; relative_path: string }>(
      'SELECT content_hash, relative_path FROM resources WHERE id = ?',
      [resource.id],
    );
    expect(row.content_hash).toBe(sourceHash);
    expect(sha256Hex(readFileSync(join(server.storageRoot, row.relative_path)))).toBe(sourceHash);

    const size = content.length;
    const ranges: RangeCase[] = [
      { range: 'bytes=0-0', start: 0, end: 0 },
      { range: 'bytes=0-99', start: 0, end: 99 },
      { range: 'bytes=1000-1999', start: 1000, end: 1999 },
      { range: `bytes=${size - 128}-${size - 1}`, start: size - 128, end: size - 1 },
      { range: `bytes=${size - 1}-${size - 1}`, start: size - 1, end: size - 1 },
      // open-ended：省略结束位
      { range: `bytes=${size - 64}-`, start: size - 64, end: size - 1 },
      // 后缀范围：取末尾 N 字节
      { range: 'bytes=-32', start: size - 32, end: size - 1 },
      // 结束位超出文件长度：按文件末尾截断
      { range: `bytes=${size - 10}-${size + 500}`, start: size - 10, end: size - 1 },
    ];
    for (const rangeCase of ranges) {
      await expectPartialRange(client, resource.id, content, rangeCase);
    }

    // 越界 Range：416 + Content-Range: bytes */size + ETag，空响应体
    for (const range of [`bytes=${size}-`, `bytes=${size + 1000}-${size + 2000}`]) {
      const unsatisfiable = await download(client, resource.id, { Range: range });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers.get('content-range')).toBe(`bytes */${size}`);
      expect(unsatisfiable.headers.get('accept-ranges')).toBe('bytes');
      expect(unsatisfiable.headers.get('etag')).toBe(`"${sourceHash}"`);
      expect(unsatisfiable.buffer.length).toBe(0);
    }

    // 格式非法的 Range：400 + 统一错误体（不泄露堆栈/路径）
    for (const badRange of ['bytes=abc-def', 'bytes=50-10']) {
      const invalid = await client.download(`/resources/${resource.id}/download`, {
        Range: badRange,
      });
      expect(invalid.status).toBe(400);
      const body = (await invalid.json()) as { code: number; message: string };
      expect(body.code).toBe(ErrorCode.BAD_REQUEST);
      expect(body.message).not.toMatch(/at |\\|\/E:/);
    }

    // 多段 Range：本版忽略 Range 返回完整 200
    const multi = await download(client, resource.id, { Range: 'bytes=0-9,20-29' });
    expect(multi.status).toBe(200);
    expect(multi.headers.get('content-range')).toBeNull();
    expect(multi.buffer.equals(content)).toBe(true);

    // If-Range：与 ETag 一致时允许 206；不匹配或弱标签时返回完整 200
    const ifRangeHit = await download(client, resource.id, {
      Range: 'bytes=0-49',
      'If-Range': `"${sourceHash}"`,
    });
    expect(ifRangeHit.status).toBe(206);
    expect(ifRangeHit.headers.get('content-range')).toBe(`bytes 0-49/${size}`);
    expect(ifRangeHit.buffer.equals(content.subarray(0, 50))).toBe(true);

    for (const staleEtag of [`"${'0'.repeat(64)}"`, `W/"${sourceHash}"`]) {
      const ifRangeMiss = await download(client, resource.id, {
        Range: 'bytes=0-49',
        'If-Range': staleEtag,
      });
      expect(ifRangeMiss.status).toBe(200);
      expect(ifRangeMiss.buffer.equals(content)).toBe(true);
    }

    // 重复下载稳定（无状态、不污染内容）
    const again = await download(client, resource.id);
    expect(again.status).toBe(200);
    expect(sha256Hex(again.buffer)).toBe(sourceHash);
  });

  it('分片链路：合并后下载字节与源文件一致、原文件名还原、Range 跨分片边界与越界正确', async () => {
    const client = createTestClient(server);
    await client.loginAs(user);

    // 构造以 ZIP 文件头开头的确定性大样本（5MB×4 + 4KB）
    const content = makeDeterministicContent(`dl-${Date.now()}`, CHUNKED_SIZE);
    Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(content, 0);
    const fixture = buildChunkedFixture('download', {
      name: CHUNKED_NAME,
      mime: 'application/zip',
      content,
    });
    expect(fixture.chunks).toHaveLength(5);

    const task = await initChunkedUpload(client, fixture);
    await uploadAllChunks(client, fixture, task.uploadId);
    const merged = await mergeChunks(client, task.uploadId, fixture.contentHash);
    expect(merged.status).toBe(200);
    expect(merged.body.code).toBe(ErrorCode.SUCCESS);
    expect(merged.body.data.size).toBe(CHUNKED_SIZE);
    expect(merged.body.data.sha256).toBe(fixture.contentHash);
    const resourceId = merged.body.data.resource.id;
    expect(merged.body.data.resource.originalName).toBe(CHUNKED_NAME);
    expect(existsSync(join(server.tempRoot, task.uploadId))).toBe(false);

    // 全量下载：字节与源文件、合并摘要一致；原始中文文件名还原
    const full = await download(client, resourceId);
    expect(full.status).toBe(200);
    expect(full.buffer.length).toBe(CHUNKED_SIZE);
    expect(sha256Hex(full.buffer)).toBe(fixture.contentHash);
    expect(full.buffer.equals(fixture.content)).toBe(true);
    expect(full.headers.get('content-type')).toBe('application/zip');
    expect(full.headers.get('content-length')).toBe(String(CHUNKED_SIZE));
    expect(full.headers.get('etag')).toBe(`"${fixture.contentHash}"`);
    expectAttachmentDisposition(full.headers, CHUNKED_NAME);

    // Range：头部、跨分片边界（第 0/1 片交界处）、尾部、open-ended 末字节
    const size = CHUNKED_SIZE;
    const rangeCases: RangeCase[] = [
      { range: 'bytes=0-99', start: 0, end: 99 },
      {
        range: `bytes=${CHUNK_SIZE - 16}-${CHUNK_SIZE + 15}`,
        start: CHUNK_SIZE - 16,
        end: CHUNK_SIZE + 15,
      },
      { range: `bytes=${size - 100}-${size - 1}`, start: size - 100, end: size - 1 },
      { range: `bytes=${size - 1}-`, start: size - 1, end: size - 1 },
    ];
    for (const rangeCase of rangeCases) {
      await expectPartialRange(client, resourceId, content, rangeCase);
    }

    // 越界：416 + Content-Range: bytes */size
    const outOfRange = await download(client, resourceId, { Range: `bytes=${size}-` });
    expect(outOfRange.status).toBe(416);
    expect(outOfRange.headers.get('content-range')).toBe(`bytes */${size}`);
    expect(outOfRange.buffer.length).toBe(0);

    // 分片文件在磁盘上的最终文件与下载字节摘要一致
    const [row] = await queryRows<{ relative_path: string }>(
      'SELECT relative_path FROM resources WHERE id = ?',
      [resourceId],
    );
    expect(sha256Hex(readFileSync(join(server.storageRoot, row.relative_path)))).toBe(
      fixture.contentHash,
    );
  });

  it.skipIf(!LARGE_ENABLED)(
    '2GB 大样本（可选）：分片上传 2GB 后全量流式下载 SHA-256 与源文件一致，中段 Range 正确',
    async () => {
      const client = createTestClient(server);
      await client.loginAs(user);

      const totalChunks = Math.ceil(LARGE_SIZE / CHUNK_SIZE);
      expect(totalChunks).toBe(410);
      const chunkHashes: string[] = [];
      const totalHash = createHash('sha256');
      for (let index = 0; index < totalChunks; index += 1) {
        const size = index === totalChunks - 1 ? LARGE_SIZE - index * CHUNK_SIZE : CHUNK_SIZE;
        const buffer = largeChunkBuffer(index, size);
        totalHash.update(buffer);
        chunkHashes.push(sha256Hex(buffer));
      }
      const contentHash = totalHash.digest('hex');
      const fileKey = computeFileKeyFor(LARGE_NAME, LARGE_SIZE, LAST_MODIFIED, contentHash);

      const initResult = await client.post<UploadInitResult>('/uploads/init', {
        fileKey,
        name: LARGE_NAME,
        size: LARGE_SIZE,
        mime: 'application/zip',
        lastModified: LAST_MODIFIED,
        chunkSize: CHUNK_SIZE,
        totalChunks,
        chunkHashes,
      });
      expect(initResult.status).toBe(200);
      expect(initResult.body.code).toBe(ErrorCode.SUCCESS);
      const uploadId = initResult.body.data.uploadId;

      for (let index = 0; index < totalChunks; index += 1) {
        const size = index === totalChunks - 1 ? LARGE_SIZE - index * CHUNK_SIZE : CHUNK_SIZE;
        const buffer = largeChunkBuffer(index, size);
        const uploaded = await uploadChunkRequest(
          client,
          uploadId,
          index,
          buffer,
          chunkHashes[index],
        );
        expect(uploaded.status).toBe(200);
        expect(uploaded.body.data.accepted).toBe(true);
      }

      const merged = await mergeChunks(client, uploadId, contentHash, '2GB 下载一致性');
      expect(merged.status).toBe(200);
      expect(merged.body.code).toBe(ErrorCode.SUCCESS);
      expect(merged.body.data.size).toBe(LARGE_SIZE);
      expect(merged.body.data.sha256).toBe(contentHash);
      const resourceId = merged.body.data.resource.id;

      // 全量下载：边读边摘要，不整文件入内存
      const response = await client.download(`/resources/${resourceId}/download`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(LARGE_SIZE));
      expect(response.headers.get('etag')).toBe(`"${contentHash}"`);
      expectAttachmentDisposition(response.headers, LARGE_NAME);
      if (!response.body) throw new Error('下载响应缺少可读流');
      const digest = createHash('sha256');
      let received = 0;
      for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
        received += piece.byteLength;
        digest.update(piece);
      }
      expect(received).toBe(LARGE_SIZE);
      expect(digest.digest('hex')).toBe(contentHash);

      // 1GB 偏移处的单段 Range：跨分片边界计算期望字节
      const start = 1024 * MB;
      const end = start + 79;
      const chunkIndex = Math.floor(start / CHUNK_SIZE);
      const offsetInChunk = start - chunkIndex * CHUNK_SIZE;
      const expected = largeChunkBuffer(chunkIndex, CHUNK_SIZE).subarray(
        offsetInChunk,
        offsetInChunk + (end - start + 1),
      );
      const ranged = await download(client, resourceId, { Range: `bytes=${start}-${end}` });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-range')).toBe(`bytes ${start}-${end}/${LARGE_SIZE}`);
      expect(ranged.buffer.equals(expected)).toBe(true);
    },
    600_000,
  );
});
