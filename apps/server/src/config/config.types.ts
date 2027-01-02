/** 应用配置类型（T-1.1 / FR-70 / 附录 E）。所有字段均为只读视图。 */

export interface ServerConfig {
  host: string;
  port: number;
  apiPrefix: string;
  /** 受信反向代理 IP 列表；空数组表示不信任 X-Forwarded-For（T-17.1 / §8.1） */
  trustedProxies: string[];
}

export interface StorageConfig {
  /** 存储根目录（绝对路径，相对配置按仓库根解析） */
  root: string;
  /** 分片临时目录（绝对路径，与 root 分离） */
  tempDir: string;
}

export interface DatabaseConfig {
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
  poolSize: number;
  /** 慢查询日志阈值（毫秒），超过即写结构化日志 */
  slowQueryMs: number;
  /** 事务超时（毫秒） */
  transactionTimeoutMs: number;
  /** Prisma 等 ORM 连接串；为空时由连接字段组装 */
  url: string;
}

export interface UploadConfig {
  maxFileSizeBytes: number;
  chunkThresholdBytes: number;
  chunkSizeBytes: number;
  minChunkSizeBytes: number;
  maxChunkSizeBytes: number;
  chunkConcurrency: number;
  chunkRetryTimes: number;
  taskTtlHours: number;
  /** 过期任务定时回收间隔（分钟）；启动时同样会清理（T-7.7） */
  expireSweepIntervalMinutes: number;
  instantUploadEnabled: boolean;
  requestBodyLimitBytes: number;
  allowedExtensions: string[];
}

export interface SessionConfig {
  idleHours: number;
  cleanupIntervalMinutes: number;
  /** HMAC-SHA256 签名密钥（不入库，来自本地 .env） */
  secret: string;
  cookieName: string;
  sameSite: 'lax' | 'strict' | 'none';
  secure: boolean;
}

export interface RateLimitConfig {
  loginMax: number;
  loginWindowSeconds: number;
  uploadMax: number;
  uploadWindowSeconds: number;
  chunkMax: number;
  chunkWindowSeconds: number;
}

export interface AdminConfig {
  initialUsername: string;
  initialPassword: string;
  passwordHashRounds: number;
  /** 密码最小长度（策略下限 8） */
  passwordMinLength: number;
}

export interface LoggingConfig {
  level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  /** 可选应用日志文件路径；为空则只写 stdout（容器外由进程管理器采集） */
  file: string;
  /** 慢请求日志阈值（毫秒） */
  slowRequestMs: number;
}

export interface SecurityConfig {
  /** 同源 + 双重提交 CSRF 校验开关 */
  csrfEnabled: boolean;
  csrfCookieName: string;
  csrfHeaderName: string;
  /** 额外允许的 Origin（如前端独立域名）；空数组时按请求 Host 判定同源 */
  allowedOrigins: string[];
  /** JSON 请求体上限（字节）；超出返回 413 */
  jsonBodyLimitBytes: number;
  /** urlencoded 表单请求体上限（字节）；multipart/octet-stream 走流式解析，不受此限 */
  formBodyLimitBytes: number;
}

export interface AppConfig {
  server: ServerConfig;
  storage: StorageConfig;
  database: DatabaseConfig;
  upload: UploadConfig;
  session: SessionConfig;
  rateLimit: RateLimitConfig;
  admin: AdminConfig;
  logging: LoggingConfig;
  security: SecurityConfig;
}
