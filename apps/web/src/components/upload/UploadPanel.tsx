/**
 * 上传面板（T-4.6 / FR-11 / FR-15）：
 * - 点选 + 拖拽，一次支持多文件与并发上传
 * - 备注填写入口（随直传请求提交）
 * - 队列管理（状态、进度槽位、移除、清空已完成）
 * - 按 T-4.2 同源判定分流直传/分片；分片文件在 Web Worker 分块识别 file_key（T-6.1）、
 *   计算每片摘要（T-6.2）、初始化/续传判定（T-6.3）、按配置并发上传分片（T-6.4）
 *   并按 chunkRetryTimes 指数退避自动重试单片，断网暂停、恢复后继续（T-6.5），
 *   按已成功分片字节显示进度、速度与剩余时间（T-6.6），
 *   支持手动暂停/继续/取消（T-6.7），
 *   全部分片确认后触发合并、自动补传缺失分片并展示完成态（T-6.8），
 *   重选同一文件命中未完成任务时提示续传进度与过期时间并可放弃取消（T-6.9）
 * 精细化提示由 T-4.7 补齐。
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  Alert,
  Button,
  Card,
  Input,
  Popconfirm,
  Progress,
  Skeleton,
  Space,
  Tag,
  Typography,
} from 'antd';
import { formatBytes, type DirectUploadResult } from '@arkiv/shared';
import { uploadDirectFile } from '../../api/direct-upload';
import {
  cancelChunkUpload,
  initChunkUpload,
  mergeChunkUpload,
  missingChunkIndexesOf,
  pendingChunkIndexes,
  uploadChunk,
} from '../../api/chunk-upload';
import { defaultRetryDelayMs, runChunkPool } from '../../utils/chunk-pool';
import { buildChunkPlan, chunkRangeOf } from '../../utils/chunk-plan';
import {
  appendProgressSample,
  estimateRemainingSeconds,
  formatRemainingTime,
  speedFromSamples,
  type UploadProgressSample,
} from '../../utils/upload-progress';
import { useUploadConfig } from '../../context/UploadConfigContext';
import UploadFormatHint from './UploadFormatHint';
import UploadStrategyHint from './UploadStrategyHint';
import {
  createQueueItems,
  formatExpiryTime,
  type UploadQueueItem,
  type UploadQueueStatus,
} from './upload-queue';
import { describeUploadError, isRetryableUploadError } from './upload-errors';
import { computeLargeFileIdentity } from '../../utils/file-identity';
import { computeChunkHashes } from '../../utils/chunk-hashes';

/** 多文件并发上传数（与分片并发独立，避免浏览器同时发起过多请求） */
const UPLOAD_FILE_CONCURRENCY = 4;
/** 同时识别大文件的 Worker 数，避免多文件同时占满 CPU */
const IDENTIFY_CONCURRENCY = 2;
/** 合并返回 CHUNK_MISSING 时自动补传的最大轮次，避免服务端持续缺片时无限循环 */
const MAX_MERGE_REPAIR_ROUNDS = 3;

function bytesOfUploadedChunks(
  size: number,
  chunkSize: number,
  indexes: readonly number[],
): number {
  if (chunkSize <= 0) return 0;
  const plan = buildChunkPlan(size, chunkSize);
  return indexes.reduce((sum, index) => {
    try {
      return sum + chunkRangeOf(plan, index).size;
    } catch {
      return sum;
    }
  }, 0);
}

const STATUS_LABEL: Record<UploadQueueStatus, string> = {
  queued: '等待中',
  identifying: '正在识别文件',
  hashing: '正在计算分片摘要',
  initializing: '正在检查续传',
  identified: '已识别',
  ready: '续传就绪',
  resume_confirm: '发现未完成任务',
  uploading: '上传中',
  merging: '正在合并分片',
  paused: '网络已断开，已暂停',
  success: '成功',
  failed: '失败',
};

const STATUS_COLOR: Record<UploadQueueStatus, string> = {
  queued: 'default',
  identifying: 'processing',
  hashing: 'processing',
  initializing: 'processing',
  identified: 'success',
  ready: 'processing',
  resume_confirm: 'warning',
  uploading: 'processing',
  merging: 'processing',
  paused: 'warning',
  success: 'success',
  failed: 'error',
};

/** 正在运行的分片池上下文，供断网暂停时精确计算剩余分片与已传字节 */
interface PoolRunState {
  controller: AbortController;
  pending: number[];
  succeeded: Set<number>;
  uploadedBytes: number;
  totalBytes: number;
}

export interface UploadPanelProps {
  /** 上传成功后通知父组件（T-4.8 用于刷新资源列表） */
  onUploaded?: (result: DirectUploadResult) => void;
}

export default function UploadPanel({ onUploaded }: UploadPanelProps) {
  const { config, loading, error, decide } = useUploadConfig();
  const [remark, setRemark] = useState('');
  const [dragging, setDragging] = useState(false);
  const [items, setItems] = useState<UploadQueueItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const runningRef = useRef(new Set<string>());
  const identifyControllersRef = useRef(new Map<string, AbortController>());
  const hashControllersRef = useRef(new Map<string, AbortController>());
  const initControllersRef = useRef(new Map<string, AbortController>());
  const poolControllersRef = useRef(new Map<string, AbortController>());
  const poolRunsRef = useRef(new Map<string, PoolRunState>());
  /** 断网暂停锁：避免 abort 清理与 React 状态刷新竞态导致旧 ready 快照重启分片池 */
  const pausedIdsRef = useRef(new Set<string>());
  /** 因断网被暂停的条目，网络恢复时仅自动恢复这些条目（T-6.7） */
  const networkPauseIdsRef = useRef(new Set<string>());
  /** 每个上传任务独立的速度采样窗口（T-6.6） */
  const progressSamplesRef = useRef(new Map<string, UploadProgressSample[]>());
  /** 正在执行取消请求的条目，避免重复提交 */
  const cancellingRef = useRef(new Set<string>());
  /** 正在执行合并请求的控制器与一次性发起标记，避免重复合并（T-6.8） */
  const mergeControllersRef = useRef(new Map<string, AbortController>());
  const mergeStartedRef = useRef(new Set<string>());
  /** 合并返回 CHUNK_MISSING 后自动补传的轮次，防止无限补传 */
  const mergeAttemptsRef = useRef(new Map<string, number>());
  /** 各阶段一次性发起标记：避免异步响应晚于状态推进时重复计算/重复初始化并覆盖后续状态 */
  const identifyStartedRef = useRef(new Set<string>());
  const hashStartedRef = useRef(new Set<string>());
  const initStartedRef = useRef(new Set<string>());
  const remarkRef = useRef(remark);
  const itemsRef = useRef(items);
  remarkRef.current = remark;
  itemsRef.current = items;

  const enqueue = useCallback(
    (files: File[]) => {
      if (!files.length) return;
      const created = createQueueItems(files, config, decide);
      setItems((prev) => [...prev, ...created]);
    },
    [config, decide],
  );

  const patchItem = useCallback((id: string, patch: Partial<UploadQueueItem>) => {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }, []);

  /** 暂停分片队列：保留已成功分片，中止在途请求并锁定不再取新片（T-6.5 / T-6.7） */
  const pauseItem = useCallback(
    (id: string, reason: 'network' | 'manual') => {
      const run = poolRunsRef.current.get(id);
      pausedIdsRef.current.add(id);
      if (reason === 'network') networkPauseIdsRef.current.add(id);
      else networkPauseIdsRef.current.delete(id);
      progressSamplesRef.current.delete(id);
      if (!run) {
        patchItem(id, { pauseReason: reason });
        return;
      }
      const remaining = run.pending.filter((index) => !run.succeeded.has(index));
      patchItem(id, {
        status: 'paused',
        pauseReason: reason,
        pendingChunkIndexes: remaining,
        uploadedBytes: run.uploadedBytes,
        percent: Math.min(99, Math.round((run.uploadedBytes / Math.max(1, run.totalBytes)) * 100)),
        speedBytesPerSec: 0,
        remainingSeconds: null,
        message:
          reason === 'network'
            ? `网络已断开，已暂停上传（剩余 ${remaining.length} 片）；恢复网络后自动继续`
            : `已暂停上传（剩余 ${remaining.length} 片）；点击「继续」恢复`,
      });
      run.controller.abort();
    },
    [patchItem],
  );

  /** 触发合并并处理 CHUNK_MISSING：自动补传服务端报告的缺失分片后重试（T-6.8 / FR-83） */
  const runMerge = useCallback(
    async (item: UploadQueueItem, controller: AbortController) => {
      if (!item.uploadId || !item.contentHash) return;
      try {
        const merged = await mergeChunkUpload(item.uploadId, item.contentHash, remarkRef.current);
        if (controller.signal.aborted) return;
        mergeStartedRef.current.delete(item.id);
        mergeAttemptsRef.current.delete(item.id);
        patchItem(item.id, {
          status: 'success',
          percent: 100,
          message: '上传成功（分片合并）',
          result: merged.resource,
          speedBytesPerSec: 0,
          remainingSeconds: null,
          expiresAt: undefined,
        });
        onUploaded?.(merged.resource);
      } catch (err) {
        if (controller.signal.aborted) return;
        const missing = missingChunkIndexesOf(err);
        const round = (mergeAttemptsRef.current.get(item.id) ?? 0) + 1;
        if (missing !== null && missing.length > 0 && round <= MAX_MERGE_REPAIR_ROUNDS) {
          mergeAttemptsRef.current.set(item.id, round);
          mergeStartedRef.current.delete(item.id);
          const uploaded = new Set(item.uploadedChunkIndexes ?? []);
          for (const index of missing) uploaded.delete(index);
          const uploadedBytes = bytesOfUploadedChunks(item.size, item.chunkSize ?? 0, [
            ...uploaded,
          ]);
          patchItem(item.id, {
            status: 'ready',
            percent: Math.min(99, Math.round((uploadedBytes / Math.max(1, item.size)) * 100)),
            uploadedBytes,
            uploadedChunkIndexes: [...uploaded].sort((a, b) => a - b),
            pendingChunkIndexes: missing,
            speedBytesPerSec: 0,
            remainingSeconds: null,
            message: `合并时发现缺失 ${missing.length} 片，正在自动补传后重试合并（第 ${round} 次）`,
          });
          return;
        }
        mergeStartedRef.current.delete(item.id);
        patchItem(item.id, {
          status: 'failed',
          speedBytesPerSec: 0,
          remainingSeconds: null,
          message: `合并失败：${describeUploadError(err, config, item.name)}`,
          retryable: isRetryableUploadError(err),
        });
      } finally {
        if (mergeControllersRef.current.get(item.id) === controller) {
          mergeControllersRef.current.delete(item.id);
        }
      }
    },
    [config, patchItem, onUploaded],
  );

  const processItem = useCallback(
    async (item: UploadQueueItem) => {
      patchItem(item.id, { status: 'uploading', percent: 0, message: '' });
      try {
        const result = await uploadDirectFile(item.file, remarkRef.current, (percent) => {
          patchItem(item.id, { percent });
        });
        patchItem(item.id, {
          status: 'success',
          percent: 100,
          message: result.instantUpload ? '命中已有文件，秒传完成' : '上传成功',
          result,
        });
        onUploaded?.(result);
      } catch (err) {
        patchItem(item.id, {
          status: 'failed',
          message: describeUploadError(err, config, item.name),
          retryable: isRetryableUploadError(err),
        });
      } finally {
        runningRef.current.delete(item.id);
      }
    },
    [config, patchItem, onUploaded],
  );

  useEffect(() => {
    const slots = IDENTIFY_CONCURRENCY - identifyControllersRef.current.size;
    if (slots <= 0) return;
    const candidates = items
      .filter(
        (item) =>
          item.status === 'identifying' &&
          !identifyControllersRef.current.has(item.id) &&
          !identifyStartedRef.current.has(item.id),
      )
      .slice(0, slots);
    for (const item of candidates) {
      identifyStartedRef.current.add(item.id);
      const controller = new AbortController();
      identifyControllersRef.current.set(item.id, controller);
      void computeLargeFileIdentity(
        item.file,
        (progress) => {
          patchItem(item.id, {
            percent: progress.percent,
            message: `正在识别文件（计算内容摘要）… ${progress.percent}%`,
          });
        },
        { signal: controller.signal },
      )
        .then(({ contentHash, fileKey }) => {
          patchItem(item.id, {
            status: 'hashing',
            percent: 0,
            contentHash,
            fileKey,
            message: '正在计算分片摘要…',
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          patchItem(item.id, {
            status: 'failed',
            message: `识别文件失败：${err instanceof Error ? err.message : '请重试'}`,
            retryable: true,
          });
        })
        .finally(() => {
          identifyControllersRef.current.delete(item.id);
        });
    }
  }, [items, patchItem]);

  useEffect(() => {
    const slots = IDENTIFY_CONCURRENCY - hashControllersRef.current.size;
    if (slots <= 0 || !config) return;
    const candidates = items
      .filter(
        (item) =>
          item.status === 'hashing' &&
          !hashControllersRef.current.has(item.id) &&
          !hashStartedRef.current.has(item.id),
      )
      .slice(0, slots);
    for (const item of candidates) {
      hashStartedRef.current.add(item.id);
      const controller = new AbortController();
      hashControllersRef.current.set(item.id, controller);
      void computeChunkHashes(
        item.file,
        config.chunkSizeBytes,
        (progress) => {
          patchItem(item.id, {
            percent: progress.percent,
            message: `正在计算分片摘要… ${progress.completed}/${progress.total} 片`,
          });
        },
        { signal: controller.signal },
      )
        .then(({ plan, chunkHashes }) => {
          patchItem(item.id, {
            status: 'initializing',
            percent: 0,
            chunkHashes,
            chunkSize: plan.chunkSize,
            totalChunks: plan.totalChunks,
            message: '正在检查续传…',
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          patchItem(item.id, {
            status: 'failed',
            message: `计算分片摘要失败：${err instanceof Error ? err.message : '请重试'}`,
            retryable: true,
          });
        })
        .finally(() => {
          hashControllersRef.current.delete(item.id);
        });
    }
  }, [items, config, patchItem]);

  useEffect(() => {
    const candidates = items.filter(
      (item) =>
        item.status === 'initializing' &&
        !initControllersRef.current.has(item.id) &&
        !initStartedRef.current.has(item.id),
    );
    for (const item of candidates) {
      initStartedRef.current.add(item.id);
      const controller = new AbortController();
      initControllersRef.current.set(item.id, controller);
      void initChunkUpload({
        fileKey: item.fileKey ?? '',
        name: item.name,
        size: item.size,
        mime: item.file.type,
        lastModified: item.file.lastModified,
        chunkSize: item.chunkSize ?? 0,
        totalChunks: item.totalChunks ?? 0,
        chunkHashes: item.chunkHashes ?? [],
      })
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.canInstantUpload) {
            const resource = result.resource;
            patchItem(item.id, {
              status: 'success',
              percent: 100,
              message: '命中已有文件，秒传完成',
              result: result.resource,
            });
            if (resource) onUploaded?.(resource);
            return;
          }
          const pending = pendingChunkIndexes(item.totalChunks ?? 0, result.uploadedChunkIndexes);
          const uploaded = result.uploadedChunkIndexes.length;
          const resumedBytes = bytesOfUploadedChunks(
            item.size,
            item.chunkSize ?? 0,
            result.uploadedChunkIndexes,
          );
          const resumedPercent = Math.min(
            99,
            Math.round((resumedBytes / Math.max(1, item.size)) * 100),
          );
          const expiry = formatExpiryTime(result.expiresAt);
          patchItem(item.id, {
            status: uploaded > 0 ? 'resume_confirm' : 'ready',
            percent: resumedPercent,
            uploadId: result.uploadId,
            uploadedChunkIndexes: result.uploadedChunkIndexes,
            pendingChunkIndexes: pending,
            uploadedBytes: resumedBytes,
            speedBytesPerSec: 0,
            remainingSeconds: null,
            expiresAt: result.expiresAt,
            message:
              uploaded > 0
                ? `发现未完成任务，已上传 ${resumedPercent}%${expiry ? `，任务将于 ${expiry} 过期` : ''}；是否继续？`
                : `上传任务已创建（共 ${item.totalChunks ?? 0} 片）`,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          patchItem(item.id, {
            status: 'failed',
            message: `初始化上传任务失败：${describeUploadError(err, config, item.name)}`,
            retryable: true,
          });
        })
        .finally(() => {
          initControllersRef.current.delete(item.id);
        });
    }
  }, [items, config, patchItem, onUploaded]);

  useEffect(() => {
    if (!config) return;
    const candidates = items.filter(
      (item) =>
        item.status === 'ready' &&
        item.uploadId &&
        item.chunkHashes &&
        item.chunkSize &&
        item.pendingChunkIndexes &&
        !poolControllersRef.current.has(item.id) &&
        !pausedIdsRef.current.has(item.id),
    );
    for (const item of candidates) {
      const pending = item.pendingChunkIndexes ?? [];
      const plan = buildChunkPlan(item.size, item.chunkSize ?? 0);
      let uploadedBytes = item.uploadedBytes ?? 0;
      if (pending.length === 0) {
        progressSamplesRef.current.delete(item.id);
        patchItem(item.id, {
          status: 'merging',
          percent: 100,
          speedBytesPerSec: 0,
          remainingSeconds: null,
          message: '全部分片已上传，等待合并完成',
        });
        continue;
      }
      const controller = new AbortController();
      poolControllersRef.current.set(item.id, controller);
      const runState: PoolRunState = {
        controller,
        pending,
        succeeded: new Set<number>(),
        uploadedBytes,
        totalBytes: item.size,
      };
      poolRunsRef.current.set(item.id, runState);
      const retryLimit = config.chunkRetryTimes;
      progressSamplesRef.current.set(item.id, appendProgressSample([], uploadedBytes, Date.now()));
      patchItem(item.id, {
        status: 'uploading',
        percent: Math.round((uploadedBytes / item.size) * 100),
        speedBytesPerSec: 0,
        remainingSeconds: null,
        message: `正在上传分片（0/${pending.length}）`,
      });
      let completed = 0;
      void runChunkPool(
        pending,
        config.chunkConcurrency,
        async (index) => {
          const range = chunkRangeOf(plan, index);
          await uploadChunk({
            uploadId: item.uploadId ?? '',
            index,
            hash: item.chunkHashes?.[index] ?? '',
            blob: item.file.slice(range.start, range.end),
            signal: controller.signal,
          });
          uploadedBytes += range.size;
          runState.uploadedBytes = uploadedBytes;
          runState.succeeded.add(index);
          completed += 1;
          progressSamplesRef.current.set(
            item.id,
            appendProgressSample(
              progressSamplesRef.current.get(item.id) ?? [],
              uploadedBytes,
              Date.now(),
            ),
          );
          patchItem(item.id, {
            percent: Math.min(99, Math.round((uploadedBytes / item.size) * 100)),
            uploadedBytes,
            message: `正在上传分片（${completed}/${pending.length}）`,
          });
        },
        {
          signal: controller.signal,
          maxRetries: retryLimit,
          retryDelayMs: defaultRetryDelayMs,
          onFailure: (index, error, attempt) => {
            if (!isRetryableUploadError(error)) return false;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
            if (attempt > retryLimit) return false;
            const delay = defaultRetryDelayMs(attempt);
            patchItem(item.id, {
              message: `第 ${index + 1} 片上传失败，${delay}ms 后第 ${attempt} 次重试（最多 ${retryLimit} 次）`,
            });
            return true;
          },
        },
      )
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.failed.length > 0) {
            const remaining = pending.filter((index) => !result.succeeded.includes(index));
            patchItem(item.id, {
              status: 'failed',
              pendingChunkIndexes: remaining,
              uploadedBytes,
              percent: Math.min(99, Math.round((uploadedBytes / item.size) * 100)),
              speedBytesPerSec: 0,
              remainingSeconds: null,
              message: `分片上传失败（已重试 ${retryLimit} 次）：${describeUploadError(
                result.failed[0].error,
                config,
                item.name,
              )}`,
              retryable: isRetryableUploadError(result.failed[0].error),
            });
            return;
          }
          patchItem(item.id, {
            status: 'merging',
            percent: 100,
            uploadedBytes,
            speedBytesPerSec: 0,
            remainingSeconds: null,
            pendingChunkIndexes: [],
            uploadedChunkIndexes: [
              ...new Set([...(item.uploadedChunkIndexes ?? []), ...result.succeeded]),
            ].sort((a, b) => a - b),
            message: '全部分片已上传，等待合并完成',
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          patchItem(item.id, {
            status: 'failed',
            message: `分片上传异常：${describeUploadError(err, config, item.name)}`,
            retryable: true,
          });
        })
        .finally(() => {
          // 仅清理本次运行的上下文，避免旧池收尾覆盖恢复后的新池
          if (poolControllersRef.current.get(item.id) !== controller) return;
          poolControllersRef.current.delete(item.id);
          poolRunsRef.current.delete(item.id);
          progressSamplesRef.current.delete(item.id);
        });
    }
  }, [items, config, patchItem]);

  // 全部分片到齐后自动触发合并（T-6.8 / FR-83）
  useEffect(() => {
    const candidates = items.filter(
      (item) =>
        item.status === 'merging' &&
        item.uploadId &&
        item.contentHash &&
        !mergeControllersRef.current.has(item.id) &&
        !mergeStartedRef.current.has(item.id),
    );
    for (const item of candidates) {
      mergeStartedRef.current.add(item.id);
      const controller = new AbortController();
      mergeControllersRef.current.set(item.id, controller);
      void runMerge(item, controller);
    }
  }, [items, runMerge]);

  // 网络断开时暂停分片队列（保留已成功分片），恢复后自动继续剩余分片（T-6.5 / FR-86）
  useEffect(() => {
    const handleOffline = () => {
      for (const id of Array.from(poolRunsRef.current.keys())) {
        pauseItem(id, 'network');
      }
    };
    const handleOnline = () => {
      for (const id of networkPauseIdsRef.current) pausedIdsRef.current.delete(id);
      networkPauseIdsRef.current.clear();
      progressSamplesRef.current.clear();
      setItems((prev) =>
        prev.map((item) =>
          item.status === 'paused' && item.pauseReason === 'network'
            ? {
                ...item,
                status: 'ready',
                pauseReason: undefined,
                speedBytesPerSec: 0,
                remainingSeconds: null,
                message: `网络已恢复，继续上传剩余 ${item.pendingChunkIndexes?.length ?? 0} 片`,
              }
            : item,
        ),
      );
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [pauseItem]);

  // 每个分片任务独立采样已成功字节数并更新速度与剩余时间（T-6.6 / FR-86）
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now();
      const updates = new Map<string, { speed: number; remaining: number | null }>();
      for (const item of itemsRef.current) {
        if (item.status !== 'uploading' || item.decision?.strategy !== 'chunked') continue;
        const samples = appendProgressSample(
          progressSamplesRef.current.get(item.id) ?? [],
          item.uploadedBytes ?? 0,
          now,
        );
        progressSamplesRef.current.set(item.id, samples);
        const speed = speedFromSamples(samples);
        updates.set(item.id, {
          speed,
          remaining: estimateRemainingSeconds(item.size, item.uploadedBytes ?? 0, speed),
        });
      }
      for (const id of progressSamplesRef.current.keys()) {
        if (!updates.has(id)) progressSamplesRef.current.delete(id);
      }
      if (updates.size === 0) return;
      setItems((prev) =>
        prev.map((item) => {
          const update = updates.get(item.id);
          return update
            ? { ...item, speedBytesPerSec: update.speed, remainingSeconds: update.remaining }
            : item;
        }),
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const slots = UPLOAD_FILE_CONCURRENCY - runningRef.current.size;
    if (slots <= 0) return;
    const candidates = items
      .filter((item) => item.status === 'queued' && !runningRef.current.has(item.id))
      .slice(0, slots);
    for (const item of candidates) {
      runningRef.current.add(item.id);
      void processItem(item);
    }
  }, [items, processItem]);

  function handleInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(event.target.files ?? []);
    enqueue(files);
    // 允许重复选择同一文件重新上传
    event.target.value = '';
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    enqueue(files);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
  }

  function clearStageMarks(id: string): void {
    identifyStartedRef.current.delete(id);
    hashStartedRef.current.delete(id);
    initStartedRef.current.delete(id);
    mergeStartedRef.current.delete(id);
    mergeAttemptsRef.current.delete(id);
  }

  function removeItem(id: string): void {
    if (runningRef.current.has(id)) return;
    clearStageMarks(id);
    identifyControllersRef.current.get(id)?.abort();
    hashControllersRef.current.get(id)?.abort();
    initControllersRef.current.get(id)?.abort();
    poolControllersRef.current.get(id)?.abort();
    mergeControllersRef.current.get(id)?.abort();
    pausedIdsRef.current.delete(id);
    networkPauseIdsRef.current.delete(id);
    progressSamplesRef.current.delete(id);
    setItems((prev) => prev.filter((item) => item.id !== id));
  }

  function resumeItem(id: string): void {
    pausedIdsRef.current.delete(id);
    networkPauseIdsRef.current.delete(id);
    progressSamplesRef.current.delete(id);
    setItems((prev) =>
      prev.map((item) =>
        item.id === id && item.status === 'paused' && item.pauseReason === 'manual'
          ? {
              ...item,
              status: 'ready',
              pauseReason: undefined,
              speedBytesPerSec: 0,
              remainingSeconds: null,
              message: `继续上传剩余 ${item.pendingChunkIndexes?.length ?? 0} 片`,
            }
          : item,
      ),
    );
  }

  /** 用户确认续传命中的未完成任务：仅补传剩余分片（T-6.9 / §5.1） */
  function acceptResume(id: string): void {
    progressSamplesRef.current.delete(id);
    setItems((prev) =>
      prev.map((item) =>
        item.id === id && item.status === 'resume_confirm'
          ? {
              ...item,
              status: 'ready',
              speedBytesPerSec: 0,
              remainingSeconds: null,
              message:
                (item.pendingChunkIndexes?.length ?? 0) > 0
                  ? `已确认续传，继续上传剩余 ${item.pendingChunkIndexes?.length ?? 0} 片`
                  : '已确认续传，全部分片已就位，准备合并',
            }
          : item,
      ),
    );
  }

  async function cancelItem(id: string): Promise<void> {
    if (cancellingRef.current.has(id)) return;
    const item = itemsRef.current.find((entry) => entry.id === id);
    if (!item || !item.uploadId) return;
    cancellingRef.current.add(id);
    identifyControllersRef.current.get(id)?.abort();
    hashControllersRef.current.get(id)?.abort();
    initControllersRef.current.get(id)?.abort();
    poolControllersRef.current.get(id)?.abort();
    mergeControllersRef.current.get(id)?.abort();
    pausedIdsRef.current.delete(id);
    networkPauseIdsRef.current.delete(id);
    progressSamplesRef.current.delete(id);
    clearStageMarks(id);
    try {
      await cancelChunkUpload(item.uploadId);
      setItems((prev) => prev.filter((entry) => entry.id !== id));
    } catch (err) {
      patchItem(id, {
        status: 'failed',
        pauseReason: undefined,
        speedBytesPerSec: 0,
        remainingSeconds: null,
        message: `取消上传失败：${describeUploadError(err, config, item.name)}`,
        retryable: isRetryableUploadError(err),
      });
    } finally {
      cancellingRef.current.delete(id);
    }
  }

  function retryItem(id: string): void {
    if (runningRef.current.has(id)) return;
    const current = itemsRef.current.find((entry) => entry.id === id);
    if (
      current?.decision?.strategy === 'chunked' &&
      !(current.uploadId && current.pendingChunkIndexes?.length)
    ) {
      clearStageMarks(id);
    }
    progressSamplesRef.current.delete(id);
    mergeAttemptsRef.current.delete(id);
    mergeStartedRef.current.delete(id);
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id || item.status !== 'failed' || !item.retryable) return item;
        if (item.decision?.strategy === 'chunked') {
          if (item.uploadId && item.pendingChunkIndexes?.length) {
            return {
              ...item,
              status: 'ready',
              percent: Math.round(((item.uploadedBytes ?? 0) / item.size) * 100),
              speedBytesPerSec: 0,
              remainingSeconds: null,
              message: '',
            };
          }
          if (item.uploadId && item.contentHash) {
            return {
              ...item,
              status: 'merging',
              percent: 100,
              speedBytesPerSec: 0,
              remainingSeconds: null,
              message: '',
            };
          }
          return { ...item, status: 'identifying', percent: 0, message: '' };
        }
        return { ...item, status: 'queued', percent: 0, message: '' };
      }),
    );
  }

  function clearFinished(): void {
    setItems((prev) =>
      prev.filter(
        (item) =>
          item.status === 'queued' ||
          item.status === 'identifying' ||
          item.status === 'hashing' ||
          item.status === 'initializing' ||
          item.status === 'identified' ||
          item.status === 'ready' ||
          item.status === 'uploading',
      ),
    );
  }

  const successCount = items.filter((item) => item.status === 'success').length;
  const failedCount = items.filter((item) => item.status === 'failed').length;

  return (
    <Card title="上传文件" size="small">
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        {loading ? (
          <Skeleton active paragraph={false} />
        ) : error || !config ? (
          <Alert
            type="warning"
            showIcon
            title="上传配置加载失败"
            description={error || '请刷新页面后重试'}
          />
        ) : (
          <>
            <UploadFormatHint />
            <UploadStrategyHint />
            <div>
              <Typography.Text strong>备注（可选）</Typography.Text>
              <Input.TextArea
                value={remark}
                onChange={(event) => setRemark(event.target.value.slice(0, 500))}
                maxLength={500}
                rows={2}
                placeholder="为本次上传的文件填写备注，将随每个文件一起保存"
                style={{ marginTop: 6 }}
              />
            </div>
            <div
              data-testid="upload-dropzone"
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
              }}
              onDragEnter={handleDragOver}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              style={{
                border: `2px dashed ${dragging ? '#1677ff' : '#d9d9d9'}`,
                background: dragging ? '#f0f7ff' : '#fafafa',
                borderRadius: 8,
                padding: '28px 16px',
                textAlign: 'center',
                cursor: 'pointer',
                transition: 'border-color .15s, background .15s',
              }}
            >
              <Typography.Title level={5} style={{ margin: '0 0 6px' }}>
                点击选择文件，或将文件拖拽到此处
              </Typography.Title>
              <Typography.Text type="secondary">
                支持一次选择多个文件；单文件上限 {formatBytes(config.maxFileSizeBytes)}
              </Typography.Text>
              <div style={{ marginTop: 12 }}>
                <Button
                  type="primary"
                  onClick={(event) => {
                    event.stopPropagation();
                    inputRef.current?.click();
                  }}
                >
                  选择文件
                </Button>
              </div>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept={config.accept}
                data-testid="upload-input"
                onChange={handleInputChange}
                style={{ display: 'none' }}
              />
            </div>
          </>
        )}

        <div>
          <Space style={{ width: '100%', justifyContent: 'space-between' }} wrap>
            <Typography.Text strong>
              上传队列（{items.length}）· 成功 {successCount} · 失败 {failedCount}
            </Typography.Text>
            {items.length > 0 && (
              <Button
                size="small"
                onClick={clearFinished}
                disabled={successCount + failedCount === 0}
              >
                清空已完成
              </Button>
            )}
          </Space>
          {items.length === 0 ? (
            <Typography.Text type="secondary">暂无上传任务</Typography.Text>
          ) : (
            <div>
              {items.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: 12,
                    padding: '10px 0',
                    borderBottom: '1px solid #f0f0f0',
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Space size="small" wrap>
                      <Typography.Text strong>{item.name}</Typography.Text>
                      <Typography.Text type="secondary">({formatBytes(item.size)})</Typography.Text>
                      <Tag>{item.decision?.strategy === 'chunked' ? '分片' : '直传'}</Tag>
                      <Tag color={STATUS_COLOR[item.status]}>
                        {item.status === 'paused' && item.pauseReason === 'manual'
                          ? '已暂停'
                          : STATUS_LABEL[item.status]}
                      </Tag>
                    </Space>
                    <div style={{ marginTop: 4 }}>
                      {(item.status === 'identifying' ||
                        item.status === 'hashing' ||
                        item.status === 'initializing' ||
                        item.status === 'resume_confirm') && (
                        <Space size="small" style={{ width: '100%' }}>
                          <Progress
                            percent={item.percent}
                            style={{ flex: 1, minWidth: 0 }}
                            status={item.status === 'resume_confirm' ? 'normal' : 'active'}
                          />
                          <Typography.Text type="secondary">{item.percent}%</Typography.Text>
                        </Space>
                      )}
                      {(item.status === 'uploading' ||
                        item.status === 'merging' ||
                        item.status === 'paused' ||
                        item.status === 'success' ||
                        item.status === 'failed') && (
                        <Space size="small" style={{ width: '100%' }}>
                          <Progress
                            percent={item.percent}
                            style={{ flex: 1, minWidth: 0 }}
                            status={
                              item.status === 'success'
                                ? 'success'
                                : item.status === 'failed'
                                  ? 'exception'
                                  : item.status === 'paused'
                                    ? 'normal'
                                    : 'active'
                            }
                          />
                          <Typography.Text type="secondary">{item.percent}%</Typography.Text>
                        </Space>
                      )}
                      {item.decision?.strategy === 'chunked' &&
                        (item.status === 'resume_confirm' ||
                          item.status === 'uploading' ||
                          item.status === 'paused' ||
                          item.status === 'failed') && (
                          <Typography.Text
                            type="secondary"
                            style={{ display: 'block', marginTop: 2 }}
                          >
                            {`已传 ${formatBytes(item.uploadedBytes ?? 0)} / ${formatBytes(item.size)}`}
                            {item.status === 'uploading' &&
                              (item.speedBytesPerSec ?? 0) > 0 &&
                              ` · ${formatBytes(item.speedBytesPerSec ?? 0)}/s`}
                            {item.status === 'uploading' &&
                              item.remainingSeconds !== null &&
                              item.remainingSeconds !== undefined &&
                              ` · ${formatRemainingTime(item.remainingSeconds)}`}
                          </Typography.Text>
                        )}
                      {item.message && (
                        <Typography.Text
                          type={
                            item.status === 'failed'
                              ? 'danger'
                              : item.status === 'success'
                                ? 'success'
                                : 'secondary'
                          }
                        >
                          {item.message}
                        </Typography.Text>
                      )}
                    </div>
                  </div>
                  <Space size={0}>
                    {item.status === 'resume_confirm' && (
                      <Button type="link" size="small" onClick={() => acceptResume(item.id)}>
                        继续上传
                      </Button>
                    )}
                    {item.status === 'resume_confirm' && item.uploadId && (
                      <Popconfirm
                        title="放弃后将取消服务端未完成任务并清除已上传分片，确定吗？"
                        okText="确定放弃"
                        cancelText="继续保留"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void cancelItem(item.id)}
                      >
                        <Button type="link" size="small" danger>
                          放弃并取消
                        </Button>
                      </Popconfirm>
                    )}
                    {item.status === 'uploading' &&
                      item.uploadId &&
                      (item.pendingChunkIndexes?.length ?? 0) > 0 && (
                        <Button
                          type="link"
                          size="small"
                          onClick={() => pauseItem(item.id, 'manual')}
                        >
                          暂停
                        </Button>
                      )}
                    {item.status === 'paused' && item.pauseReason === 'manual' && (
                      <Button type="link" size="small" onClick={() => resumeItem(item.id)}>
                        继续
                      </Button>
                    )}
                    {item.decision?.strategy === 'chunked' &&
                      (item.status === 'uploading' || item.status === 'paused') &&
                      item.uploadId && (
                        <Popconfirm
                          title="取消后已上传的分片将全部清除且不可恢复，确定取消吗？"
                          okText="确定取消"
                          cancelText="继续上传"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void cancelItem(item.id)}
                        >
                          <Button type="link" size="small" danger>
                            取消
                          </Button>
                        </Popconfirm>
                      )}
                    {item.status === 'failed' && item.retryable && (
                      <Button type="link" size="small" onClick={() => retryItem(item.id)}>
                        重试
                      </Button>
                    )}
                    {item.status !== 'uploading' &&
                      item.status !== 'merging' &&
                      item.status !== 'resume_confirm' &&
                      !(item.status === 'paused' && item.decision?.strategy === 'chunked') && (
                        <Button type="link" size="small" onClick={() => removeItem(item.id)}>
                          移除
                        </Button>
                      )}
                  </Space>
                </div>
              ))}
            </div>
          )}
        </div>
      </Space>
    </Card>
  );
}
