import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { parse as parseYaml } from 'yaml';
import type { AppConfig } from './config.types';

/**
 * 配置加载器（T-1.1 / FR-70）：`config/default.yaml` 作为默认值，`.env` 与进程环境变量逐项覆盖。
 * 范围与交叉约束由 T-1.2 的 schema 在启动阶段集中校验；本文件只负责读取与合并。
 * T-1.3 将在其上封装只读、类型化的配置服务。
 */

type RawConfig = Record<string, Record<string, unknown>>;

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

function str(envKey: string, fallback: string): string {
  const value = process.env[envKey];
  return value === undefined || value === '' ? fallback : value;
}

function num(envKey: string, fallback: number): number {
  const value = process.env[envKey];
  return value === undefined || value === '' ? fallback : Number(value);
}

function bool(envKey: string, fallback: boolean): boolean {
  const value = process.env[envKey];
  if (value === undefined || value === '') return fallback;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function stringList(envKey: string, fallback: string[]): string[] {
  const value = process.env[envKey];
  if (value === undefined || value === '') return [...fallback];
  return value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function resolvePath(root: string, value: string): string {
  return isAbsolute(value) ? value : resolve(root, value);
}

function buildDatabaseUrl(cfg: AppConfig['database']): string {
  if (cfg.url) return cfg.url;
  const user = encodeURIComponent(cfg.user);
  const password = encodeURIComponent(cfg.password);
  return `mysql://${user}:${password}@${cfg.host}:${cfg.port}/${cfg.name}`;
}

export function loadAppConfig(): AppConfig {
  const root = findRepoRoot(process.cwd());
  const envPath = join(root, '.env');
  if (existsSync(envPath)) loadDotenv({ path: envPath, quiet: true });

  const raw = parseYaml(readFileSync(join(root, 'config', 'default.yaml'), 'utf8')) as RawConfig;
  const server = raw.server ?? {};
  const storage = raw.storage ?? {};
  const db = raw.database ?? {};
  const upload = raw.upload ?? {};
  const session = raw.session ?? {};
  const rate = raw.rateLimit ?? {};
  const admin = raw.admin ?? {};
  const logging = raw.logging ?? {};

  const config: AppConfig = {
    server: {
      host: str('SERVER_HOST', String(server.host ?? '127.0.0.1')),
      port: num('SERVER_PORT', Number(server.port ?? 3000)),
      apiPrefix: str('API_PREFIX', String(server.apiPrefix ?? 'api')),
    },
    storage: {
      root: resolvePath(root, str('STORAGE_ROOT', String(storage.root ?? './storage'))),
      tempDir: resolvePath(root, str('STORAGE_TEMP_DIR', String(storage.tempDir ?? './temp'))),
    },
    database: {
      host: str('DB_HOST', String(db.host ?? '127.0.0.1')),
      port: num('DB_PORT', Number(db.port ?? 3306)),
      name: str('DB_NAME', String(db.name ?? 'arkiv')),
      user: str('DB_USER', String(db.user ?? 'arkiv')),
      password: str('DB_PASSWORD', String(db.password ?? 'CHANGE_ME')),
      poolSize: num('DB_POOL_SIZE', Number(db.poolSize ?? 10)),
      url: str('DATABASE_URL', String(db.url ?? '')),
    },
    upload: {
      maxFileSizeBytes: num('UPLOAD_MAX_FILE_SIZE_BYTES', Number(upload.maxFileSizeBytes ?? 0)),
      chunkThresholdBytes: num(
        'UPLOAD_CHUNK_THRESHOLD_BYTES',
        Number(upload.chunkThresholdBytes ?? 0),
      ),
      chunkSizeBytes: num('UPLOAD_CHUNK_SIZE_BYTES', Number(upload.chunkSizeBytes ?? 0)),
      minChunkSizeBytes: num('UPLOAD_MIN_CHUNK_SIZE_BYTES', Number(upload.minChunkSizeBytes ?? 0)),
      maxChunkSizeBytes: num('UPLOAD_MAX_CHUNK_SIZE_BYTES', Number(upload.maxChunkSizeBytes ?? 0)),
      chunkConcurrency: num('UPLOAD_CHUNK_CONCURRENCY', Number(upload.chunkConcurrency ?? 4)),
      chunkRetryTimes: num('UPLOAD_CHUNK_RETRY_TIMES', Number(upload.chunkRetryTimes ?? 3)),
      taskTtlHours: num('UPLOAD_TASK_TTL_HOURS', Number(upload.taskTtlHours ?? 24)),
      instantUploadEnabled: bool('INSTANT_UPLOAD_ENABLED', upload.instantUploadEnabled !== false),
      requestBodyLimitBytes: num(
        'REQUEST_BODY_LIMIT_BYTES',
        Number(upload.requestBodyLimitBytes ?? 0),
      ),
      allowedExtensions: stringList(
        'UPLOAD_ALLOWED_EXTENSIONS',
        Array.isArray(upload.allowedExtensions) ? upload.allowedExtensions.map(String) : [],
      ),
    },
    session: {
      idleHours: num('SESSION_IDLE_HOURS', Number(session.idleHours ?? 8)),
      cookieName: str('SESSION_COOKIE_NAME', String(session.cookieName ?? 'arkiv_session')),
      sameSite: str(
        'SESSION_SAME_SITE',
        String(session.sameSite ?? 'lax'),
      ) as AppConfig['session']['sameSite'],
      secure: bool('SESSION_SECURE', session.secure === true),
    },
    rateLimit: {
      loginMax: num('RATE_LIMIT_LOGIN_MAX', Number(rate.loginMax ?? 10)),
      loginWindowSeconds: num(
        'RATE_LIMIT_LOGIN_WINDOW_SECONDS',
        Number(rate.loginWindowSeconds ?? 60),
      ),
      uploadMax: num('RATE_LIMIT_UPLOAD_MAX', Number(rate.uploadMax ?? 30)),
      uploadWindowSeconds: num(
        'RATE_LIMIT_UPLOAD_WINDOW_SECONDS',
        Number(rate.uploadWindowSeconds ?? 60),
      ),
      chunkMax: num('RATE_LIMIT_CHUNK_MAX', Number(rate.chunkMax ?? 120)),
      chunkWindowSeconds: num(
        'RATE_LIMIT_CHUNK_WINDOW_SECONDS',
        Number(rate.chunkWindowSeconds ?? 60),
      ),
    },
    admin: {
      initialUsername: str('ADMIN_INITIAL_USERNAME', String(admin.initialUsername ?? 'admin')),
      initialPassword: str('ADMIN_INITIAL_PASSWORD', String(admin.initialPassword ?? 'CHANGE_ME')),
      passwordHashRounds: num('PASSWORD_HASH_ROUNDS', Number(admin.passwordHashRounds ?? 12)),
    },
    logging: {
      level: str('LOG_LEVEL', String(logging.level ?? 'info')) as AppConfig['logging']['level'],
    },
  };

  config.database.url = buildDatabaseUrl(config.database);
  return config;
}

let cached: AppConfig | undefined;

/** 只读配置快照（T-1.3 将改为 NestJS Provider 注入） */
export function getAppConfig(): AppConfig {
  if (!cached) cached = loadAppConfig();
  return cached;
}
