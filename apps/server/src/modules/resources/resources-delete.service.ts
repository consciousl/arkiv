import { Injectable } from '@nestjs/common';
import { assertResourceDeleteAccess } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import { DatabaseService } from '../../database/database.service';
import type { SessionIdentity } from '../../common/session/session.service';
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
 */
@Injectable()
export class ResourcesDeleteService {
  constructor(
    private readonly database: DatabaseService,
    private readonly resources: ResourcesService,
  ) {}

  async deleteOne(id: string, actor: SessionIdentity): Promise<ResourceDeleteResult> {
    const row = (await this.database.client.resource.findUnique({
      where: { id },
    })) as { id: string; originalName: string; uploaderId: string } | null;
    if (!row) throw AppError.resourceNotFound();
    assertResourceDeleteAccess(actor, row.uploaderId);
    const outcome = await this.resources.removeResourceById(id);
    return {
      id,
      originalName: row.originalName,
      deleted: outcome.deleted,
      fileDeleted: outcome.fileDeleted,
    };
  }

  async deleteBatch(body: unknown, actor: SessionIdentity): Promise<BatchDeleteResult> {
    const ids = this.parseIds(body);
    const items: BatchDeleteItemResult[] = [];
    let succeeded = 0;
    for (const id of ids) {
      try {
        const result = await this.deleteOne(id, actor);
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
    return { total: ids.length, succeeded, failed: items.length - succeeded, items };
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
