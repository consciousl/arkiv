#!/usr/bin/env node
/**
 * 一条命令并行启动前后端（根 `npm run dev`）。
 * 零第三方依赖，跨平台；收到 SIGINT/SIGTERM 或任一子进程退出时收拢其余子进程。
 */
import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const targets = [
  { label: 'server', args: ['run', 'dev', '-w', '@arkiv/server'] },
  { label: 'web', args: ['run', 'dev', '-w', '@arkiv/web'] },
];

const children = targets.map(({ label, args }) => {
  const child = spawn(npm, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  child.on('error', (err) => console.error(`[dev:${label}] 启动失败:`, err.message));
  return child;
});

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode === null && !child.killed) child.kill();
  }
  process.exitCode = code ?? 0;
}

for (const child of children) {
  child.on('exit', (code, signal) => {
    if (!stopping) stop(signal ? 1 : (code ?? 0));
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => stop(sig === 'SIGINT' ? 130 : 143));
}
