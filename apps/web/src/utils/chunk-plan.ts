/**
 * 分片切割计划（T-6.2 / §5.2 步骤 1/4）
 *
 * 按后端下发的 `chunkSizeBytes` 计算每片索引与字节区间；仅保存轻量区间描述，
 * 真实字节通过 `Blob.slice(start, end)` 按需读取，不将整文件读入内存。
 */
export interface ChunkRange {
  index: number;
  start: number;
  end: number;
  size: number;
}

export interface ChunkPlan {
  size: number;
  chunkSize: number;
  totalChunks: number;
  /** 末片大小（= size - (totalChunks - 1) * chunkSize） */
  lastChunkSize: number;
}

export function buildChunkPlan(size: number, chunkSize: number): ChunkPlan {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error('文件大小不合法，无法计算分片');
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error('分片大小不合法，无法计算分片');
  }
  const totalChunks = Math.ceil(size / chunkSize);
  const lastChunkSize = size - (totalChunks - 1) * chunkSize;
  return { size, chunkSize, totalChunks, lastChunkSize };
}

/** 取指定分片索引的字节区间；索引越界抛错 */
export function chunkRangeOf(plan: ChunkPlan, index: number): ChunkRange {
  if (!Number.isInteger(index) || index < 0 || index >= plan.totalChunks) {
    throw new Error(`分片索引越界：${index}（共 ${plan.totalChunks} 片）`);
  }
  const start = index * plan.chunkSize;
  const end = Math.min(start + plan.chunkSize, plan.size);
  return { index, start, end, size: end - start };
}

/** 顺序遍历所有分片区间（惰性生成，2GB / 5MB 也不会预分配大量字节） */
export function* iterateChunkRanges(plan: ChunkPlan): Generator<ChunkRange> {
  for (let index = 0; index < plan.totalChunks; index += 1) {
    yield chunkRangeOf(plan, index);
  }
}
