import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { parse as parseYaml } from 'yaml';
import { parseAppConfig } from './config.schema';
import type { AppConfig } from './config.types';

/**
 * 配置加载器（T-1.1 / T-1.2 / FR-70）：`config/default.yaml` 作为默认值，`.env` 与进程环境变量逐项覆盖，
 * 合并后的原始配置交由 `config.schema.ts` 在启动阶段一次性校验。
 * T-1.3 将在其上封装只读、类型化的配置服务。
 */

type RawRecord = Record<string, unknown>;
type RawConfig = Record<string, RawRecord>;

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, 'config', 'default.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('找不到仓库根 config/default.yaml，请从项目目录内启动应用');
}

/** 空字符串的环境变量不会回退到默认值，交由 schema 报出具体字段错误 */
function envOr(envKey: string, fallback: unknown): unknown {
  return process.env[envKey] ?? fallback;
}

function resolvePath(root: string, value: unknown): string {
  const text = String(value ?? '');
  return isAbsolute(text) ? text : resolve(root, text);
}

function buildDatabaseUrl(db: RawRecord): string {
  const user = encodeURIComponent(String(db.user ?? ''));
  const password = encodeURIComponent(String(db.password ?? ''));
  return `mysql://${user}:${password}@${String(db.host ?? '')}:${String(db.port ?? '')}/${String(db.name ?? '')}`;
}

export function loadAppConfig(): AppConfig {
  const root = findRepoRoot(process.cwd());
  const envPath = join(root, '.env');
  if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

  const file = parseYaml(readFileSync(join(root, 'config', 'default.yaml'), 'utf8')) as RawConfig;
  const server = file.server ?? {};
  const storage = file.storage ?? {};
  const db = file.database ?? {};
  const upload = file.upload ?? {};
  const session = file.session ?? {};
  const rate = file.rateLimit ?? {};
  const admin = file.admin ?? {};
  const logging = file.logging ?? {};
  const security = file.security ?? {};

  const raw: RawConfig = {
    server: {
      host: envOr('SERVER_HOST', server.host),
      port: envOr('SERVER_PORT', server.port),
      apiPrefix: envOr('API_PREFIX', server.apiPrefix),
      trustedProxies: envOr('TRUSTED_PROXY_IPS', server.trustedProxies ?? []),
    },
    storage: {
      root: resolvePath(root, envOr('STORAGE_ROOT', storage.root)),
      tempDir: resolvePath(root, envOr('STORAGE_TEMP_DIR', storage.tempDir)),
    },
    database: {
      host: envOr('DB_HOST', db.host),
      port: envOr('DB_PORT', db.port),
      name: envOr('DB_NAME', db.name),
      user: envOr('DB_USER', db.user),
      password: envOr('DB_PASSWORD', db.password),
      poolSize: envOr('DB_POOL_SIZE', db.poolSize),
      slowQueryMs: envOr('DB_SLOW_QUERY_MS', db.slowQueryMs),
      transactionTimeoutMs: envOr('DB_TRANSACTION_TIMEOUT_MS', db.transactionTimeoutMs),
      url: envOr('DATABASE_URL', db.url ?? ''),
    },
    upload: {
      maxFileSizeBytes: envOr('UPLOAD_MAX_FILE_SIZE_BYTES', upload.maxFileSizeBytes),
      chunkThresholdBytes: envOr('UPLOAD_CHUNK_THRESHOLD_BYTES', upload.chunkThresholdBytes),
      chunkSizeBytes: envOr('UPLOAD_CHUNK_SIZE_BYTES', upload.chunkSizeBytes),
      minChunkSizeBytes: envOr('UPLOAD_MIN_CHUNK_SIZE_BYTES', upload.minChunkSizeBytes),
      maxChunkSizeBytes: envOr('UPLOAD_MAX_CHUNK_SIZE_BYTES', upload.maxChunkSizeBytes),
      chunkConcurrency: envOr('UPLOAD_CHUNK_CONCURRENCY', upload.chunkConcurrency),
      chunkRetryTimes: envOr('UPLOAD_CHUNK_RETRY_TIMES', upload.chunkRetryTimes),
      taskTtlHours: envOr('UPLOAD_TASK_TTL_HOURS', upload.taskTtlHours),
      expireSweepIntervalMinutes: envOr(
        'UPLOAD_EXPIRE_SWEEP_INTERVAL_MINUTES',
        upload.expireSweepIntervalMinutes,
      ),
      instantUploadEnabled: envOr('INSTANT_UPLOAD_ENABLED', upload.instantUploadEnabled),
      requestBodyLimitBytes: envOr('REQUEST_BODY_LIMIT_BYTES', upload.requestBodyLimitBytes),
      allowedExtensions: envOr('UPLOAD_ALLOWED_EXTENSIONS', upload.allowedExtensions),
    },
    session: {
      idleHours: envOr('SESSION_IDLE_HOURS', session.idleHours),
      cleanupIntervalMinutes: envOr(
        'SESSION_CLEANUP_INTERVAL_MINUTES',
        session.cleanupIntervalMinutes,
      ),
      secret: envOr('SESSION_SECRET', session.secret),
      cookieName: envOr('SESSION_COOKIE_NAME', session.cookieName),
      sameSite: envOr('SESSION_SAME_SITE', session.sameSite),
      secure: envOr('SESSION_SECURE', session.secure),
    },
    rateLimit: {
      loginMax: envOr('RATE_LIMIT_LOGIN_MAX', rate.loginMax),
      loginWindowSeconds: envOr('RATE_LIMIT_LOGIN_WINDOW_SECONDS', rate.loginWindowSeconds),
      uploadMax: envOr('RATE_LIMIT_UPLOAD_MAX', rate.uploadMax),
      uploadWindowSeconds: envOr('RATE_LIMIT_UPLOAD_WINDOW_SECONDS', rate.uploadWindowSeconds),
      chunkMax: envOr('RATE_LIMIT_CHUNK_MAX', rate.chunkMax),
      chunkWindowSeconds: envOr('RATE_LIMIT_CHUNK_WINDOW_SECONDS', rate.chunkWindowSeconds),
    },
    admin: {
      initialUsername: envOr('ADMIN_INITIAL_USERNAME', admin.initialUsername),
      initialPassword: envOr('ADMIN_INITIAL_PASSWORD', admin.initialPassword),
      passwordHashRounds: envOr('PASSWORD_HASH_ROUNDS', admin.passwordHashRounds),
      passwordMinLength: envOr('PASSWORD_MIN_LENGTH', admin.passwordMinLength),
    },
    logging: {
      level: envOr('LOG_LEVEL', logging.level),
      file: String(envOr('LOG_FILE', logging.file) ?? '').trim()
        ? resolvePath(root, envOr('LOG_FILE', logging.file))
        : '',
      slowRequestMs: envOr('LOG_SLOW_REQUEST_MS', logging.slowRequestMs),
    },
    security: {
      csrfEnabled: envOr('CSRF_ENABLED', security.csrfEnabled),
      csrfCookieName: envOr('CSRF_COOKIE_NAME', security.csrfCookieName),
      csrfHeaderName: envOr('CSRF_HEADER_NAME', security.csrfHeaderName),
      allowedOrigins: envOr('CSRF_ALLOWED_ORIGINS', security.allowedOrigins ?? []),
      jsonBodyLimitBytes: envOr('JSON_BODY_LIMIT_BYTES', security.jsonBodyLimitBytes),
      formBodyLimitBytes: envOr('FORM_BODY_LIMIT_BYTES', security.formBodyLimitBytes),
    },
  };
  if (!raw.database.url) raw.database.url = buildDatabaseUrl(raw.database);

  return parseAppConfig(raw);
}

let cached: AppConfig | undefined;

/** 只读配置快照（T-1.3 将改为 NestJS Provider 注入） */
export function getAppConfig(): AppConfig {
  if (!cached) cached = loadAppConfig();
  return cached;
}
