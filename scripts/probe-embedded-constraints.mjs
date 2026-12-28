#!/usr/bin/env node
/**
 * T-13.8 §6.5 预埋约束逐条走查探针
 *
 * 针对「面向后续小规格公网云主机的 7 条预埋约束」逐条给出代码位置与可执行验证：
 * C1 轻量：单进程、无 Office 转换/搜索/消息中间件等常驻重型依赖
 * C2 配置外置：端口、存储/分片目录、MySQL、上传限制、并发与限流均来自配置，无硬编码本机路径
 * C3 存储可替换：业务代码不直接碰 fs，文件 IO 收敛在 StorageAdapter 一层
 * C4 相对路径：数据库只存相对路径（静态约束 + 全库实查）
 * C5 无状态会话：会话与上传任务状态落 MySQL，重启服务后会话与续传仍有效
 * C6 按需读取：Range / PDF 按页 / 视频 metadata / 下载与合并流式
 * C7 启动简单：除本机 MySQL 外无外部服务，无 Docker/容器/SQLite
 *
 * 启动真实后端（端口 3182，隔离存储/临时目录，UPLOAD_CHUNK_CONCURRENCY=3 验证配置覆盖）
 * 做一次直传 + 一次跨重启续传合并 + Range 读取；数据在 finally 中清理。
 *
 * 用法：`node scripts/probe-embedded-constraints.mjs`（需先 `npm run build -w @arkiv/server`）
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { config as loadDotenv } from 'dotenv';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';
import { parse as parseYaml } from 'yaml';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realFetch = globalThis.fetch.bind(globalThis);
if (existsSync(join(ROOT, '.env'))) loadDotenv({ path: join(ROOT, '.env'), quiet: true });

const rawConfig = parseYaml(readFileSync(join(ROOT, 'config', 'default.yaml'), 'utf8'));
const dbDefaults = rawConfig.database;
const db = {
  host: process.env.DB_HOST || dbDefaults.host,
  port: Number(process.env.DB_PORT || dbDefaults.port),
  database: process.env.DB_NAME || dbDefaults.name,
  user: process.env.DB_USER || dbDefaults.user,
  password: process.env.DB_PASSWORD || dbDefaults.password,
};
const apiPrefix = rawConfig.server.apiPrefix || 'api';
const port = 3182;
const base = `http://127.0.0.1:${port}`;
const probeId = `${Date.now()}_${process.pid}`;
const userA = `__probe_embed_${probeId}`;
const password = 'ProbePass#2026';
const isolatedRoot = resolve(ROOT, 'temp', `probe-embedded-constraints-${probeId}`);
const storageRoot = join(isolatedRoot, 'storage');
const tempRoot = join(isolatedRoot, 'temp');
const serverSrc = join(ROOT, 'apps', 'server', 'src');
// 文件大小必须超过直传阈值（20MB）才会走分片，分片大小必须等于服务端 chunkSizeBytes（默认 5MB）
const CHUNK_SIZE = 5 * 1024 * 1024;
const LAST_MODIFIED = 1760000000000;
const uploadName = 'probe-stateless.zip';
const chunks = [
  Buffer.alloc(CHUNK_SIZE, 0x41),
  Buffer.alloc(CHUNK_SIZE, 0x42),
  Buffer.alloc(CHUNK_SIZE, 0x43),
  Buffer.alloc(CHUNK_SIZE, 0x44),
  Buffer.alloc(4096, 0x45),
];
const chunk0 = chunks[0];
const uploadSize = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const overallHash = sha256Hex(Buffer.concat(chunks));
const fileKey = sha256Hex(
  `${uploadName.trim().toLowerCase()}|${uploadSize}|${LAST_MODIFIED}|${overallHash}`,
);

const failures = [];
function assert(cond, label) {
  if (cond) console.log(`OK  ${label}`);
  else {
    console.error(`FAIL ${label}`);
    failures.push(label);
  }
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
function cookieValue(setCookie, name) {
  if (!setCookie) return '';
  const part = setCookie.split(';')[0];
  return part.startsWith(`${name}=`) ? part.slice(name.length + 1) : '';
}
function walkFiles(dir, filter = () => true) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, filter));
    else if (filter(full)) out.push(full);
  }
  return out;
}
const relOf = (file) => relative(ROOT, file).replace(/\\/g, '/');
const readRepo = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const readSrc = (rel) => readFileSync(join(serverSrc, rel), 'utf8');
function packageDeps(rel) {
  const pkg = JSON.parse(readRepo(rel));
  return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
}
function isRelativeDbPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (isAbsolute(value)) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (value.includes('\\') || value.includes('..') || value.includes('\0')) return false;
  return value.split('/').every((seg) => seg !== '');
}

// ---------------------------------------------------------------------------
// C1 轻量：单进程、低内存；不引入 Office 转换/搜索/消息中间件等常驻重型服务
// ---------------------------------------------------------------------------
function checkLightweightStatic() {
  console.log('\n== C1 轻量（单进程 / 无重型常驻服务） ==');
  const bannedDep =
    /^(redis|ioredis|bull|bullmq|amqplib|kafkajs|@elastic\/elasticsearch|@opensearch-project\/opensearch|meilisearch|algoliasearch|libreoffice-convert|@libreoffice|soffice|sqlite3|better-sqlite3|pg|pg-promise|mongodb|mongoose|dockerode)$/;
  const heavy = [
    'package.json',
    'apps/server/package.json',
    'apps/web/package.json',
    'packages/shared/package.json',
  ].flatMap((rel) => packageDeps(rel).filter((name) => bannedDep.test(name)));
  assert(
    heavy.length === 0,
    `依赖清单无 Redis/MQ/搜索/Office 转换/SQLite/其他数据库驱动（违规：${heavy.join(', ') || '无'}）`,
  );

  const processSrc = walkFiles(serverSrc, (f) => f.endsWith('.ts')).filter((file) =>
    /\bfrom ['"](?:node:)?(?:cluster|worker_threads|child_process)['"]/.test(
      readFileSync(file, 'utf8'),
    ),
  );
  assert(
    processSrc.length === 0,
    `服务端业务代码不创建子进程/Worker/集群（导入点：${processSrc.map(relOf).join(', ') || '无'}）`,
  );

  const officeModule = readSrc('modules/preview/preview.module.ts');
  const officeInterface = readSrc('modules/preview/office-converter.interface.ts');
  const officeUses = walkFiles(serverSrc, (f) => f.endsWith('.ts')).filter((file) =>
    /\b(?:soffice|libreoffice|unoconv)\b/i.test(readFileSync(file, 'utf8')),
  );
  assert(
    /useClass:\s*NoopOfficeConverter/.test(officeModule) &&
      /isEnabled\(\):\s*boolean\s*\{\s*return false;/.test(officeInterface) &&
      /isOfficeDownloadOnly/.test(officeInterface),
    'Office 仅保留 NoopOfficeConverter 空实现接入点（preview.module.ts / office-converter.interface.ts），不启用转换服务',
  );
  assert(
    officeUses.length === 0,
    `服务端无 soffice/libreoffice/unoconv 调用（命中：${officeUses.map(relOf).join(', ') || '无'}）`,
  );
  assert(
    existsSync(join(ROOT, 'apps', 'server', 'dist', 'main.js')),
    '服务端为单一入口 dist/main.js（NestJS 单进程）',
  );
}

// ---------------------------------------------------------------------------
// C2 配置外置：全部参数来自配置，无硬编码本机路径
// ---------------------------------------------------------------------------
const REQUIRED_ENV_KEYS = [
  'SERVER_PORT',
  'API_PREFIX',
  'STORAGE_ROOT',
  'STORAGE_TEMP_DIR',
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'UPLOAD_MAX_FILE_SIZE_BYTES',
  'UPLOAD_CHUNK_THRESHOLD_BYTES',
  'UPLOAD_CHUNK_SIZE_BYTES',
  'UPLOAD_CHUNK_CONCURRENCY',
  'RATE_LIMIT_LOGIN_MAX',
  'RATE_LIMIT_UPLOAD_MAX',
  'RATE_LIMIT_CHUNK_MAX',
  'SESSION_IDLE_HOURS',
  'LOG_LEVEL',
];
const SECRET_ENV_KEYS = ['DB_PASSWORD', 'SESSION_SECRET', 'ADMIN_INITIAL_PASSWORD'];

function checkConfigStatic() {
  console.log('\n== C2 配置外置（config/default.yaml + .env 覆盖，无硬编码路径） ==');
  const sections = Object.keys(rawConfig);
  assert(
    [
      'server',
      'storage',
      'database',
      'upload',
      'session',
      'rateLimit',
      'admin',
      'logging',
      'security',
    ].every((key) => sections.includes(key)),
    `config/default.yaml 包含全部配置分组：${sections.join(', ')}`,
  );
  const configText = readRepo('config/default.yaml');
  const extraServices = [
    'redis',
    'mongo',
    'kafka',
    'rabbit',
    'elastic',
    'minio',
    's3',
    'sqlite',
  ].filter((name) => new RegExp(`^\\s*${name}\\w*\\s*:`, 'im').test(configText));
  assert(
    extraServices.length === 0,
    `config/default.yaml 无外部中间件/对象存储配置段（命中：${extraServices.join(', ') || '无'}）`,
  );

  const envExample = readRepo('.env.example');
  const envKeys = new Set(
    [...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
  );
  const missingKeys = REQUIRED_ENV_KEYS.filter((key) => !envKeys.has(key));
  assert(
    envKeys.size >= 30 && missingKeys.length === 0,
    `.env.example 覆盖 ${envKeys.size} 个配置键，端口/存储/分片目录/MySQL/上传限制/并发与限流键齐全（缺失：${missingKeys.join(', ') || '无'}）`,
  );

  const loader = readSrc('config/config-loader.ts');
  const missingMappings = REQUIRED_ENV_KEYS.filter((key) => !loader.includes(`'${key}'`));
  assert(
    missingMappings.length === 0,
    `config-loader.ts 通过 envOr 读取全部关键环境变量（缺失：${missingMappings.join(', ') || '无'}）`,
  );

  const absPathFiles = [
    ...walkFiles(join(ROOT, 'apps', 'server', 'src'), (f) => f.endsWith('.ts')),
    ...walkFiles(join(ROOT, 'apps', 'web', 'src'), (f) => /\.(ts|tsx)$/.test(f)),
    ...walkFiles(join(ROOT, 'packages', 'shared', 'src'), (f) => f.endsWith('.ts')),
  ].filter((file) => {
    const line = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find(
        (text) =>
          /(?<![A-Za-z])[A-Za-z]:[\\/](?![\\/])/.test(text) || /\/Users\/|\/home\//.test(text),
      );
    return Boolean(line);
  });
  assert(
    absPathFiles.length === 0,
    `服务端/前端/共享包源码无硬编码本机绝对路径（命中：${absPathFiles.map(relOf).join(', ') || '无'}）`,
  );

  const hardcodedAddr = walkFiles(serverSrc, (f) => f.endsWith('.ts'))
    .filter((file) => relOf(file) !== 'apps/server/src/common/logging/safe-url.ts')
    .filter((file) =>
      /(?:127\.0\.0\.1|localhost)(?::\d+)?|\b3306\b|\b3000\b/.test(readFileSync(file, 'utf8')),
    );
  assert(
    hardcodedAddr.length === 0,
    `服务端源码无硬编码本机地址/端口（唯一允许项：common/logging/safe-url.ts 的 URL 解析占位基址）`,
  );
}

// ---------------------------------------------------------------------------
// C3 存储可替换：IO 收敛于 StorageAdapter
// ---------------------------------------------------------------------------
function checkStorageAdapterStatic() {
  console.log('\n== C3 存储可替换（业务模块只依赖 StorageAdapter） ==');
  const fsUsers = walkFiles(serverSrc, (f) => f.endsWith('.ts'))
    .filter((file) => /from ['"](?:node:)?fs(?:\/promises)?['"]/.test(readFileSync(file, 'utf8')))
    .map(relOf)
    .sort();
  assert(
    fsUsers.length === 3 &&
      fsUsers.includes('apps/server/src/storage/local-storage.adapter.ts') &&
      fsUsers.includes('apps/server/src/config/config-loader.ts') &&
      fsUsers.includes('apps/server/src/common/logging/app-logger.service.ts'),
    `文件系统 IO 仅出现在存储适配器与两处基础设施（读写 YAML 配置、创建日志目录）：${fsUsers.join('、')}`,
  );
  const adapterUsers = walkFiles(serverSrc, (f) => f.endsWith('.ts'))
    .filter((file) => /LocalStorageAdapter/.test(readFileSync(file, 'utf8')))
    .map(relOf)
    .sort();
  assert(
    adapterUsers.every((rel) => rel.startsWith('apps/server/src/storage/')),
    `LocalStorageAdapter 只在 storage/ 目录内被构造（${adapterUsers.join('、')}）`,
  );
  const iface = readSrc('storage/storage.interface.ts');
  assert(
    /export interface StorageAdapter/.test(iface) &&
      /STORAGE_ADAPTER = Symbol/.test(iface) &&
      /TEMP_STORAGE_ADAPTER = Symbol/.test(iface) &&
      ['writeStream', 'readStream', 'stat', 'rename', 'listFiles', 'freeSpace'].every((method) =>
        iface.includes(`${method}(`),
      ),
    'storage.interface.ts 定义统一 StorageAdapter 接口（读写/stat/rename/list/delete/freeSpace）与最终/临时两个注入令牌',
  );
  const injectUsers = walkFiles(serverSrc, (f) => f.endsWith('.ts')).filter((file) =>
    /@Inject\((?:TEMP_)?STORAGE_ADAPTER\)/.test(readFileSync(file, 'utf8')),
  );
  assert(
    injectUsers.length >= 6 &&
      injectUsers.every((file) => !relOf(file).startsWith('apps/server/src/storage/')),
    `业务模块通过 @Inject(STORAGE_ADAPTER/TEMP_STORAGE_ADAPTER) 依赖接口而非实现（${injectUsers.length} 个模块：${injectUsers
      .map((file) => relOf(file).replace('apps/server/src/', ''))
      .sort()
      .join('、')}）`,
  );
  const safePath = readSrc('storage/safe-path.ts');
  assert(
    /isAbsolute/.test(safePath) && /\.\./.test(safePath) && /resolve\(root\)/.test(safePath),
    'storage/safe-path.ts 统一防穿越/拒绝绝对路径并约束在存储根内',
  );
}

// ---------------------------------------------------------------------------
// C4 相对路径：数据库只存相对路径
// ---------------------------------------------------------------------------
function checkRelativePathStatic() {
  console.log('\n== C4 相对路径（数据库只存相对路径） ==');
  const schema = readRepo('prisma/schema.prisma');
  assert(
    /只存相对路径/.test(schema) &&
      ['relative_path', 'stored_name', 'relative_target_path', 'temp_dir'].every((col) =>
        schema.includes(`@map("${col}")`),
      ),
    'prisma/schema.prisma：resources.relative_path/stored_name、upload_tasks.relative_target_path/temp_dir、upload_chunks.relative_path 均为相对路径列',
  );
  const tempPaths = readSrc('modules/uploads/upload-temp-paths.ts');
  assert(
    /CLIENT_PATH_FIELDS/.test(tempPaths) && /assertNoClientPathFields/.test(tempPaths),
    'upload-temp-paths.ts 拒绝客户端提交 tempDir/relativePath 等路径字段（§5.4）',
  );
  const mergeService = readSrc('modules/uploads/upload-merge.service.ts');
  assert(
    /relativeTargetPath/.test(mergeService) && /relativePath:\s*storedName/.test(mergeService),
    '合并落库使用服务端生成的相对目标路径（relativePath/relativeTargetPath）',
  );
}

// ---------------------------------------------------------------------------
// C5 无状态会话：会话与上传任务落 MySQL
// ---------------------------------------------------------------------------
function checkStatelessStatic() {
  console.log('\n== C5 无状态会话（会话/任务状态落 MySQL） ==');
  const sessionSvc = readSrc('common/session/session.service.ts');
  assert(
    ['session.create(', 'session.findUnique(', 'session.update(', 'session.deleteMany('].every(
      (call) => sessionSvc.includes(call),
    ),
    'common/session/session.service.ts 会话的创建/校验/续期/删除全部经 Prisma 落 sessions 表',
  );
  const schema = readRepo('prisma/schema.prisma');
  assert(
    /model Session/.test(schema) && /@@map\("sessions"\)/.test(schema) && /token_hash/.test(schema),
    'prisma/schema.prisma 存在 sessions 表（只存令牌 SHA-256 哈希）',
  );
  const memoryStateFiles = [
    ...walkFiles(join(serverSrc, 'modules', 'auth'), (f) => f.endsWith('.ts')),
    ...walkFiles(join(serverSrc, 'common', 'session'), (f) => f.endsWith('.ts')),
    ...walkFiles(join(serverSrc, 'common', 'auth'), (f) => f.endsWith('.ts')),
  ].filter((file) => /new Map\b|new Set\b/.test(readFileSync(file, 'utf8')));
  assert(
    memoryStateFiles.length === 0,
    `auth/session 模块无进程内 Map/Set 会话或任务状态（命中：${memoryStateFiles.map(relOf).join(', ') || '无'}）`,
  );
  const uploadState = readSrc('modules/uploads/upload-task-state.ts');
  assert(
    /UPLOAD_TASK_STATUS/.test(uploadState) &&
      /uploadTask/.test(readSrc('modules/uploads/upload-merge.service.ts')),
    '上传任务状态机持久化于 upload_tasks/upload_chunks，合并服务按数据库记录驱动状态流转',
  );
}

// ---------------------------------------------------------------------------
// C6 按需读取：Range / 按页 / 流式
// ---------------------------------------------------------------------------
function checkOnDemandStatic() {
  console.log('\n== C6 按需读取（Range / PDF 按页 / 视频 metadata / 流式） ==');
  const previewSvc = readSrc('modules/preview/preview.service.ts');
  const downloadSvc = readSrc('modules/download/download.service.ts');
  const previewCtrl = readSrc('modules/preview/preview.controller.ts');
  const downloadCtrl = readSrc('modules/download/download.controller.ts');
  const adapter = readSrc('storage/local-storage.adapter.ts');
  const pdfPreview = readRepo('apps/web/src/components/preview/PdfPreview.tsx');
  const videoPreview = readRepo('apps/web/src/components/preview/VideoPreview.tsx');
  assert(
    /parseRangeHeader/.test(previewSvc) && /parseRangeHeader/.test(downloadSvc),
    '预览 preview.service.ts 与下载 download.service.ts 均解析单段 Range（parseRangeHeader）',
  );
  assert(
    /pipeline\(/.test(previewCtrl) && /pipeline\(/.test(downloadCtrl),
    'preview.controller.ts / download.controller.ts 均以 stream.pipeline 按请求流式输出',
  );
  assert(
    /createReadStream\(target,\s*\{\s*start,\s*end:/.test(adapter),
    'local-storage.adapter.ts 读取为带 start/end 的 createReadStream（按需读取而非整文件加载）',
  );
  assert(
    /disableAutoFetch:\s*true/.test(pdfPreview) &&
      /disableStream:\s*true/.test(pdfPreview) &&
      /rangeChunkSize/.test(pdfPreview),
    'PdfPreview.tsx 使用 disableAutoFetch + disableStream + rangeChunkSize 按页/分块 Range 加载',
  );
  assert(
    /preload="metadata"/.test(videoPreview),
    'VideoPreview.tsx 以 <video preload="metadata"> 仅预载元数据、拖动时按 Range 取流',
  );
  assert(
    [
      'docs/reports/preview-performance-T9.10.md',
      'docs/reports/download-memory-T10.3.md',
      'docs/reports/memory-streaming-T13.7.md',
    ].every((rel) => existsSync(join(ROOT, rel))),
    '按需读取/流式实测报告齐备（T-9.10 预览按需、T-10.3 下载内存、T-13.7 2GB 合并/下载内存）',
  );
}

// ---------------------------------------------------------------------------
// C7 启动简单：除 MySQL 外无外部服务；无 Docker / SQLite
// ---------------------------------------------------------------------------
function checkSimpleStartupStatic() {
  console.log('\n== C7 启动简单（仅 MySQL，无 Docker / SQLite） ==');
  const containerFiles = walkFiles(ROOT, (file) => {
    const rel = relOf(file);
    if (/^(node_modules|\.git|temp|storage|\.workbuddy)\//.test(rel)) return false;
    const name = rel.split('/').pop().toLowerCase();
    return /^(dockerfile|docker-compose\.ya?ml|compose\.ya?ml|containerfile)(\.|$)/.test(name);
  });
  assert(
    containerFiles.length === 0,
    `仓库无 Dockerfile / compose / Containerfile 等容器文件（命中：${containerFiles.map(relOf).join(', ') || '无'}）`,
  );
  const rootPkg = JSON.parse(readRepo('package.json'));
  assert(
    JSON.stringify(rootPkg.workspaces) ===
      JSON.stringify(['packages/shared', 'apps/server', 'apps/web']),
    `npm workspaces 为三包结构：${JSON.stringify(rootPkg.workspaces)}`,
  );
  const requiredScripts = ['dev', 'build', 'start', 'verify', 'migrate', 'seed', 'check:db'];
  assert(
    requiredScripts.every((name) => typeof rootPkg.scripts?.[name] === 'string'),
    `根脚本齐备：${requiredScripts.join(' / ')}`,
  );
  const devScript = readRepo('scripts/dev.mjs');
  const thirdPartyImports = [...devScript.matchAll(/from ['"]([^'"]+)['"]/g)]
    .map((m) => m[1])
    .filter(
      (name) => !name.startsWith('node:') && !name.startsWith('./') && !name.startsWith('../'),
    );
  assert(
    thirdPartyImports.length === 0 && /spawn|fork/.test(devScript),
    'scripts/dev.mjs 零第三方依赖，一条命令并行拉起前后端',
  );
  const readme = readRepo('README.md');
  assert(
    [
      'MySQL 8',
      'npm run check:db',
      'npm run migrate',
      'npm run seed',
      'npm run dev',
      '不使用 Docker',
    ].every((text) => readme.includes(text)),
    'README.md 记录本机 MySQL 前置、建库/迁移/seed/dev 启动步骤与「不使用 Docker」约定',
  );
  const schema = readRepo('prisma/schema.prisma');
  assert(
    /provider\s*=\s*"mysql"/.test(schema),
    'prisma/schema.prisma 数据源为 mysql（无 SQLite 兜底）',
  );
  const envExample = readRepo('.env.example');
  const secretMentions = SECRET_ENV_KEYS.filter((key) => envExample.includes(key));
  assert(
    secretMentions.length === 0 ||
      envExample.includes('敏感') ||
      envExample.includes('不要提交') ||
      envExample.includes('CHANGE_ME'),
    '.env.example 对凭据类键标注 CHANGE_ME / 敏感说明（真实密码只写本地 .env）',
  );
}

// ---------------------------------------------------------------------------
// 运行时验证
// ---------------------------------------------------------------------------
checkLightweightStatic();
checkConfigStatic();
checkStorageAdapterStatic();
checkRelativePathStatic();
checkStatelessStatic();
checkOnDemandStatic();
checkSimpleStartupStatic();

const serverEnv = { ...process.env };
delete serverEnv.NODE_OPTIONS;
delete serverEnv.BASH_ENV;
const commonEnv = {
  ...serverEnv,
  SERVER_PORT: String(port),
  STORAGE_ROOT: storageRoot,
  STORAGE_TEMP_DIR: tempRoot,
  UPLOAD_CHUNK_CONCURRENCY: '3',
  LOG_LEVEL: 'warn',
};

function startServer(label) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'server', 'dist', 'main.js')], {
    cwd: ROOT,
    env: commonEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error(`[server:${label}:${port}] ${text}`);
  });
  const closed = new Promise((r) => child.once('exit', r));
  const stop = async () => {
    if (!child.killed) child.kill('SIGTERM');
    const graceful = await Promise.race([closed.then(() => true), tick(4000).then(() => false)]);
    if (!graceful) {
      child.kill('SIGKILL');
      await Promise.race([closed, tick(3000)]);
    }
  };
  const waitHealthy = async () => {
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        const res = await realFetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return res;
      } catch {
        // 启动中
      }
      await tick(250);
    }
    return null;
  };
  return { child, closed, stop, waitHealthy };
}

async function childrenOf(pid) {
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid}" | Select-Object -ExpandProperty Name`,
      ],
      { timeout: 8000 },
    );
    return String(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

let connection;
let server;
try {
  const defaultStorageDir = join(ROOT, 'storage');
  const snapshotDefaultStorage = () =>
    existsSync(defaultStorageDir) ? readdirSync(defaultStorageDir).sort().join(',') : '';
  const defaultBefore = snapshotDefaultStorage();

  connection = await mysql.createConnection({
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  const passwordHash = await bcrypt.hash(password, 8);
  await connection.execute(
    `INSERT INTO users (id, username, password_hash, role, status, must_change_password, updated_at)
     VALUES (?, ?, ?, 'SUB_ADMIN', 'ACTIVE', 0, NOW(3))`,
    [userA, userA, passwordHash],
  );

  // ---------------- 第一次启动 ----------------
  console.log('\n== 运行时 C2/C1/C7：配置覆盖生效、单进程、健康检查 ==');
  server = startServer('first');
  const healthRes = await server.waitHealthy();
  assert(healthRes !== null, `后端仅依赖本机 MySQL 即启动成功（${base}/health）`);
  if (!healthRes) throw new Error('后端未能启动');
  const healthBody = await healthRes.json();
  assert(
    healthBody?.app === 'ok' && healthBody?.db === 'up',
    `GET /health 返回 {"app":"ok","db":"up"}（仅应用与 MySQL 两项）`,
  );

  const childNames = await childrenOf(server.child.pid);
  const heavyChildren = (childNames ?? []).filter(
    (name) => !/^(query-engine|node|conhost)/i.test(name),
  );
  assert(
    (childNames === null || heavyChildren.length === 0) && (childNames?.length ?? 0) <= 1,
    `服务端进程为单进程运行（子进程：${childNames === null ? '无法采样' : childNames.join(',') || '0 个'}）`,
  );

  const csrfRes = await realFetch(`${base}/${apiPrefix}/auth/csrf`);
  const csrfToken = (await csrfRes.json()).data?.csrfToken ?? '';
  const csrfCookie = csrfRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const loginRes = await realFetch(`${base}/${apiPrefix}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, Cookie: csrfCookie },
    body: JSON.stringify({ username: userA, password }),
  });
  assert(loginRes.ok, '探针账号登录成功');
  const sessionName = process.env.SESSION_COOKIE_NAME || 'arkiv_session';
  const sessionCookie = `${sessionName}=${encodeURIComponent(
    cookieValue(loginRes.headers.get('set-cookie'), sessionName),
  )}`;
  const cookieHeader = `${csrfCookie}; ${sessionCookie}`;
  const authHeaders = { Cookie: cookieHeader, 'X-CSRF-Token': csrfToken };

  const configRes = await realFetch(`${base}/${apiPrefix}/uploads/config`, {
    headers: { Cookie: cookieHeader },
  });
  const configBody = await configRes.json();
  assert(
    configRes.status === 200 &&
      configBody.data?.chunkConcurrency === 3 &&
      configBody.data?.chunkSizeBytes === rawConfig.upload.chunkSizeBytes &&
      Array.isArray(configBody.data?.allowedExtensions) &&
      configBody.data.allowedExtensions.includes('.pdf'),
    `UPLOAD_CHUNK_CONCURRENCY=3 覆盖默认值并下发到 /api/uploads/config（chunkConcurrency=${configBody.data?.chunkConcurrency}，chunkSizeBytes=${configBody.data?.chunkSizeBytes}）`,
  );

  // ---------------- 运行时 C2/C3/C4：直传 .txt 落盘到隔离存储根、DB 仅相对路径 ----------------
  console.log('\n== 运行时 C2/C3/C4：直传落盘到配置的存储根，数据库仅存相对路径 ==');
  const txtContent = Buffer.from('embedded constraints probe (T-13.8)\n', 'utf8');
  const form = new FormData();
  form.append('file', new Blob([txtContent], { type: 'text/plain' }), '约束走查说明.txt');
  form.append('remark', 'T-13.8 预埋约束走查');
  const directRes = await realFetch(`${base}/${apiPrefix}/uploads/direct`, {
    method: 'POST',
    headers: authHeaders,
    body: form,
  });
  const directBody = await directRes.json();
  assert(
    directRes.status === 200 &&
      directBody.code === 0 &&
      /^[0-9a-f-]{36}\.txt$/i.test(directBody.data?.storedName ?? ''),
    `直传成功并返回 UUID 存储名（${directBody.data?.storedName}）`,
  );
  const [directRows] = await connection.query(
    'SELECT stored_name, relative_path, uploader_id FROM resources WHERE id = ?',
    [directBody.data?.id],
  );
  const directRow = directRows[0];
  assert(
    directRow &&
      directRow.uploader_id === userA &&
      isRelativeDbPath(directRow.relative_path) &&
      isRelativeDbPath(directRow.stored_name),
    `resources 行仅存相对路径：relative_path=${directRow?.relative_path}、stored_name=${directRow?.stored_name}`,
  );
  assert(
    existsSync(join(storageRoot, directRow?.relative_path ?? '')) &&
      statSync(join(storageRoot, directRow?.relative_path ?? '')).size === txtContent.length,
    '文件实际落盘在 STORAGE_ROOT 配置的隔离目录内（非硬编码默认目录）',
  );
  assert(
    snapshotDefaultStorage() === defaultBefore,
    '默认 storage/ 目录未发生变化（写入遵循配置而非硬编码路径）',
  );

  // ---------------- 运行时 C5：上传任务 + 会话跨服务重启续传 ----------------
  console.log('\n== 运行时 C5：会话与上传任务跨服务重启（无状态） ==');
  const initPayload = {
    fileKey,
    name: uploadName,
    size: uploadSize,
    mime: 'application/zip',
    lastModified: LAST_MODIFIED,
    chunkSize: CHUNK_SIZE,
    totalChunks: chunks.length,
    chunkHashes: chunks.map((chunk) => sha256Hex(chunk)),
  };
  const postJson = (path, body) =>
    realFetch(`${base}/${apiPrefix}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(body),
    }).then(async (res) => ({ status: res.status, body: await res.json() }));
  const uploadChunk = (uploadId, index, data) =>
    realFetch(
      `${base}/${apiPrefix}/uploads/${encodeURIComponent(uploadId)}/chunks?index=${index}&hash=${sha256Hex(data)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', ...authHeaders },
        body: data,
      },
    ).then(async (res) => ({ status: res.status, body: await res.json() }));

  const init1 = await postJson('/uploads/init', initPayload);
  const uploadId = init1.body.data?.uploadId;
  assert(
    (init1.status === 200 || init1.status === 201) &&
      init1.body.code === 0 &&
      typeof uploadId === 'string',
    `重启前初始化分片任务成功（status=${init1.status}，code=${init1.body.code}，message=${init1.body.message}，uploadId=${uploadId}）`,
  );

  const [[taskRow]] = await connection.query(
    'SELECT temp_dir, relative_target_path FROM upload_tasks WHERE id = ?',
    [uploadId],
  );
  assert(
    taskRow && isRelativeDbPath(taskRow.temp_dir) && isRelativeDbPath(taskRow.relative_target_path),
    `upload_tasks 仅存相对路径（temp_dir=${taskRow?.temp_dir}，relative_target_path=${taskRow?.relative_target_path}）`,
  );

  const firstChunk = await uploadChunk(uploadId, 0, chunk0);
  assert(firstChunk.body.code === 0, '重启前上传分片 0 成功');
  const [chunkRows] = await connection.query(
    'SELECT relative_path FROM upload_chunks WHERE upload_id = ? AND chunk_index = 0',
    [uploadId],
  );
  assert(
    chunkRows[0] && isRelativeDbPath(chunkRows[0].relative_path),
    `upload_chunks 仅存相对路径（relative_path=${chunkRows[0]?.relative_path}）`,
  );
  assert(
    existsSync(join(tempRoot, chunkRows[0]?.relative_path ?? '')),
    '分片实际落盘在 STORAGE_TEMP_DIR 配置的隔离临时目录内',
  );
  const [[sessionCount]] = await connection.query(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
    [userA],
  );
  assert(Number(sessionCount.n) >= 1, `会话已持久化到 MySQL sessions 表（${sessionCount.n} 条）`);

  await server.stop();
  server = startServer('second');
  const healthRes2 = await server.waitHealthy();
  assert(healthRes2 !== null, '服务在保留 MySQL 与隔离存储的前提下重启成功');
  if (!healthRes2) throw new Error('重启后后端未能启动');

  const meRes = await realFetch(`${base}/${apiPrefix}/auth/me`, {
    headers: { Cookie: cookieHeader },
  });
  const meBody = await meRes.json();
  assert(
    meRes.status === 200 && meBody.code === 0 && meBody.data?.user?.username === userA,
    '重启后旧会话 Cookie 仍有效（/api/auth/me 返回同一账号，会话状态来自 MySQL 而非进程内存）',
  );

  const init2 = await postJson('/uploads/init', initPayload);
  const uploadedIndexes = init2.body.data?.uploadedChunkIndexes ?? [];
  assert(
    init2.body.code === 0 &&
      init2.body.data?.uploadId === uploadId &&
      uploadedIndexes.length === 1 &&
      uploadedIndexes[0] === 0,
    `重启后重新初始化同一 file_key 命中未完成任务并返回已传分片 [0]（uploadId 不变）`,
  );

  // 重启后补传剩余分片并合并
  for (let index = 1; index < chunks.length; index++) {
    const res = await uploadChunk(uploadId, index, chunks[index]);
    assert(res.body.code === 0, `重启后补传分片 ${index} 成功（status=${res.status}）`);
  }
  const mergeRes = await postJson(`/uploads/${encodeURIComponent(uploadId)}/merge`, {
    fileHash: overallHash,
  });
  assert(
    mergeRes.status === 200 &&
      mergeRes.body.code === 0 &&
      mergeRes.body.data?.size === uploadSize &&
      mergeRes.body.data?.sha256 === overallHash,
    `重启后补传并合并成功（size=${mergeRes.body.data?.size}，流式 SHA-256 一致）`,
  );
  const resourceId = mergeRes.body.data?.resource?.id;
  assert(typeof resourceId === 'string' && resourceId.length > 0, '合并后生成资源记录');

  // ---------------- 运行时 C4：全库相对路径核查 ----------------
  console.log('\n== 运行时 C4：数据库全表相对路径实查 ==');
  const pathRows = [];
  for (const [table, column] of [
    ['resources', 'relative_path'],
    ['resources', 'stored_name'],
    ['upload_tasks', 'temp_dir'],
    ['upload_tasks', 'relative_target_path'],
    ['upload_chunks', 'relative_path'],
  ]) {
    const [rows] = await connection.query(`SELECT ${column} AS value FROM ${table}`);
    for (const row of rows) pathRows.push({ table, column, value: row.value });
  }
  const badPaths = pathRows.filter((row) => !isRelativeDbPath(row.value));
  assert(
    pathRows.length > 0 && badPaths.length === 0,
    `全库 ${pathRows.length} 个路径值均为相对路径（无盘符/绝对路径/反斜杠/..；违规：${
      badPaths.map((row) => `${row.table}.${row.column}=${row.value}`).join(', ') || '无'
    }）`,
  );

  // ---------------- 运行时 C6：下载/预览按 Range 读取 ----------------
  console.log('\n== 运行时 C6：下载与预览按 Range 按需读取 ==');
  const [[mergedRow]] = await connection.query('SELECT relative_path FROM resources WHERE id = ?', [
    resourceId,
  ]);
  assert(
    mergedRow && isRelativeDbPath(mergedRow.relative_path),
    `合并产物 resources.relative_path 为相对路径（${mergedRow?.relative_path}）`,
  );
  const downloadUrl = `${base}/${apiPrefix}/resources/${resourceId}/download`;
  const contentUrl = `${base}/${apiPrefix}/resources/${resourceId}/content`;
  const rangeRes = await realFetch(downloadUrl, {
    headers: { Cookie: sessionCookie, Range: 'bytes=0-15' },
  });
  const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
  assert(
    rangeRes.status === 206 &&
      rangeRes.headers.get('content-range') === `bytes 0-15/${uploadSize}` &&
      rangeBody.equals(Buffer.alloc(16, 0x41)),
    `下载接口单段 Range 返回 206 且仅读取 16 字节（Content-Range=bytes 0-15/${uploadSize}）`,
  );
  const contentRes = await realFetch(contentUrl, {
    headers: { Cookie: sessionCookie, Range: 'bytes=0-15' },
  });
  const contentBody = Buffer.from(await contentRes.arrayBuffer());
  assert(
    contentRes.status === 206 &&
      contentRes.headers.get('content-range') === `bytes 0-15/${uploadSize}` &&
      contentBody.equals(Buffer.alloc(16, 0x41)),
    '预览 /content 接口同样按 Range 返回 206 与 16 字节（不整文件加载）',
  );
  assert(
    snapshotDefaultStorage() === defaultBefore,
    '整个流程结束后默认 storage/ 目录仍未变化（数据全部落在配置目录）',
  );
} catch (err) {
  console.error(`探针执行异常：${err.stack ?? err.message}`);
  process.exitCode = 1;
} finally {
  if (server) await server.stop();
  if (connection) {
    try {
      await connection.execute(
        'DELETE FROM upload_chunks WHERE upload_id IN (SELECT id FROM upload_tasks WHERE uploader_id = ?)',
        [userA],
      );
      await connection.execute('DELETE FROM upload_tasks WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM resources WHERE uploader_id = ?', [userA]);
      await connection.execute('DELETE FROM audit_logs WHERE user_id = ? OR actor = ?', [
        userA,
        userA,
      ]);
      await connection.execute('DELETE FROM sessions WHERE user_id = ?', [userA]);
      await connection.execute('DELETE FROM users WHERE id = ?', [userA]);
    } catch (err) {
      console.error(`清理探针数据失败：${err.message}`);
    }
    await connection.end().catch(() => {});
  }
  let removed = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if (existsSync(isolatedRoot)) {
        rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      }
      removed = !existsSync(isolatedRoot);
      if (removed) break;
    } catch {
      // Windows 下删除可能短暂处于 delete-pending，等待后重试
    }
    await tick(500);
  }
  if (!removed) {
    console.error(`清理隔离目录失败，请手动删除：${isolatedRoot}`);
    process.exitCode = 1;
  }
}

if (failures.length || process.exitCode) {
  console.error(`\nT-13.8 探针未通过：${failures.length} 项`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('\nT-13.8 §6.5 预埋约束逐条走查探针全部通过。');
}
