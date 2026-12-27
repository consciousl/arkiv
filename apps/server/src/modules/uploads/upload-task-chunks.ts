import { Injectable } from '@nestjs/common';
import { ErrorCode } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import { UploadTempPaths } from './upload-temp-paths';

/**
 * 已上传分片索引与磁盘实际文件的一致性核对（T-5.2 / T-5.3 / T-5.4 / §5.3）：
 * - 仅接受由服务端规则 `<upload_id>/<index>` 生成的登记路径，异常登记即时清理
 * - 仅返回数据库已登记且磁盘实际存在且非空的分片，保证初始化续传与进度查询与磁盘一致
 */
@Injectable()
export class UploadTaskChunkSync {
  constructor(
    private readonly database: DatabaseService,
    private readonly paths: UploadTempPaths,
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
        this.paths.assertExpectedChunkPath(uploadId, chunk.chunkIndex, chunk.relativePath);
        const info = await this.paths.statChunk(uploadId, chunk.chunkIndex);
        exists = info.isFile && info.size > 0;
      } catch (err) {
        if (
          err instanceof AppError &&
          (err.code === ErrorCode.NOT_FOUND || err.code === ErrorCode.INVALID_CHUNK)
        ) {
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
