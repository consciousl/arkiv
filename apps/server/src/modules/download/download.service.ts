import { Inject, Injectable } from '@nestjs/common';
import { Readable } from 'node:stream';
import { ErrorCode } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { ifRangeMatches, isMultiRangeHeader, parseRangeHeader } from '../../common/http/range';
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
  kind: 'stream';
  status: 200 | 206;
  size: number;
  length: number;
  contentRange: string | null;
  mime: string;
  originalName: string;
  etag: string;
  stream: Readable;
}

export interface UnsatisfiableDownloadResult {
  kind: 'unsatisfiable';
  size: number;
  etag: string;
}

/** 携带已知资源名的内部异常，供控制器写失败审计后再向客户端抛出安全 AppError */
export class DownloadLookupError extends Error {
  constructor(
    readonly appError: AppError,
    readonly resourceName: string,
  ) {
    super(appError.exposeMessage);
    this.name = 'DownloadLookupError';
  }
}

/**
 * 源文件下载服务（T-10.1 / T-10.2 / FR-40 / FR-41 / FR-44）：
 * - 只从数据库相对路径解析物理文件，经 StorageAdapter 防穿越后流式输出
 * - 原始文件名与原始字节原样还原，不做转码压缩
 * - 支持单段 RFC 7233 Range / 206 / 416 / Content-Range / ETag / If-Range
 * - 多段 Range 策略：忽略 Range 返回完整 200（与预览一致，不引入 multipart/byteranges）
 * - 内存占用与文件大小无关：只按闭区间 readStream，绝不整文件读入 Buffer
 */
@Injectable()
export class DownloadService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  async openDownload(
    id: string,
    rangeHeader?: string,
    ifRangeHeader?: string,
  ): Promise<DownloadStreamResult | UnsatisfiableDownloadResult> {
    const row = (await this.database.client.resource.findUnique({
      where: { id },
    })) as ResourceRow | null;
    if (!row) throw new DownloadLookupError(AppError.resourceNotFound(), '');

    let info;
    try {
      info = await this.storage.stat(row.relativePath);
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) {
        throw new DownloadLookupError(
          AppError.resourceNotFound('文件不存在或已被删除'),
          row.originalName,
        );
      }
      throw err;
    }
    if (!info.isFile) {
      throw new DownloadLookupError(
        AppError.resourceNotFound('文件不存在或已被删除'),
        row.originalName,
      );
    }
    if (info.size !== Number(row.size)) {
      throw new DownloadLookupError(
        AppError.conflict('文件大小与记录不一致，请稍后重试'),
        row.originalName,
      );
    }

    const etag = row.contentHash ? `"${row.contentHash}"` : `"${row.id}-${info.size}"`;
    // If-Range 不匹配、多段 Range 均忽略 Range 返回完整 200
    const effectiveRange =
      ifRangeMatches(ifRangeHeader, etag) && !isMultiRangeHeader(rangeHeader)
        ? rangeHeader
        : undefined;
    const parsed = parseRangeHeader(effectiveRange, info.size);
    if (parsed.kind === 'unsatisfiable') {
      return { kind: 'unsatisfiable', size: info.size, etag };
    }
    const range = parsed.kind === 'partial' ? parsed.range : { start: 0, end: info.size - 1 };
    const length = info.size === 0 ? 0 : range.end - range.start + 1;
    const stream =
      length === 0
        ? Readable.from([])
        : await this.storage.readStream(row.relativePath, {
            start: range.start,
            end: range.end,
          });

    return {
      kind: 'stream',
      status: parsed.kind === 'partial' ? 206 : 200,
      size: info.size,
      length,
      contentRange:
        parsed.kind === 'partial' ? `bytes ${range.start}-${range.end}/${info.size}` : null,
      mime: row.mime,
      originalName: row.originalName,
      etag,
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
