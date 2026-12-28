import { describe, expect, it } from 'vitest';
import { formatBytes, resolveUploadStrategy, type UploadPolicy } from './upload-policy';

const POLICY: UploadPolicy = {
  maxFileSizeBytes: 2 * 1024 * 1024 * 1024,
  chunkThresholdBytes: 20 * 1024 * 1024,
  chunkSizeBytes: 5 * 1024 * 1024,
};

describe('formatBytes', () => {
  it('按字节/KB/MB/GB 输出并保留两位小数', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.50 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2 GB');
  });

  it('非法值给出中文兜底', () => {
    expect(formatBytes(-1)).toBe('未知大小');
    expect(formatBytes(Number.NaN)).toBe('未知大小');
  });
});

describe('resolveUploadStrategy', () => {
  it('小于等于阈值走直传，大于阈值自动分片', () => {
    expect(resolveUploadStrategy(POLICY.chunkThresholdBytes, POLICY).strategy).toBe('direct');
    const chunked = resolveUploadStrategy(POLICY.chunkThresholdBytes + 1, POLICY);
    expect(chunked.strategy).toBe('chunked');
    expect(chunked.chunkSizeBytes).toBe(POLICY.chunkSizeBytes);
    expect(chunked.totalChunks).toBe(5);
  });

  it('超过单文件上限时拒绝并附带中文上限提示', () => {
    const decision = resolveUploadStrategy(POLICY.maxFileSizeBytes + 1, POLICY);
    expect(decision.strategy).toBe('rejected');
    expect(decision.reason).toBe('FILE_TOO_LARGE');
    expect(decision.message).toContain('超过单文件上限');
    expect(decision.message).toContain('2 GB');
  });

  it('空文件或非法大小拒绝', () => {
    expect(resolveUploadStrategy(0, POLICY)).toMatchObject({
      strategy: 'rejected',
      reason: 'INVALID_SIZE',
    });
    expect(resolveUploadStrategy(Number.NaN, POLICY).reason).toBe('INVALID_SIZE');
  });
});
