import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, getTestDbConfig } from './config';

export interface StartTestServerOptions {
  /** 覆盖默认测试环境变量（传 undefined 表示删除该键） */
  env?: Record<string, string | undefined>;
  /**
   * 复用既有隔离目录（用于重启场景，例如合并中断恢复测试）。
   * 传入时应先以 `stop({ keepRoot: true })` 停掉旧进程；最终由新实例的 `stop()` 清理。
   */
  runRoot?: string;
}

export interface StopTestServerOptions {
  /** 仅停止进程，保留隔离存储/临时目录，供下一次 `startTestServer({ runRoot })` 复用 */
  keepRoot?: boolean;
}

export interface TestServer {
  baseUrl: string;
  port: number;
  apiPrefix: string;
  /** 本次测试专属的隔离存储根与分片临时目录（位于操作系统临时目录，不污染仓库） */
  storageRoot: string;
  tempRoot: string;
  runRoot: string;
  /** 停止测试后端进程并（默认）清理隔离目录；`keepRoot: true` 时保留目录供重启复用 */
  stop(options?: StopTestServerOptions): Promise<void>;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const graceful = await Promise.race([closed.then(() => true), delay(4000).then(() => false)]);
  if (!graceful) {
    child.kill('SIGKILL');
    await Promise.race([closed, delay(3000)]);
  }
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      if (!existsSync(dir)) return;
    } catch {
      // Windows 下可能短暂处于 delete-pending，稍后重试
    }
    await delay(100);
  }
}

/**
 * 启动一个真实后端进程用于接口级集成测试：
 * - 使用独立端口与隔离 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`（操作系统临时目录）
 * - 连接本地 MySQL；给出较高的限流阈值避免测试误触，可通过 options.env 覆盖
 * - 子进程移除 WorkBuddy 沙箱的 NODE_OPTIONS/BASH_ENV，确保服务端清理临时目录按生产路径直接删除
 * - 需先构建后端（apps/server/test 的 test 脚本会自动 `npm run build`）
 */
export async function startTestServer(options: StartTestServerOptions = {}): Promise<TestServer> {
  const entry = join(ROOT, 'apps', 'server', 'dist', 'main.js');
  if (!existsSync(entry)) {
    throw new Error(
      '未找到后端构建产物 apps/server/dist/main.js，请先执行 npm run build -w @arkiv/server',
    );
  }

  const runRoot = options.runRoot ?? mkdtempSync(join(tmpdir(), 'arkiv-test-'));
  const storageRoot = join(runRoot, 'storage');
  const tempRoot = join(runRoot, 'temp');
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });

  const port = await getFreePort();
  const db = getTestDbConfig();
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.NODE_OPTIONS;
  delete baseEnv.BASH_ENV;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    SERVER_PORT: String(port),
    STORAGE_ROOT: storageRoot,
    STORAGE_TEMP_DIR: tempRoot,
    DB_HOST: db.host,
    DB_PORT: String(db.port),
    DB_NAME: db.database,
    DB_USER: db.user,
    DB_PASSWORD: db.password,
    LOG_LEVEL: 'silent',
    RATE_LIMIT_LOGIN_MAX: '1000',
    RATE_LIMIT_UPLOAD_MAX: '1000',
    RATE_LIMIT_CHUNK_MAX: '1000',
  };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const apiPrefix = env.API_PREFIX || 'api';

  const child = spawn(process.execPath, [entry], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (exited) break;
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      // 启动中，短暂等待后重试
    }
    await delay(150);
  }
  if (!healthy) {
    await stopChild(child);
    await removeDirWithRetry(runRoot);
    throw new Error(
      `测试后端启动失败（端口 ${port}）：${stderrTail.trim() || '健康检查超时，请确认本机 MySQL 已启动且 .env 配置正确'}`,
    );
  }

  return {
    baseUrl,
    port,
    apiPrefix,
    storageRoot,
    tempRoot,
    runRoot,
    stop: async (stopOptions: StopTestServerOptions = {}) => {
      await stopChild(child);
      if (!stopOptions.keepRoot) await removeDirWithRetry(runRoot);
    },
  };
}
