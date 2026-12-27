import { AppError } from './app-error';

/**
 * 磁盘空间不足错误识别（T-7.9 / §5.3 第 10 行）：
 * 写入中途配额耗尽（EDQUOT）或分区写满（ENOSPC）时可能绕过前置可用空间预检，
 * 统一转为带明确中文提示的 INSUFFICIENT_DISK_SPACE，避免暴露底层系统错误。
 */
export function isDiskFullError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

export function mapDiskFullError(err: unknown, message: string): AppError | null {
  return isDiskFullError(err) ? AppError.insufficientDiskSpace(message) : null;
}
