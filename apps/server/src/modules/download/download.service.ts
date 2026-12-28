import { Inject, Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import { ErrorCode } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';

interface ResourceRow {
  id: string;
  originalName: string;
  mime: string;
  size: bigint;
  relativePath: string;
  contentHash: string;
}

export interface DownloadStreamResult {
  size: number;
  mime: string;
  originalName: string;
  /** 基于内容摘要的强 ETag，供 T-10.2 的 If-Range / 断点续下使用 */
  etag: string;
  stream: Readable;
}

/**
 * 源文件下载服务（T-10.1 / FR-40 / FR-41 / §6.2）：
 * - 只从数据库相对路径解析物理文件，经 StorageAdapter 防穿越后流式输出
 * - 原始文件名与原始字节原样还原，不做转码压缩
 * - 不暴露静态存储 URL，所有读取须经全局认证守卫
 */
@Injectable()
export class DownloadService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  async openDownload(id: string): Promise<DownloadStreamResult> {
    const row = (await this.database.client.resource.findUnique({
      where: { id },
    })) as ResourceRow | null;
    if (!row) throw AppError.resourceNotFound();

    let info;
    try {
      info = await this.storage.stat(row.relativePath);
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
        throw AppError.resourceNotFound('文件不存在或已被删除');
      }
      throw err;
    }
    if (!info.isFile) throw AppError.resourceNotFound('文件不存在或已被删除');
    if (info.size !== Number(row.size)) {
      throw AppError.conflict('文件大小与记录不一致，请稍后重试');
    }

    const stream =
      info.size === 0 ? Readable.from([]) : await this.storage.readStream(row.relativePath);

    return {
      size: info.size,
      mime: row.mime,
      originalName: row.originalName,
      etag: row.contentHash ? `"${row.contentHash}"` : `"${row.id}-${info.size}"`,
      stream,
    };
  }
}

/** 构造 Content-Disposition：RFC 5987 编码原始文件名 + ASCII 回退，杜绝响应头注入 */
export function contentDispositionAttachment(originalName: string): string {
  const safeName = originalName.replace(/[\r\n\0]/g, '_');
  const fallback = safeName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .slice(0, 180);
  return `attachment; filename="${fallback || 'download'}"; filename*=UTF-8''${encodeURIComponent(safeName)}`;
}
