import { describe, expect, it } from 'vitest';
import { buildChunkPlan, chunkRangeOf, iterateChunkRanges } from './chunk-plan';

describe('chunk-plan', () => {
  it('按分片大小计算总分片数与末片大小', () => {
    const plan = buildChunkPlan(12 * 1024 * 1024 + 3, 5 * 1024 * 1024);
    expect(plan.totalChunks).toBe(3);
    expect(plan.lastChunkSize).toBe(2 * 1024 * 1024 + 3);
  });

  it('分片区间连续覆盖整个文件且无重叠', () => {
    const plan = buildChunkPlan(1000, 256);
    const ranges = [...iterateChunkRanges(plan)];
    expect(ranges).toEqual([
      { index: 0, start: 0, end: 256, size: 256 },
      { index: 1, start: 256, end: 512, size: 256 },
      { index: 2, start: 512, end: 768, size: 256 },
      { index: 3, start: 768, end: 1000, size: 232 },
    ]);
    expect(ranges[0].start).toBe(0);
    expect(ranges[ranges.length - 1].end).toBe(plan.size);
  });

  it('越界索引与非法参数抛错', () => {
    const plan = buildChunkPlan(1000, 256);
    expect(() => chunkRangeOf(plan, 4)).toThrow('分片索引越界');
    expect(() => chunkRangeOf(plan, -1)).toThrow('分片索引越界');
    expect(() => buildChunkPlan(0, 256)).toThrow('文件大小不合法');
    expect(() => buildChunkPlan(1000, 0)).toThrow('分片大小不合法');
  });
});
