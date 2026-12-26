/**
 * 前后端共享的业务默认阈值（需求 §5.1 / FR-12 / 附录 E）。
 *
 * 这里是**代码级默认值**，用于前端提示与服务端兜底；
 * T-1.1 类型化配置服务与 T-1.3 配置中心落地后，运行时以配置文件/环境变量为准。
 */

export const BYTES_PER_MB = 1024 * 1024;

/** 单文件上限：2 GB（FR-12） */
export const DEFAULT_MAX_FILE_SIZE_BYTES = 2 * 1024 * BYTES_PER_MB;

/** 超过该阈值走分片上传，≤ 该阈值走直传（§5.1） */
export const DEFAULT_CHUNK_THRESHOLD_BYTES = 20 * BYTES_PER_MB;

/** 默认分片大小：5 MB（§5.1，可配置 1～20 MB） */
export const DEFAULT_CHUNK_SIZE_BYTES = 5 * BYTES_PER_MB;
export const MIN_CHUNK_SIZE_BYTES = 1 * BYTES_PER_MB;
export const MAX_CHUNK_SIZE_BYTES = 20 * BYTES_PER_MB;

/** 默认并发分片数、单片失败重试次数（§5.1 / FR-86） */
export const DEFAULT_CHUNK_CONCURRENCY = 4;
export const DEFAULT_CHUNK_RETRY_TIMES = 3;

/** 上传任务过期时间：24 小时；会话闲置时长：8 小时（§5.3 / 附录 E） */
export const DEFAULT_UPLOAD_TASK_TTL_HOURS = 24;
export const DEFAULT_SESSION_IDLE_HOURS = 8;

/** 默认 API 前缀与后端端口（与 apps/server/src/main.ts 一致） */
export const DEFAULT_API_PREFIX = 'api';
export const DEFAULT_SERVER_PORT = 3000;
