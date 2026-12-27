/**
 * 并发分片池（T-6.4 / T-6.5 / §5.1 并发分片数 / §5.4 背压 / FR-86）
 *
 * 以有限数量的常驻工作槽从待传队列取片，避免 2GB 文件一次性发出数百个请求；
 * 单片失败按 `maxRetries` 与指数退避回队至队尾（只占用当前工作槽，不阻塞其他分片）；
 * 取消时通过 AbortSignal 停止取新片并中止在途请求。
 */
export interface ChunkPoolOptions {
  /** 单片成功回调（用于累加已成功分片字节数与更新进度） */
  onSuccess?: (index: number) => void;
  /**
   * 单片失败回调；返回布尔值可覆盖默认重试判定，返回 void 时按 maxRetries 决定。
   * attempt 从 1 开始（第 1 次为首次尝试）。
   */
  onFailure?: (index: number, error: unknown, attempt: number) => boolean | void;
  onStart?: (index: number) => void;
  /** 单片最大重试次数（不含首次尝试），0 表示不重试 */
  maxRetries?: number;
  /** 第 attempt 次重试前的退避毫秒数（默认指数退避 300 * 2^(attempt-1)） */
  retryDelayMs?: (attempt: number) => number;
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

/** 默认指数退避：300ms、600ms、1200ms…（上限 5s） */
export function defaultRetryDelayMs(attempt: number): number {
  return Math.min(5000, 300 * 2 ** Math.max(0, attempt - 1));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  const attempts = new Map<number, number>();
  const slots = Math.min(normalizeConcurrency(concurrency), Math.max(1, queue.length));
  const signal = options.signal;
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 0));
  const delayOf = options.retryDelayMs ?? defaultRetryDelayMs;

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
      const attempt = (attempts.get(index) ?? 0) + 1;
      attempts.set(index, attempt);
      options.onStart?.(index);
      try {
        await worker(index);
        succeeded.push(index);
        options.onSuccess?.(index);
      } catch (error) {
        if (signal?.aborted) return;
        const callback = options.onFailure?.(index, error, attempt);
        const shouldRetry = typeof callback === 'boolean' ? callback : attempt <= maxRetries;
        if (shouldRetry) {
          await sleep(delayOf(attempt), signal);
          if (!signal?.aborted) queue.push(index);
        } else {
          failed.push({ index, error });
        }
      }
    }
  };

  await Promise.all(Array.from({ length: slots }, () => runSlot()));
  return { succeeded, failed, cancelled: Boolean(signal?.aborted) };
}
