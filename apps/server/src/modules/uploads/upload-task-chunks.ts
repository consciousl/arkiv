import { Inject, Injectable } from '@nestjs/common';
import { ErrorCode } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import { TEMP_STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';

/**
 * 已上传分片索引与磁盘实际文件的一致性核对（T-5.2 / T-5.3 / §5.3）：
 * 仅返回数据库已登记且磁盘实际存在的分片，缺失磁盘文件的登记即时清理，
 * 保证初始化续传与进度查询返回的索引始终与磁盘一致。
 */
@Injectable()
export class UploadTaskChunkSync {
  constructor(
    private readonly database: DatabaseService,
    @Inject(TEMP_STORAGE_ADAPTER) private readonly tempStorage: StorageAdapter,
  ) {}

  async listPersistedChunks(uploadId: string): Promise<number[]> {
    const chunks = await this.database.client.uploadChunk.findMany({
      where: { uploadId },
      orderBy: { chunkIndex: 'asc' },
    });
    const valid: number[] = [];
    for (const chunk of chunks) {
      let exists = false;
      try {
        const info = await this.tempStorage.stat(chunk.relativePath);
        exists = info.isFile && info.size > 0;
      } catch (err) {
        if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
          exists = false;
        } else {
          throw err;
        }
      }
      if (exists) valid.push(chunk.chunkIndex);
      else await this.database.client.uploadChunk.delete({ where: { id: chunk.id } });
    }
    return valid.sort((a, b) => a - b);
  }
}
