import type { Readable, Writable } from 'node:stream';

/** 存储适配层接口（T-2.8 / §6.4 / §6.5 存储可替换） */
export interface StorageStat {
  size: number;
  mtimeMs: number;
  isFile: boolean;
}

export interface StorageWriteOptions {
  /** 默认 'wx'（不覆盖已有对象），重试或覆盖场景显式传 'w' */
  flags?: 'wx' | 'w';
}

export interface StorageReadOptions {
  /** 闭区间字节范围，用于 HTTP Range / 按需读取 */
  start?: number;
  end?: number;
}

/**
 * 所有路径参数均为相对路径；实现负责防穿越、绝对路径拒绝与根目录绑定。
 * 将来换对象存储只需替换本接口的适配器，业务模块零改动。
 */
export interface StorageAdapter {
  readonly kind: string;
  ensureDir(relativeDir: string): Promise<void>;
  writeStream(relativePath: string, options?: StorageWriteOptions): Promise<Writable>;
  readStream(relativePath: string, options?: StorageReadOptions): Promise<Readable>;
  stat(relativePath: string): Promise<StorageStat>;
  exists(relativePath: string): Promise<boolean>;
  delete(relativePath: string): Promise<void>;
  /** 删除相对目录及其内容（清理上传任务临时目录，T-5.2 / T-5.9 / T-7.7）；不存在视为成功 */
  removeDir(relativeDir: string): Promise<void>;
  /** 列出相对目录下的子目录名（传空串表示存储根；用于重启/定时回收孤儿临时目录，T-7.7） */
  listDirectories(relativeDir: string): Promise<string[]>;
  /** 列出相对目录下的直接文件名（传空串表示存储根；用于启动巡检回收孤儿最终文件，T-11.2） */
  listFiles(relativeDir: string): Promise<string[]>;
  /** 同一存储根内原子重命名（直传校验通过后 .part → 最终 UUID 名，T-4.3） */
  rename(relativeFrom: string, relativeTo: string): Promise<void>;
  /** 存储根目录所在文件系统的可用空间（字节） */
  freeSpace(): Promise<number>;
}

export const STORAGE_ADAPTER = Symbol('STORAGE_ADAPTER');
export const TEMP_STORAGE_ADAPTER = Symbol('TEMP_STORAGE_ADAPTER');
