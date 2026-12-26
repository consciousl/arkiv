#!/usr/bin/env node
/**
 * 分层调用方向静态检查（T-0.1 / §6.4 / AGENTS.md §1.1）
 *
 * 约定：路由/控制器 -> 服务 -> 数据访问层(database) / 存储适配层(storage)
 *  - modules/ 内业务模块不得直接使用 fs、不得直接写 SQL
 *  - database/、storage/、common/、config/ 不得反向依赖 modules/
 *  - config/ 是最底层，不得依赖 database/、storage/、modules/
 *
 * 用法：node scripts/check-layering.mjs
 * 违规时退出码 1，供本地校验与 CI/脚本接入。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RULES = [
  {
    dir: 'apps/server/src/modules',
    forbiddenImports: [/['"](?:node:)?fs(?:\/promises)?['"]/, /['"]node:child_process['"]/],
    forbiddenPatterns: [
      {
        re: /\$queryRaw|\$executeRaw|\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i,
        why: '业务模块不得直接写 SQL，请走 database/',
      },
      {
        re: /\bnew\s+PrismaClient\b/,
        why: '业务模块不得自行创建数据库客户端，请注入 database/ 的 DatabaseService',
      },
      {
        re: /\b(?:createReadStream|createWriteStream|readFileSync|writeFileSync|unlinkSync|rmSync|mkdirSync)\b/,
        why: '业务模块不得直接操作文件系统，请走 storage/',
      },
    ],
  },
  {
    dir: 'apps/server/src/database',
    forbiddenImports: [/\/modules\//, /['"]\.\.\/\.\.\/modules/],
    forbiddenPatterns: [],
  },
  {
    dir: 'apps/server/src/storage',
    forbiddenImports: [/\/modules\//, /['"]\.\.\/\.\.\/modules/],
    forbiddenPatterns: [],
  },
  {
    dir: 'apps/server/src/common',
    forbiddenImports: [/\/modules\//, /['"]\.\.\/modules/],
    forbiddenPatterns: [],
  },
  {
    dir: 'apps/server/src/config',
    forbiddenImports: [/\/modules\//, /\/storage\//, /\/database\//, /apps\/web/],
    forbiddenPatterns: [],
  },
];

function walk(dir) {
  let out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out = out.concat(walk(full));
    else if (name.endsWith('.ts') || name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const violations = [];
for (const rule of RULES) {
  const base = join(ROOT, ...rule.dir.split('/'));
  for (const file of walk(base)) {
    const text = readFileSync(file, 'utf8');
    const importRe = /(?:import\s[^;]*?from\s*|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
    const lines = text.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
      for (const re of rule.forbiddenImports) {
        importRe.lastIndex = 0;
        let m;
        while ((m = importRe.exec(line)) !== null) {
          if (re.test(m[1]) || re.test(line)) {
            violations.push(
              `${relative(ROOT, file)}:${i + 1} 禁止的依赖 ${m[1]}（${rule.dir} 分层约束）`,
            );
            break;
          }
        }
      }
      for (const { re, why } of rule.forbiddenPatterns) {
        if (re.test(line)) violations.push(`${relative(ROOT, file)}:${i + 1} ${why}`);
      }
    }
  }
}

if (violations.length) {
  console.error(`分层检查未通过，共 ${violations.length} 处违规：`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`分层检查通过：已校验 ${RULES.length} 个层级目录，调用方向无反向依赖。`);
