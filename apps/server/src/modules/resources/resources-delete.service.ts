import { Injectable } from '@nestjs/common';
import { assertResourceDeleteAccess } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import type { SessionIdentity } from '../../common/session/session.service';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { ResourcesService } from '../uploads/resources.service';

/** 单次批量删除 ID 上限（FR-55 / §6.2 请求体与工作量可控） */
export const MAX_BATCH_DELETE_IDS = 100;

export interface ResourceDeleteResult {
  id: string;
  originalName: string;
  deleted: boolean;
  /** 是否同时删除了磁盘物理文件（秒传共享引用时可能为 false） */
  fileDeleted: boolean;
}

export type BatchDeleteItemStatus = 'deleted' | 'forbidden' | 'not_found' | 'failed';

export interface BatchDeleteItemResult {
  id: string;
  originalName: string;
  status: BatchDeleteItemStatus;
  message: string;
  deleted: boolean;
  fileDeleted: boolean;
}

export interface BatchDeleteResult {
  total: number;
  succeeded: number;
  failed: number;
  items: BatchDeleteItemResult[];
}

/**
 * 资源删除服务（T-11.1 / T-11.3 / FR-54 / FR-55 / §3 P04/P05）：
 * - 超管可删任意资源，子管理员仅删本人上传
 * - 归属校验在服务端执行，前端隐藏/禁用按钮不算权限控制
 * - 物理文件清理与秒传引用计数复用 `ResourcesService.removeResourceById`
 * - 批量删除逐条校验与执行，单条失败不中断整批，返回逐条原因
 * - 删除动作统一写 `audit_logs`（含资源名、操作者、IP、结果与逐条摘要），异步不阻塞主链路
 */
@Injectable()
export class ResourcesDeleteService {
  constructor(
    private readonly database: DatabaseService,
    private readonly resources: ResourcesService,
    private readonly audit: AuditService,
  ) {}

  async deleteOne(id: string, actor: SessionIdentity, ip?: string): Promise<ResourceDeleteResult> {
    let row: { id: string; originalName: string; uploaderId: string } | null = null;
    try {
      row = (await this.database.client.resource.findUnique({
        where: { id },
      })) as { id: string; originalName: string; uploaderId: string } | null;
      if (!row) throw AppError.resourceNotFound();
      assertResourceDeleteAccess(actor, row.uploaderId);
      const outcome = await this.performDelete(id, row.originalName);
      this.audit.recordAsync({
        action: AUDIT_ACTIONS.RESOURCE_DELETE,
        userId: actor.userId,
        actor: actor.username,
        resourceName: row.originalName,
        ip,
        result: 'SUCCESS',
        detail: outcome.fileDeleted
          ? '单条删除成功（物理文件已清理）'
          : '单条删除成功（仅移除引用，共享文件保留）',
      });
      return {
        id,
        originalName: row.originalName,
        deleted: outcome.deleted,
        fileDeleted: outcome.fileDeleted,
      };
    } catch (err) {
      this.audit.recordAsync({
        action: AUDIT_ACTIONS.RESOURCE_DELETE,
        userId: actor.userId,
        actor: actor.username,
        resourceName: row?.originalName ?? '',
        ip,
        result: 'FAIL',
        detail: `单条删除失败（code=${err instanceof AppError ? err.code : 500}）`,
      });
      throw err;
    }
  }

  async deleteBatch(
    body: unknown,
    actor: SessionIdentity,
    ip?: string,
  ): Promise<BatchDeleteResult> {
    const ids = this.parseIds(body);
    const items: BatchDeleteItemResult[] = [];
    let succeeded = 0;
    for (const id of ids) {
      try {
        const row = (await this.database.client.resource.findUnique({
          where: { id },
        })) as { id: string; originalName: string; uploaderId: string } | null;
        if (!row) throw AppError.resourceNotFound();
        assertResourceDeleteAccess(actor, row.uploaderId);
        const result = await this.performDelete(id, row.originalName);
        succeeded++;
        items.push({
          id,
          originalName: result.originalName,
          status: 'deleted',
          message: '删除成功',
          deleted: true,
          fileDeleted: result.fileDeleted,
        });
      } catch (err) {
        const appError = err instanceof AppError ? err : null;
        let status: BatchDeleteItemStatus = 'failed';
        if (appError?.httpStatus === 403) status = 'forbidden';
        else if (appError?.httpStatus === 404) status = 'not_found';
        items.push({
          id,
          originalName: '',
          status,
          message: appError?.exposeMessage ?? '删除失败，请稍后重试',
          deleted: false,
          fileDeleted: false,
        });
      }
    }
    const failed = items.length - succeeded;
    const deletedNames = items
      .filter((item) => item.status === 'deleted')
      .map((item) => item.originalName);
    const resourceName =
      deletedNames.length > 0
        ? `${deletedNames.slice(0, 5).join('、')}${
            deletedNames.length > 5 ? ` 等 ${deletedNames.length} 项` : ''
          }`
        : items
            .filter((item) => item.status !== 'deleted')
            .slice(0, 5)
            .map((item) => item.id)
            .join('、');
    const failedSummary = items
      .filter((item) => item.status !== 'deleted')
      .map((item) => `${item.id}=${item.status}`)
      .join(', ');
    this.audit.recordAsync({
      action: AUDIT_ACTIONS.RESOURCE_DELETE,
      userId: actor.userId,
      actor: actor.username,
      resourceName,
      ip,
      result: failed === 0 ? 'SUCCESS' : 'FAIL',
      detail: `批量删除：成功 ${succeeded} 项，失败 ${failed} 项${failedSummary ? `；逐条结果：${failedSummary}` : ''}`,
    });
    return { total: ids.length, succeeded, failed, items };
  }

  private async performDelete(id: string, originalName: string): Promise<ResourceDeleteResult> {
    const outcome = await this.resources.removeResourceById(id);
    return {
      id,
      originalName,
      deleted: outcome.deleted,
      fileDeleted: outcome.fileDeleted,
    };
  }

  private parseIds(body: unknown): string[] {
    if (!body || typeof body !== 'object') throw AppError.badRequest('请求参数不正确');
    const raw = (body as { ids?: unknown }).ids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BATCH_DELETE_IDS) {
      throw AppError.badRequest(`批量删除需提供 1～${MAX_BATCH_DELETE_IDS} 个资源 ID`);
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || item.trim().length === 0 || item.length > 64) {
        throw AppError.badRequest('资源 ID 格式不正确');
      }
      if (!seen.has(item)) {
        seen.add(item);
        ids.push(item);
      }
    }
    return ids;
  }
}
