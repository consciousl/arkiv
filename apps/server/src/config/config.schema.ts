import { isIP } from 'node:net';
import { isAbsolute, relative } from 'node:path';
import { z } from 'zod';
import {
  EXTENSION_MIME_MAP,
  MIN_CHUNK_SIZE_BYTES,
  getFileCategoryByExtension,
} from '@arkiv/shared';
import type { AppConfig } from './config.types';

/**
 * 配置 schema 与启动校验（T-1.2 / FR-70 / §6.4）。
 * 合并后的原始配置（YAML 默认值 + 环境变量覆盖）在启动时一次性校验，
 * 不通过则打印具体字段与原因并终止启动，避免运行期才崩。
 */

function numeric(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed !== '' && /^-?\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : value;
}

function boolean(value: unknown): unknown {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
}

function extList(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function ipList(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function originList(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

const port = z.number().int().min(1).max(65535);
const bool = z.preprocess(boolean, z.boolean());
const intFromEnv = (message: string, min = 1) =>
  z.preprocess(numeric, z.number().int().min(min, message));
const numFromEnv = (message: string, min = 1) =>
  z.preprocess(numeric, z.number().min(min, message));

const schema = z
  .object({
    server: z.object({
      host: z.string().min(1, '服务监听地址不能为空'),
      port: z.preprocess(numeric, port),
      apiPrefix: z
        .string()
        .min(1, 'API 前缀不能为空')
        .regex(/^[A-Za-z0-9_-]+$/, 'API 前缀只能包含字母、数字、下划线或连字符'),
      trustedProxies: z.preprocess(
        ipList,
        z.array(
          z
            .string()
            .refine((value) => isIP(value) !== 0, '受信代理地址必须为合法的 IPv4/IPv6 地址'),
        ),
      ),
    }),
    storage: z.object({
      root: z.string().min(1, '存储根目录不能为空').refine(isAbsolute, '存储根目录必须是绝对路径'),
      tempDir: z
        .string()
        .min(1, '分片临时目录不能为空')
        .refine(isAbsolute, '分片临时目录必须是绝对路径'),
    }),
    database: z.object({
      host: z.string().min(1, 'MySQL 主机不能为空'),
      port: intFromEnv('MySQL 端口必须为 1～65535 整数'),
      name: z.string().min(1, 'MySQL 数据库名不能为空'),
      user: z.string().min(1, 'MySQL 用户不能为空'),
      password: z.string().min(1, 'MySQL 密码不能为空'),
      poolSize: intFromEnv('连接池大小必须 ≥ 1'),
      slowQueryMs: numFromEnv('慢查询阈值必须 ≥ 1 毫秒'),
      transactionTimeoutMs: intFromEnv('事务超时必须 ≥ 1 毫秒'),
      url: z.string(),
    }),
    upload: z.object({
      maxFileSizeBytes: intFromEnv('单文件上限必须大于 0'),
      chunkThresholdBytes: intFromEnv('分片阈值必须大于 0'),
      chunkSizeBytes: intFromEnv('分片大小必须大于 0'),
      minChunkSizeBytes: intFromEnv('分片大小下限必须大于 0'),
      maxChunkSizeBytes: intFromEnv('分片大小上限必须大于 0'),
      chunkConcurrency: intFromEnv('分片并发数必须 ≥ 1'),
      chunkRetryTimes: intFromEnv('单片重试次数必须 ≥ 1'),
      taskTtlHours: numFromEnv('任务过期时间必须 ≥ 0.001 小时（约 3.6 秒）', 0.001),
      expireSweepIntervalMinutes: numFromEnv('过期任务回收间隔必须 ≥ 0.01 分钟', 0.01),
      instantUploadEnabled: bool,
      requestBodyLimitBytes: intFromEnv('请求体大小限制必须大于 0'),
      allowedExtensions: z.preprocess(
        extList,
        z
          .array(z.string().regex(/^\.[a-z0-9]+$/, '扩展名须为小写且以点号开头'))
          .min(1, '格式白名单至少包含 1 个扩展名'),
      ),
    }),
    session: z.object({
      idleHours: numFromEnv('会话闲置时长必须 ≥ 0.01 小时', 0.01),
      cleanupIntervalMinutes: intFromEnv('过期会话清理间隔必须 ≥ 1 分钟'),
      secret: z.string(),
      cookieName: z.string().min(1, '会话 cookie 名称不能为空'),
      sameSite: z.enum(['lax', 'strict', 'none']),
      secure: bool,
    }),
    rateLimit: z.object({
      loginMax: intFromEnv('登录限流次数必须 ≥ 1'),
      loginWindowSeconds: intFromEnv('登录限流窗口秒数必须 ≥ 1'),
      uploadMax: intFromEnv('上传限流次数必须 ≥ 1'),
      uploadWindowSeconds: intFromEnv('上传限流窗口秒数必须 ≥ 1'),
      chunkMax: intFromEnv('分片限流次数必须 ≥ 1'),
      chunkWindowSeconds: intFromEnv('分片限流窗口秒数必须 ≥ 1'),
    }),
    admin: z.object({
      initialUsername: z.string().min(1, '初始超管账号不能为空'),
      initialPassword: z.string().min(1, '初始超管密码不能为空'),
      passwordHashRounds: z.preprocess(numeric, z.number().int().min(4).max(20)),
      passwordMinLength: intFromEnv('密码最小长度必须 ≥ 8', 8),
    }),
    logging: z.object({
      level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
      file: z.string(),
      slowRequestMs: numFromEnv('慢请求阈值必须 ≥ 1 毫秒'),
    }),
    security: z.object({
      csrfEnabled: bool,
      csrfCookieName: z.string().min(1, 'CSRF cookie 名称不能为空'),
      csrfHeaderName: z.string().min(1, 'CSRF 请求头名称不能为空'),
      allowedOrigins: z.preprocess(
        originList,
        z.array(
          z.string().regex(/^https?:\/\/[^/]+$/i, '允许的 Origin 须为 http(s)://host[:port]'),
        ),
      ),
      jsonBodyLimitBytes: intFromEnv('JSON 请求体上限必须大于 0'),
      formBodyLimitBytes: intFromEnv('表单请求体上限必须大于 0'),
    }),
  })
  .superRefine((cfg, ctx) => {
    const u = cfg.upload;
    if (u.minChunkSizeBytes > u.maxChunkSizeBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'minChunkSizeBytes'],
        message: '分片大小下限不能大于上限',
      });
    }
    if (u.chunkSizeBytes < u.minChunkSizeBytes || u.chunkSizeBytes > u.maxChunkSizeBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'chunkSizeBytes'],
        message: `分片大小必须在 ${u.minChunkSizeBytes}～${u.maxChunkSizeBytes} 字节范围内`,
      });
    }
    if (u.chunkThresholdBytes < u.chunkSizeBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'chunkThresholdBytes'],
        message: '分片触发阈值不能小于分片大小',
      });
    }
    if (u.maxFileSizeBytes <= u.chunkThresholdBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'maxFileSizeBytes'],
        message: '单文件上限必须大于分片触发阈值',
      });
    }
    if (u.requestBodyLimitBytes < u.maxFileSizeBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'requestBodyLimitBytes'],
        message: '请求体大小限制不能小于单文件上限',
      });
    }
    if (u.minChunkSizeBytes < MIN_CHUNK_SIZE_BYTES || u.maxChunkSizeBytes > 20 * 1024 * 1024) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'maxChunkSizeBytes'],
        message: `分片大小范围必须在 ${MIN_CHUNK_SIZE_BYTES}～${20 * 1024 * 1024} 字节内（§5.1）`,
      });
    }
    // T-4.1：白名单增减必须在共享 MIME/分类映射内有定义，
    // 否则「配置允许」但三重校验不认，前后端会出现不一致。
    const unsupported = u.allowedExtensions.filter(
      (ext) => !(ext in EXTENSION_MIME_MAP) || !getFileCategoryByExtension(ext),
    );
    if (unsupported.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['upload', 'allowedExtensions'],
        message: `扩展名 ${unsupported.join('、')} 缺少 MIME/分类映射，不能加入白名单`,
      });
    }

    const { root, tempDir } = cfg.storage;
    if (root === tempDir) {
      ctx.addIssue({
        code: 'custom',
        path: ['storage', 'tempDir'],
        message: '分片临时目录必须与存储根目录分离',
      });
    } else {
      const rel = relative(root, tempDir);
      if (
        rel !== '..' &&
        !rel.startsWith(`..${'\\'}`) &&
        !rel.startsWith('../') &&
        !isAbsolute(rel)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['storage', 'tempDir'],
          message: '分片临时目录不能位于存储根目录内部（§5.4）',
        });
      }
    }
  });

export class ConfigValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`配置校验失败（共 ${issues.length} 项）：\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigValidationError';
  }
}

/** 校验并输出具体字段与原因；占位密码仅告警，不阻断尚未配置数据库凭据的本地开发启动 */
export function parseAppConfig(raw: unknown): AppConfig {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.join('.') || '根配置';
      return `${path}: ${issue.message}`;
    });
    throw new ConfigValidationError(issues);
  }

  const cfg: AppConfig = result.data;
  if (cfg.session.secret.length < 32 || cfg.session.secret === 'CHANGE_ME') {
    throw new ConfigValidationError([
      'session.secret: 必须在 .env 中配置至少 32 位的随机 SESSION_SECRET（不得使用 CHANGE_ME）',
    ]);
  }
  if (cfg.database.password === 'CHANGE_ME' || cfg.admin.initialPassword === 'CHANGE_ME') {
    console.warn(
      '[config] 检测到 CHANGE_ME 占位密码：正式使用前请在 .env 中填写真实密码（T-0.4 凭据到位后需复验数据库连通）',
    );
  }
  return cfg;
}
