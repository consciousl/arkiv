import { Injectable } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import {
  FileCategory,
  getExtensionsByCategory,
  getFileCategoryByExtension,
  type ResourceListItem,
  type ResourceListResult,
  type ResourceSortBy,
  type ResourceSortOrder,
  type ResourceUploaderItem,
} from '@arkiv/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { SessionIdentity } from '../../common/session/session.service';
import { DatabaseService } from '../../database/database.service';

const ALL_CATEGORY_EXTENSIONS = Object.values(FileCategory).flatMap((category) => [
  ...getExtensionsByCategory(category),
]);

const SORT_FIELDS = ['createdAt', 'originalName', 'size'] as const;
const SORT_ORDERS = ['asc', 'desc'] as const;

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(512).optional(),
  category: z.enum([...Object.values(FileCategory), 'OTHER']).optional(),
  uploaderId: z.string().trim().min(1).max(64).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  keyword: z.string().trim().min(1).max(100).optional(),
  sortBy: z.enum(SORT_FIELDS).default('createdAt'),
  order: z.enum(SORT_ORDERS).default('desc'),
});

/** 新游标：绑定排序字段与方向，避免跨排序参数复用导致重复/漏项 */
const cursorSchema = z.object({
  s: z.enum(SORT_FIELDS),
  o: z.enum(SORT_ORDERS),
  v: z.union([z.string().max(255), z.number().int().nonnegative()]),
  i: z.string().min(1).max(64),
});

/** 兼容 T-8.2 旧游标格式（仅 createdAt desc） */
const legacyCursorSchema = z.object({
  c: z.string().datetime(),
  i: z.string().min(1).max(64),
});

interface CursorState {
  sortBy: ResourceSortBy;
  order: ResourceSortOrder;
  value: Date | string | number;
  id: string;
}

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

function sortValueOf(row: ResourceWithUploader, sortBy: ResourceSortBy): string | number {
  if (sortBy === 'createdAt') return row.createdAt.toISOString();
  if (sortBy === 'size') return Number(row.size);
  return row.originalName;
}

function encodeCursor(
  row: ResourceWithUploader,
  sortBy: ResourceSortBy,
  order: ResourceSortOrder,
): string {
  return Buffer.from(
    JSON.stringify({ s: sortBy, o: order, v: sortValueOf(row, sortBy), i: row.id }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw: string, sortBy: ResourceSortBy, order: ResourceSortOrder): CursorState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw AppError.badRequest('分页游标无效');
  }
  const legacy = legacyCursorSchema.safeParse(parsed);
  if (legacy.success) {
    if (sortBy !== 'createdAt' || order !== 'desc') {
      throw AppError.badRequest('分页游标与当前排序参数不一致');
    }
    return {
      sortBy: 'createdAt',
      order: 'desc',
      value: new Date(legacy.data.c),
      id: legacy.data.i,
    };
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) throw AppError.badRequest('分页游标无效');
  const { s, o, v, i } = result.data;
  if (s !== sortBy || o !== order) {
    throw AppError.badRequest('分页游标与当前排序参数不一致');
  }
  if (s === 'createdAt') {
    if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) {
      throw AppError.badRequest('分页游标无效');
    }
    return { sortBy: s, order: o, value: new Date(v), id: i };
  }
  if (s === 'size') {
    if (typeof v !== 'number') throw AppError.badRequest('分页游标无效');
    return { sortBy: s, order: o, value: v, id: i };
  }
  if (typeof v !== 'string') throw AppError.badRequest('分页游标无效');
  return { sortBy: s, order: o, value: v, id: i };
}

function buildKeyset(state: CursorState): Prisma.ResourceWhereInput {
  const cmp = state.order === 'desc' ? 'lt' : 'gt';
  return {
    OR: [
      { [state.sortBy]: { [cmp]: state.value } },
      { [state.sortBy]: state.value, id: { [cmp]: state.id } },
    ],
  } as Prisma.ResourceWhereInput;
}

/** 转义 LIKE 通配符（Prisma contains 不转义 % / _ / \，T-8.4 / FR-22） */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * 资源列表查询（T-8.1～T-8.5 / FR-20～FR-23 / §4.3 / §6.1）：
 * - 返回列表所需字段与按当前登录者角色/归属计算的可用操作，不暴露磁盘路径或内容摘要
 * - 三字段升降序 + id 稳定 tie-break，各自命中复合索引避免 filesort
 * - 游标/键集分页绑定排序字段与方向，多取 1 条判断 hasMore 并生成下一页游标，避免大 offset
 * - 类型/上传者/时间范围/关键字组合筛选与游标叠加，total 始终为筛选后的总数
 * - 删除权限与服务端归属工具一致（P04/P05）：超管可删任意，子管理员仅删本人
 */
@Injectable()
export class ResourcesListService {
  constructor(private readonly database: DatabaseService) {}

  async list(query: unknown, actor: SessionIdentity | undefined): Promise<ResourceListResult> {
    if (!actor) throw AppError.unauthorized();
    const parsed = listQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw AppError.badRequest('查询参数无效');
    const { page, pageSize, cursor, category, uploaderId, from, to, keyword, sortBy, order } =
      parsed.data;
    if (cursor && page !== undefined) {
      throw AppError.badRequest('cursor 与 page 不能同时使用');
    }
    if (from && to && Date.parse(from) > Date.parse(to)) {
      throw AppError.badRequest('时间范围起始不能晚于结束');
    }

    const filters: Prisma.ResourceWhereInput = {
      ...(category
        ? {
            extension:
              category === 'OTHER'
                ? { notIn: ALL_CATEGORY_EXTENSIONS }
                : { in: [...getExtensionsByCategory(category as FileCategory)] },
          }
        : {}),
      ...(uploaderId ? { uploaderId } : {}),
      ...(from || to
        ? {
            createdAt: {
              ...(from ? { gte: new Date(from) } : {}),
              ...(to ? { lte: new Date(to) } : {}),
            },
          }
        : {}),
      ...(keyword
        ? {
            OR: [
              { originalName: { contains: escapeLike(keyword) } },
              { remark: { contains: escapeLike(keyword) } },
            ],
          }
        : {}),
    };

    const cursorState = cursor ? decodeCursor(cursor, sortBy, order) : undefined;
    const where: Prisma.ResourceWhereInput = cursorState
      ? { AND: [filters, buildKeyset(cursorState)] }
      : filters;

    const [fetched, total] = await Promise.all([
      this.database.client.resource.findMany({
        where,
        include: { uploader: true },
        orderBy: [{ [sortBy]: order }, { id: order }] as Prisma.ResourceOrderByWithRelationInput[],
        take: pageSize + 1,
        ...(cursorState ? {} : { skip: ((page ?? 1) - 1) * pageSize }),
      }),
      this.database.client.resource.count({ where: filters }),
    ]);

    const hasMore = fetched.length > pageSize;
    const rows = (hasMore ? fetched.slice(0, pageSize) : fetched) as ResourceWithUploader[];
    const canDeleteAny = actor.role === UserRole.SUPER_ADMIN;
    return {
      items: rows.map((row) => this.toItem(row, actor.userId, canDeleteAny)),
      total,
      pageSize,
      nextCursor:
        hasMore && rows.length > 0 ? encodeCursor(rows[rows.length - 1], sortBy, order) : null,
      hasMore,
      ...(cursorState ? {} : { page: page ?? 1 }),
    };
  }

  /** 上传者下拉选项（T-8.3 / FR-21）：仅返回 id 与用户名，不暴露凭据 */
  async listUploaders(): Promise<ResourceUploaderItem[]> {
    const rows = await this.database.client.user.findMany({ orderBy: { username: 'asc' } });
    return rows.map((row) => ({ id: row.id, username: row.username }));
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
