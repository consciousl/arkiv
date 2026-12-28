import { Injectable } from '@nestjs/common';
import { assertResourceDeleteAccess } from '../../common/auth/ownership';
import { AppError } from '../../common/errors/app-error';
import type { SessionIdentity } from '../../common/session/session.service';
import { ResourcesService } from '../uploads/resources.service';
import { DatabaseService } from '../../database/database.service';

export interface ResourceDeleteResult {
  id: string;
  originalName: string;
  deleted: boolean;
  /** 是否同时删除了磁盘物理文件（秒传共享引用时可能为 false） */
  fileDeleted: boolean;
}

/**
 * 资源删除服务（T-11.1 / FR-54 / §3 P04/P05）：
 * - 超管可删任意资源，子管理员仅删本人上传
 * - 归属校验在服务端执行，前端隐藏/禁用按钮不算权限控制
 * - 物理文件清理与秒传引用计数复用 `ResourcesService.removeResourceById`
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
}
