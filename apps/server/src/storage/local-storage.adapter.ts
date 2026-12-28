import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { AppError } from '../common/errors/app-error';
import { resolveSafePath } from './safe-path';
import type {
  StorageAdapter,
  StorageReadOptions,
  StorageStat,
  StorageWriteOptions,
} from './storage.interface';

/** 本地磁盘存储适配器（T-2.8 / §6.5）：业务模块只传相对路径，所有 IO 收敛在此层 */
export class LocalStorageAdapter implements StorageAdapter {
  readonly kind = 'local';
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async ensureDir(relativeDir: string): Promise<void> {
    const target = resolveSafePath(this.root, relativeDir);
    await mkdir(target, { recursive: true });
  }

  async writeStream(
    relativePath: string,
    options: StorageWriteOptions = {},
  ): Promise<Writable> {
    const target = resolveSafePath(this.root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    return createWriteStream(target, { flags: options.flags ?? 'wx' });
  }

  async readStream(relativePath: string, options: StorageReadOptions = {}): Promise<Readable> {
    const target = resolveSafePath(this.root, relativePath);
    const info = await stat(target);
    if (!info.isFile()) throw AppError.notFound('文件不存在');

    const start = options.start ?? 0;
    const end = options.end ?? info.size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      throw AppError.badRequest('读取字节范围不合法');
    }
    if (start >= info.size) throw AppError.badRequest('读取范围超出文件大小');
    return createReadStream(target, { start, end: Math.min(end, info.size - 1) });
  }

  async stat(relativePath: string): Promise<StorageStat> {
    const target = resolveSafePath(this.root, relativePath);
    try {
      const info = await stat(target);
      return { size: info.size, mtimeMs: info.mtimeMs, isFile: info.isFile() };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw AppError.notFound('文件不存在');
      }
      throw err;
    }
  }

  async exists(relativePath: string): Promise<boolean> {
    const target = resolveSafePath(this.root, relativePath);
    try {
      await stat(target);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  async delete(relativePath: string): Promise<void> {
    const target = resolveSafePath(this.root, relativePath);
    try {
      await unlink(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async removeDir(relativeDir: string): Promise<void> {
    const target = resolveSafePath(this.root, relativeDir);
    await rm(target, { recursive: true, force: true });
  }

  async listDirectories(relativeDir: string): Promise<string[]> {
    const target =
      relativeDir === '' ? resolve(this.root) : resolveSafePath(this.root, relativeDir);
    try {
      const entries = await readdir(target, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  async listFiles(relativeDir: string): Promise<string[]> {
    const target =
      relativeDir === '' ? resolve(this.root) : resolveSafePath(this.root, relativeDir);
    try {
      const entries = await readdir(target, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  async rename(relativeFrom: string, relativeTo: string): Promise<void> {
    const from = resolveSafePath(this.root, relativeFrom);
    const to = resolveSafePath(this.root, relativeTo);
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
  }

  async freeSpace(): Promise<number> {
    // 首次启动时存储根/临时目录可能尚未创建，先建目录再查询所在文件系统可用空间
    await mkdir(this.root, { recursive: true });
    const info = await statfs(this.root);
    return info.bavail * info.bsize;
  }
}
