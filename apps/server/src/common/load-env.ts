import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from 'dotenv';

/**
 * 从当前工作目录向上查找仓库根 .env（T-0.6 临时入口）。
 * T-1.1 配置中心落地后，配置读取统一走 config/ 层，本函数会被替换。
 */
export function loadRootEnv(): void {
  let dir = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) {
      config({ path: candidate });
      return;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}
