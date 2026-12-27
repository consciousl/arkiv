/**
 * 并发分片池（T-6.4 / §5.1 并发分片数 / §5.4 背压）
 *
 * 以有限数量的常驻工作槽从待传队列取片，避免 2GB 文件一次性发出数百个请求；
 * 单片失败可回队并继续处理其他分片；取消时通过 AbortSignal 停止取新片并中止在途请求。
 */
export interface ChunkPoolOptions {
  /** 单片成功回调（用于累加已成功分片字节数与更新进度） */
  onSuccess?: (index: number) => void;
  /**
   * 单片失败回调；返回 true 表示将该片重新入队（置于队尾，不阻塞其他分片）。
   * 默认不回队，由调用方决定重试策略（T-6.5）。
   */
  onFailure?: (index: number, error: unknown) => boolean | void;
  onStart?: (index: number) => void;
  signal?: AbortSignal;
}

export interface ChunkPoolResult {
  succeeded: number[];
  failed: Array<{ index: number; error: unknown }>;
  cancelled: boolean;
}

export function normalizeConcurrency(concurrency: number): number {
  if (!Number.isFinite(concurrency)) return 4;
  return Math.max(1, Math.min(32, Math.trunc(concurrency)));
}

export async function runChunkPool(
  indexes: readonly number[],
  concurrency: number,
  worker: (index: number) => Promise<void>,
  options: ChunkPoolOptions = {},
): Promise<ChunkPoolResult> {
  const queue = [...indexes];
  const succeeded: number[] = [];
  const failed: Array<{ index: number; error: unknown }> = [];
  const slots = Math.min(normalizeConcurrency(concurrency), Math.max(1, queue.length));
  const signal = options.signal;

  const takeNext = (): number | undefined => {
    while (queue.length > 0) {
      const index = queue.shift();
      if (index !== undefined) return index;
    }
    return undefined;
  };

  const runSlot = async (): Promise<void> => {
    while (!signal?.aborted) {
      const index = takeNext();
      if (index === undefined) return;
      options.onStart?.(index);
      try {
        await worker(index);
        succeeded.push(index);
        options.onSuccess?.(index);
      } catch (error) {
        if (signal?.aborted) return;
        const requeue = options.onFailure?.(index, error);
        if (requeue === true) queue.push(index);
        else failed.push({ index, error });
      }
    }
  };

  await Promise.all(Array.from({ length: slots }, () => runSlot()));
  return { succeeded, failed, cancelled: Boolean(signal?.aborted) };
}
