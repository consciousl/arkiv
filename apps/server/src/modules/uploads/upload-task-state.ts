import { UPLOAD_TASK_STATUS, type UploadTaskStatus } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';

export { UPLOAD_TASK_STATUS, type UploadTaskStatus };

/**
 * 上传任务状态机与数据约定（T-5.1 / §5.4 / §2 上传任务）
 *
 * 状态常量由 `@arkiv/shared` 定义并在此重新导出，与 Prisma `UploadTaskStatus`
 * 及数据库枚举（迁移 `20261227000000_upload_task_status_enum`）一一对应。
 *
 * 状态图（箭头为唯一允许的流转，未列出的流转一律拒绝）：
 *   INIT      -> UPLOADING | CANCELLED | EXPIRED
 *   UPLOADING -> MERGING | CANCELLED | EXPIRED
 *   MERGING   -> COMPLETED | UPLOADING | CANCELLED | EXPIRED
 *                 （合并失败删除半截最终文件后回退 UPLOADING，保持可重试）
 *   COMPLETED -> 终态（无出边）
 *   CANCELLED -> 终态（无出边）
 *   EXPIRED   -> 终态（无出边）
 *   分片接收期间任务保持 UPLOADING（首次写分片时由 INIT 条件更新为 UPLOADING），不设自环。
 *
 * 任务锁字段（upload_tasks.lock_at）：
 *   - 仅在 UPLOADING -> MERGING 的条件更新中由服务端写入当前时间并同时置状态为 MERGING；
 *   - 条件更新的判定条件为：任务归属匹配、状态为 UPLOADING、lock_at 为空且 expires_at 未过期；
 *     受影响行数为 1 才视为抢锁成功，从而保证并发重复合并仅有一次生效；
 *   - 合并成功（-> COMPLETED）、合并失败回退（-> UPLOADING）、取消（-> CANCELLED）
 *     或过期回收（-> EXPIRED）时必须将 lock_at 清空为 null。
 *
 * 过期时间（upload_tasks.expires_at）：
 *   - 初始化时刻 + 配置的 upload.taskTtlHours（默认 24h）；续传不延长过期时间；
 *   - 读取任务时按 expires_at <= now 判定逻辑过期；落库回收由 T-7.7 承担。
 *
 * 临时分片命名（§5.4 / T-5.4）：
 *   - 相对 storage.tempDir 的路径固定为 `<upload_id>/<index>`，即「upload_id + index」；
 *   - upload_id 与 index 均由服务端生成或校验，不接受客户端传入的任何路径类参数；
 *   - 所有路径拼接最终经 storage/ 适配层的 resolveSafePath 校验。
 */

/** 状态图：每个状态的全部合法后继；不在列表中的流转一律拒绝 */
export const UPLOAD_TASK_TRANSITIONS: Readonly<
  Record<UploadTaskStatus, readonly UploadTaskStatus[]>
> = Object.freeze({
  [UPLOAD_TASK_STATUS.INIT]: Object.freeze([
    UPLOAD_TASK_STATUS.UPLOADING,
    UPLOAD_TASK_STATUS.CANCELLED,
    UPLOAD_TASK_STATUS.EXPIRED,
  ]),
  [UPLOAD_TASK_STATUS.UPLOADING]: Object.freeze([
    UPLOAD_TASK_STATUS.MERGING,
    UPLOAD_TASK_STATUS.CANCELLED,
    UPLOAD_TASK_STATUS.EXPIRED,
  ]),
  [UPLOAD_TASK_STATUS.MERGING]: Object.freeze([
    UPLOAD_TASK_STATUS.COMPLETED,
    UPLOAD_TASK_STATUS.UPLOADING,
    UPLOAD_TASK_STATUS.CANCELLED,
    UPLOAD_TASK_STATUS.EXPIRED,
  ]),
  [UPLOAD_TASK_STATUS.COMPLETED]: Object.freeze([]),
  [UPLOAD_TASK_STATUS.CANCELLED]: Object.freeze([]),
  [UPLOAD_TASK_STATUS.EXPIRED]: Object.freeze([]),
});

export const TERMINAL_UPLOAD_TASK_STATUSES: readonly UploadTaskStatus[] = Object.freeze([
  UPLOAD_TASK_STATUS.COMPLETED,
  UPLOAD_TASK_STATUS.CANCELLED,
  UPLOAD_TASK_STATUS.EXPIRED,
]);

export const CHUNK_UPLOADABLE_STATUSES: readonly UploadTaskStatus[] = Object.freeze([
  UPLOAD_TASK_STATUS.INIT,
  UPLOAD_TASK_STATUS.UPLOADING,
]);

export const MERGEABLE_STATUSES: readonly UploadTaskStatus[] = Object.freeze([
  UPLOAD_TASK_STATUS.UPLOADING,
]);

export const CANCELLABLE_STATUSES: readonly UploadTaskStatus[] = Object.freeze([
  UPLOAD_TASK_STATUS.INIT,
  UPLOAD_TASK_STATUS.UPLOADING,
  UPLOAD_TASK_STATUS.MERGING,
]);

/** upload_id 为服务端生成的 cuid；禁止任何路径分隔符或相对路径片段 */
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MILLISECONDS_PER_HOUR = 3_600_000;

export function isUploadTaskStatus(value: unknown): value is UploadTaskStatus {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(UPLOAD_TASK_STATUS, value)
  );
}

export function isTerminalUploadTaskStatus(status: UploadTaskStatus): boolean {
  return TERMINAL_UPLOAD_TASK_STATUSES.includes(status);
}

export function canTransitionUploadTask(from: UploadTaskStatus, to: UploadTaskStatus): boolean {
  return UPLOAD_TASK_TRANSITIONS[from].includes(to);
}

/** 非法状态流转一律拒绝，返回统一冲突错误码，不暴露内部细节 */
export function assertTransitionUploadTask(from: UploadTaskStatus, to: UploadTaskStatus): void {
  if (!canTransitionUploadTask(from, to)) {
    throw AppError.taskConflict();
  }
}

/** 计算任务过期时刻；续传复用原任务时不得调用本函数延长过期时间 */
export function computeTaskExpiresAt(createdAt: Date, ttlHours: number): Date {
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    throw AppError.badRequest('任务过期时间配置不合法');
  }
  return new Date(createdAt.getTime() + ttlHours * MILLISECONDS_PER_HOUR);
}

export function isTaskExpired(expiresAt: Date, now: Date = new Date()): boolean {
  return now.getTime() >= expiresAt.getTime();
}

export function assertTaskNotExpired(expiresAt: Date, now: Date = new Date()): void {
  if (isTaskExpired(expiresAt, now)) {
    throw AppError.taskExpired();
  }
}

/** 锁字段约定：仅状态为 MERGING 且 lock_at 为有效时间时视为持有合并锁 */
export function isMergeLockHeld(
  status: UploadTaskStatus,
  lockAt: Date | null | undefined,
): boolean {
  return (
    status === UPLOAD_TASK_STATUS.MERGING &&
    lockAt instanceof Date &&
    !Number.isNaN(lockAt.getTime())
  );
}

export function assertChunkUploadAllowed(
  status: UploadTaskStatus,
  expiresAt: Date,
  now: Date = new Date(),
): void {
  assertTaskNotExpired(expiresAt, now);
  if (!CHUNK_UPLOADABLE_STATUSES.includes(status)) {
    throw AppError.taskConflict();
  }
}

export function assertMergeAllowed(
  status: UploadTaskStatus,
  expiresAt: Date,
  now: Date = new Date(),
): void {
  assertTaskNotExpired(expiresAt, now);
  if (!MERGEABLE_STATUSES.includes(status)) {
    throw AppError.taskConflict();
  }
}

export function assertCancelAllowed(
  status: UploadTaskStatus,
  expiresAt: Date,
  now: Date = new Date(),
): void {
  assertTaskNotExpired(expiresAt, now);
  if (!CANCELLABLE_STATUSES.includes(status)) {
    throw AppError.taskConflict();
  }
}

/** 判断是否服务端生成的合法 upload_id（不含路径分隔符或路径穿越片段） */
export function isValidUploadId(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_ID_PATTERN.test(value);
}

/** 校验服务端生成的 upload_id；含路径穿越字符、分隔符或长度异常一律拒绝 */
export function assertValidUploadId(uploadId: unknown): string {
  if (!isValidUploadId(uploadId)) {
    throw AppError.invalidChunk('上传任务标识不合法');
  }
  return uploadId;
}

/** 校验分片索引（非负整数，给出 totalChunks 时同时校验上界） */
export function assertValidChunkIndex(index: unknown, totalChunks?: number): number {
  const validRange =
    totalChunks === undefined
      ? true
      : Number.isInteger(totalChunks) &&
        (totalChunks as number) > 0 &&
        (index as number) < totalChunks;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || !validRange) {
    throw AppError.invalidChunk();
  }
  return index;
}

/** 任务临时目录名（相对 storage.tempDir），完全由 upload_id 决定 */
export function buildTaskTempDir(uploadId: string): string {
  return assertValidUploadId(uploadId);
}

/** 分片相对路径（相对 storage.tempDir）：`<upload_id>/<index>` */
export function buildChunkRelativePath(
  uploadId: string,
  chunkIndex: number,
  totalChunks?: number,
): string {
  return `${buildTaskTempDir(uploadId)}/${assertValidChunkIndex(chunkIndex, totalChunks)}`;
}
