#!/usr/bin/env node
/**
 * 忽略规则与敏感信息规范检查（T-0.8 / §6.2 / FR-41）
 *
 * 1. 用 `git check-ignore` 验证 .env、日志、存储根目录、分片临时目录、上传残片均被忽略，
 *    且 apps/server/src/storage 等源码目录不被误伤；
 * 2. 检查 git 索引中不存在 .env 或运行时产物；
 * 3. 检查 .env.example 仅含占位值；
 * 4. 静态扫描后端源码，禁止挂载静态资源中间件托管存储目录（FR-41）。
 *
 * 用法：node scripts/check-sensitive.mjs（违规退出码 1）
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const violations = [];

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function isIgnored(path) {
  try {
    git(['check-ignore', '-q', path]);
    return true;
  } catch {
    return false;
  }
}

// 1. 忽略规则正反例
const MUST_IGNORE = [
  '.env',
  '.env.local',
  'storage/sample.pdf',
  'temp/upload-1/0.part',
  'app.log',
  'logs/app.log',
  'upload.part',
  'upload.chunk',
];
const MUST_NOT_IGNORE = [
  '.env.example',
  '.gitignore',
  'apps/server/src/storage/storage.adapter.ts',
  'apps/server/src/main.ts',
  'packages/shared/src/index.ts',
];

for (const path of MUST_IGNORE) {
  if (!isIgnored(path)) violations.push(`应被 .gitignore 忽略但未被忽略：${path}`);
}
for (const path of MUST_NOT_IGNORE) {
  if (isIgnored(path)) violations.push(`不应被 .gitignore 忽略却被误伤：${path}`);
}

// 2. 索引中不得有敏感文件与运行时产物
const tracked = git(['ls-files']).split(/\r?\n/).filter(Boolean);
for (const file of tracked) {
  if (/^\.env(?:\..+)?$/.test(file) && file !== '.env.example') {
    violations.push(`git 索引包含敏感文件：${file}`);
  }
  if (/^(?:storage|temp|logs)\//.test(file)) {
    violations.push(`git 索引包含运行时产物：${file}`);
  }
}

// 3. .env.example 只保留占位值
const envExample = readFileSync(join(ROOT, '.env.example'), 'utf8');
const passwordLine = envExample.split(/\r?\n/).find((line) => /^DB_PASSWORD\s*=/.test(line));
if (!passwordLine || !/^DB_PASSWORD\s*=\s*CHANGE_ME\s*$/.test(passwordLine)) {
  violations.push('.env.example 的 DB_PASSWORD 必须为 CHANGE_ME 占位值');
}

// 4. 后端源码禁止静态托管存储目录（FR-41）
const STATIC_SERVING =
  /\buseStaticAssets\b|\bexpress\.static\b|\bserveStatic\b|\bserve-static\b|\bsendFile\b/;
function walk(dir) {
  let out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out = out.concat(walk(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}
for (const file of walk(join(ROOT, 'apps', 'server', 'src'))) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
    if (STATIC_SERVING.test(line)) {
      violations.push(
        `${relative(ROOT, file)}:${i + 1} 禁止通过静态资源中间件托管存储目录（FR-41）`,
      );
    }
  }
}

if (violations.length) {
  console.error(`敏感信息规范检查未通过，共 ${violations.length} 处：`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(
  `敏感信息规范检查通过：${MUST_IGNORE.length} 条忽略规则、${MUST_NOT_IGNORE.length} 条源码保护、索引与静态托管扫描均无违规。`,
);
