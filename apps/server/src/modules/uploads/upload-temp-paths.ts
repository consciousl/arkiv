import type { Readable, Writable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error';
import { FileSafetyService } from '../../common/security/file-safety';
import {
  STORAGE_ADAPTER,
  TEMP_STORAGE_ADAPTER,
  type StorageAdapter,
  type StorageReadOptions,
  type StorageStat,
} from '../../storage/storage.interface';
import { buildChunkRelativePath, buildTaskTempDir } from './upload-task-state';

/** 客户端不允许指定的路径类字段（§5.4：目录与文件名全部由服务端生成） */
const CLIENT_PATH_FIELDS = new Set([
  'tempDir',
  'temp_dir',
  'relativePath',
  'relative_path',
  'relativeTargetPath',
  'relative_target_path',
  'chunkPath',
  'chunk_path',
  'filePath',
  'file_path',
  'path',
  'storedName',
  'stored_name',
  'directory',
  'dir',
]);

/**
 * 上传临时目录与分片命名统一入口（T-5.4 / §5.4 / §6.5）：
 * - 临时目录绑定 TEMP_STORAGE_ADAPTER，最终文件绑定 STORAGE_ADAPTER，两者物理分离
 * - 分片相对路径固定为 `<upload_id>/<index>`（upload_id + index），不接受客户端路径
 * - 所有实际 IO 经 StorageAdapter 的 resolveSafePath 校验，业务模块不直接触碰 fs
 */
@Injectable()
export class UploadTempPaths {
  constructor(
    @Inject(TEMP_STORAGE_ADAPTER) private readonly tempStorage: StorageAdapter,
    @Inject(STORAGE_ADAPTER) private readonly finalStorage: StorageAdapter,
    private readonly fileSafety: FileSafetyService,
  ) {}

  /** 拒绝客户端传入任何路径类参数；与「忽略」等价但能显式暴露误传 */
  static assertNoClientPathFields(body: unknown): void {
    if (typeof body !== 'object' || body === null) return;
    for (const key of Object.keys(body)) {
      if (CLIENT_PATH_FIELDS.has(key)) {
        throw AppError.badRequest('不接受客户端指定的存储路径，请重新上传');
      }
    }
  }

  /** 任务临时目录名（相对 storage.tempDir），只由 upload_id 决定 */
  taskDir(uploadId: string): string {
    return buildTaskTempDir(uploadId);
  }

  /** 分片相对路径（相对 storage.tempDir）：`<upload_id>/<index>` */
  chunkPath(uploadId: string, chunkIndex: number, totalChunks?: number): string {
    return buildChunkRelativePath(uploadId, chunkIndex, totalChunks);
  }

  /** 校验登记的分片相对路径确实由服务端规则生成 */
  assertExpectedChunkPath(uploadId: string, chunkIndex: number, relativePath: string): void {
    if (this.chunkPath(uploadId, chunkIndex) !== relativePath) {
      throw AppError.invalidChunk('分片存储路径不合法');
    }
  }

  /** 最终文件相对路径（相对 storage.root），必须是通过安全校验的 UUID + 白名单扩展名 */
  targetPath(storedName: string): string {
    this.fileSafety.assertSafeStoredName(storedName);
    return storedName;
  }

  /** 校验数据库登记的最终文件路径由服务端规则生成，防止路径篡改 */
  assertExpectedFinalPath(relativeTargetPath: string): string {
    return this.targetPath(relativeTargetPath);
  }

  /** 打开最终文件写入流（wx 不覆盖已存在文件，避免合并重复写入污染） */
  async openFinalForWrite(relativeTargetPath: string): Promise<Writable> {
    return this.finalStorage.writeStream(this.assertExpectedFinalPath(relativeTargetPath), {
      flags: 'wx',
    });
  }

  async statFinal(relativeTargetPath: string): Promise<StorageStat> {
    return this.finalStorage.stat(this.assertExpectedFinalPath(relativeTargetPath));
  }

  async deleteFinal(relativeTargetPath: string): Promise<void> {
    await this.finalStorage.delete(this.assertExpectedFinalPath(relativeTargetPath));
  }

  /** 最终存储根所在文件系统的可用空间（字节） */
  async finalFreeSpace(): Promise<number> {
    return this.finalStorage.freeSpace();
  }

  async ensureTaskDir(uploadId: string): Promise<void> {
    await this.tempStorage.ensureDir(this.taskDir(uploadId));
  }

  async removeTaskDir(uploadId: string): Promise<void> {
    await this.tempStorage.removeDir(this.taskDir(uploadId));
  }

  /** 临时根目录下的全部任务目录名（仅目录，不含文件；T-7.7 孤儿巡检用） */
  async listTaskDirs(): Promise<string[]> {
    return this.tempStorage.listDirectories('');
  }

  /** 打开分片写入流（wx 不覆盖已有分片，保证幂等与并发安全） */
  async openChunkForWrite(
    uploadId: string,
    chunkIndex: number,
    totalChunks?: number,
  ): Promise<Writable> {
    return this.tempStorage.writeStream(this.chunkPath(uploadId, chunkIndex, totalChunks), {
      flags: 'wx',
    });
  }

  /** 分片写入中的临时 .part 名（仅限服务端 UUID token，提交后原子重命名为 <index>） */
  chunkPartPath(uploadId: string, chunkIndex: number, token: string, totalChunks?: number): string {
    if (!/^[0-9a-f-]{36}$/i.test(token)) {
      throw AppError.badRequest('分片临时标识不合法');
    }
    return `${this.chunkPath(uploadId, chunkIndex, totalChunks)}.part-${token}`;
  }

  async openChunkPartForWrite(
    uploadId: string,
    chunkIndex: number,
    token: string,
    totalChunks?: number,
  ): Promise<Writable> {
    return this.tempStorage.writeStream(
      this.chunkPartPath(uploadId, chunkIndex, token, totalChunks),
      { flags: 'wx' },
    );
  }

  /**
   * 原子提交分片 .part -> <upload_id>/<index>。
   * 若目标已存在（并发同索引胜出），删除自身 .part 并返回 false，由调用方幂等返回。
   */
  async commitChunkPart(
    uploadId: string,
    chunkIndex: number,
    token: string,
    totalChunks?: number,
  ): Promise<boolean> {
    const finalPath = this.chunkPath(uploadId, chunkIndex, totalChunks);
    const partPath = this.chunkPartPath(uploadId, chunkIndex, token, totalChunks);
    if (await this.tempStorage.exists(finalPath)) {
      await this.deleteChunkPart(uploadId, chunkIndex, token, totalChunks);
      return false;
    }
    try {
      await this.tempStorage.rename(partPath, finalPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        await this.deleteChunkPart(uploadId, chunkIndex, token, totalChunks);
        return false;
      }
      throw err;
    }
  }

  async deleteChunkPart(
    uploadId: string,
    chunkIndex: number,
    token: string,
    totalChunks?: number,
  ): Promise<void> {
    await this.tempStorage.delete(this.chunkPartPath(uploadId, chunkIndex, token, totalChunks));
  }

  /** 打开分片只读流（合并按序拼接时按需读取） */
  async openChunkForRead(
    uploadId: string,
    chunkIndex: number,
    totalChunks?: number,
    options?: StorageReadOptions,
  ): Promise<Readable> {
    return this.tempStorage.readStream(this.chunkPath(uploadId, chunkIndex, totalChunks), options);
  }

  async statChunk(
    uploadId: string,
    chunkIndex: number,
    totalChunks?: number,
  ): Promise<StorageStat> {
    return this.tempStorage.stat(this.chunkPath(uploadId, chunkIndex, totalChunks));
  }

  async deleteChunk(uploadId: string, chunkIndex: number, totalChunks?: number): Promise<void> {
    await this.tempStorage.delete(this.chunkPath(uploadId, chunkIndex, totalChunks));
  }

  /** 返回最终存储根与临时目录所在文件系统的较小可用空间（字节） */
  async minFreeSpace(): Promise<number> {
    const [finalFree, tempFree] = await Promise.all([
      this.finalStorage.freeSpace(),
      this.tempStorage.freeSpace(),
    ]);
    return Math.min(finalFree, tempFree);
  }
}
