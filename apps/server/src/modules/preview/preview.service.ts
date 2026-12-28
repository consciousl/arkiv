import { Inject, Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { Readable } from 'node:stream';
import { ErrorCode, type ResourcePreviewInfo } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { parseRangeHeader, type ByteRange } from '../../common/http/range';
import { SessionIdentity } from '../../common/session/session.service';
import { DatabaseService } from '../../database/database.service';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';
import { resolvePreviewType } from './preview-policy';

interface ResourceRow {
  id: string;
  originalName: string;
  extension: string;
  mime: string;
  size: bigint;
  remark: string | null;
  uploaderId: string;
  relativePath: string;
  createdAt: Date;
  uploader: { username: string };
}

export { parseRangeHeader };
export type { ByteRange };

export interface ContentStreamResult {
  kind: 'stream';
  status: 200 | 206;
  length: number;
  contentRange: string | null;
  mime: string;
  originalName: string;
  stream: Readable;
}

export interface UnsatisfiableRangeResult {
  kind: 'unsatisfiable';
  size: number;
}

/**
 * 统一预览数据接口（T-9.1 / FR-38 / FR-41 / §6.2）：
 * - 所有文件经鉴权接口流式读取，不暴露静态存储 URL；路径只从数据库相对路径解析
 * - 预览权限与列表一致（P03 所有已登录用户可浏览/预览/下载；P04/P05 删除按角色与归属）
 * - Range 支持按需按页/分片读取（供 PDF 按页、视频拖动使用），不整文件加载到内存
 */
@Injectable()
export class PreviewService {
  constructor(
    private readonly database: DatabaseService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  async getPreviewInfo(id: string, actor: SessionIdentity): Promise<ResourcePreviewInfo> {
    const row = (await this.database.client.resource.findUnique({
      where: { id },
      include: { uploader: true },
    })) as ResourceRow | null;
    if (!row) throw AppError.resourceNotFound();

    return {
      id: row.id,
      originalName: row.originalName,
      extension: row.extension,
      mime: row.mime,
      size: Number(row.size),
      uploaderId: row.uploaderId,
      uploaderName: row.uploader.username,
      createdAt: row.createdAt.toISOString(),
      remark: row.remark ?? '',
      previewType: resolvePreviewType(row.extension),
      contentUrl: `/api/resources/${encodeURIComponent(row.id)}/content`,
      actions: {
        preview: true,
        download: true,
        delete: actor.role === UserRole.SUPER_ADMIN || row.uploaderId === actor.userId,
      },
    };
  }

  async openContent(
    id: string,
    rangeHeader: string | undefined,
  ): Promise<ContentStreamResult | UnsatisfiableRangeResult> {
    const row = (await this.database.client.resource.findUnique({
      where: { id },
    })) as Omit<ResourceRow, 'uploader'> | null;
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

    const parsed = parseRangeHeader(rangeHeader, info.size);
    if (parsed.kind === 'unsatisfiable') {
      return { kind: 'unsatisfiable', size: info.size };
    }
    const range = parsed.kind === 'partial' ? parsed.range : { start: 0, end: info.size - 1 };
    const length = info.size === 0 ? 0 : range.end - range.start + 1;
    const stream =
      length === 0
        ? Readable.from([])
        : await this.storage.readStream(row.relativePath, { start: range.start, end: range.end });

    return {
      kind: 'stream',
      status: parsed.kind === 'partial' ? 206 : 200,
      length,
      contentRange:
        parsed.kind === 'partial' ? `bytes ${range.start}-${range.end}/${info.size}` : null,
      mime: row.mime,
      originalName: row.originalName,
      stream,
    };
  }
}
