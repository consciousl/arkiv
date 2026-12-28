import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuditLogItem, AuditLogListResult } from '@arkiv/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  /** 操作人：同时匹配 actor 用户名或 userId */
  actor: z.string().trim().min(1).max(64).optional(),
  userId: z.string().trim().min(1).max(64).optional(),
  action: z.string().trim().min(1).max(64).optional(),
  result: z.enum(['SUCCESS', 'FAIL']).optional(),
});

/**
 * 操作日志只读查询（T-12.3 / FR-62 / P07 / §6.1）：
 * - 仅超级管理员可访问（由 @SuperAdminOnly() 守卫保证）
 * - 时间范围 / 操作人 / 操作类型 / 结果组合筛选，全部参数化
 * - 稳定排序 created_at DESC, id DESC，走 audit_logs 现有索引
 * - 只读，不提供任何修改或删除入口
 */
@Injectable()
export class AuditQueryService {
  constructor(private readonly database: DatabaseService) {}

  async list(query: unknown): Promise<AuditLogListResult> {
    const parsed = querySchema.safeParse(query);
    if (!parsed.success) {
      throw AppError.badRequest('查询参数不合法');
    }
    const { page, pageSize, from, to, actor, userId, action, result } = parsed.data;
    if (from && to && new Date(from).getTime() > new Date(to).getTime()) {
      throw AppError.badRequest('开始时间不能晚于结束时间');
    }

    const where: Prisma.AuditLogWhereInput = {};
    if (userId) where.userId = userId;
    if (actor) where.OR = [{ actor }, { userId: actor }];
    if (action) where.action = action;
    if (result) where.result = result;
    if (from || to) {
      where.createdAt = {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to ? { lte: new Date(to) } : {}),
      };
    }

    const [rows, total] = await Promise.all([
      this.database.client.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.database.client.auditLog.count({ where }),
    ]);

    const items: AuditLogItem[] = rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      userId: row.userId,
      actor: row.actor,
      action: row.action,
      resourceName: row.resourceName,
      ip: row.ip,
      result: row.result,
      detail: row.detail,
    }));
    return {
      items,
      page,
      pageSize,
      total,
      hasMore: page * pageSize < total,
    };
  }
}
