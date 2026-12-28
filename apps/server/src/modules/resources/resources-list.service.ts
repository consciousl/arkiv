import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import {
  getFileCategoryByExtension,
  type ResourceListItem,
  type ResourceListQuery,
  type ResourceListResult,
} from '@arkiv/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { SessionIdentity } from '../../common/session/session.service';
import { DatabaseService } from '../../database/database.service';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

interface ResourceWithUploader {
  id: string;
  originalName: string;
  extension: string;
  mime: string;
  size: bigint;
  remark: string | null;
  uploaderId: string;
  createdAt: Date;
  uploader: { username: string };
}

/**
 * 资源列表查询（T-8.1 / FR-20 / §4.3 / §6.1）：
 * - 返回列表所需字段与按当前登录者角色/归属计算的可用操作，不暴露磁盘路径或内容摘要
 * - 固定稳定排序键（created_at DESC, id DESC），为后续游标分页与筛选/排序扩展留口
 * - 删除权限与服务端归属工具一致（P04/P05）：超管可删任意，子管理员仅删本人
 */
@Injectable()
export class ResourcesListService {
  constructor(private readonly database: DatabaseService) {}

  async list(query: unknown, actor: SessionIdentity | undefined): Promise<ResourceListResult> {
    if (!actor) throw AppError.unauthorized();
    const parsed = listQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw AppError.badRequest('查询参数无效');
    const { page, pageSize }: ResourceListQuery = parsed.data;

    const [rows, total] = await Promise.all([
      this.database.client.resource.findMany({
        include: { uploader: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.database.client.resource.count(),
    ]);

    const canDeleteAny = actor.role === UserRole.SUPER_ADMIN;
    return {
      items: (rows as ResourceWithUploader[]).map((row) =>
        this.toItem(row, actor.userId, canDeleteAny),
      ),
      total,
      page,
      pageSize,
    };
  }

  private toItem(
    row: ResourceWithUploader,
    actorId: string,
    canDeleteAny: boolean,
  ): ResourceListItem {
    return {
      id: row.id,
      originalName: row.originalName,
      category: getFileCategoryByExtension(row.extension) ?? 'OTHER',
      extension: row.extension,
      mime: row.mime,
      size: Number(row.size),
      uploaderId: row.uploaderId,
      uploaderName: row.uploader.username,
      createdAt: row.createdAt.toISOString(),
      remark: row.remark ?? '',
      actions: {
        // P03：已登录用户可浏览/预览/下载全部资源
        preview: true,
        download: true,
        // P04/P05：超管可删任意，子管理员仅删本人
        delete: canDeleteAny || row.uploaderId === actorId,
      },
    };
  }
}
