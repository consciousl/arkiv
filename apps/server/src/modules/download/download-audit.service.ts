import { Injectable } from '@nestjs/common';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';

/** 同一用户对同一资源的下载日志合并窗口（30 秒），避免视频拖动/断点续下刷屏 */
export const DOWNLOAD_AUDIT_WINDOW_MS = 30_000;
const MAX_TRACKED_KEYS = 2000;

export interface DownloadAuditActor {
  userId: string;
  username: string;
  ip?: string;
}

export interface DownloadAuditDetail {
  resourceId: string;
  resourceName: string;
  actor: DownloadAuditActor;
  range: boolean;
  detail?: string;
}

/**
 * 下载行为审计写入与去重（T-10.4 / FR-43 / FR-60）：
 * - 完整下载（无 Range）每次记录一条 DOWNLOAD_SUCCESS
 * - Range 请求按 (userId, resourceId) 在 30 秒窗口内合并：窗口内首次记录成功，其余拖动不重复刷日志
 * - 下载失败按 (userId, resourceId, FAIL) 在 30 秒窗口内合并，记录操作人、资源名、IP、结果
 * - 单进程内存去重表定期清理过期项，不落库、不影响业务响应
 */
@Injectable()
export class DownloadAuditService {
  private readonly lastLogAt = new Map<string, number>();

  constructor(private readonly audit: AuditService) {}

  async recordSuccess(input: DownloadAuditDetail): Promise<void> {
    const key = `${input.actor.userId}:${input.resourceId}`;
    const now = Date.now();
    const previous = this.lastLogAt.get(key);
    if (input.range && previous !== undefined && now - previous < DOWNLOAD_AUDIT_WINDOW_MS) {
      return;
    }
    this.remember(key, now);
    await this.audit.record({
      action: AUDIT_ACTIONS.DOWNLOAD_SUCCESS,
      userId: input.actor.userId,
      actor: input.actor.username,
      resourceName: input.resourceName,
      ip: input.actor.ip,
      result: 'SUCCESS',
      detail:
        input.detail ?? (input.range ? '下载成功（Range 分片，30 秒内合并记录）' : '下载成功'),
    });
  }

  async recordFailure(input: DownloadAuditDetail): Promise<void> {
    const key = `${input.actor.userId}:${input.resourceId}:FAIL`;
    const now = Date.now();
    const previous = this.lastLogAt.get(key);
    if (previous !== undefined && now - previous < DOWNLOAD_AUDIT_WINDOW_MS) {
      return;
    }
    this.remember(key, now);
    await this.audit.record({
      action: AUDIT_ACTIONS.DOWNLOAD_FAIL,
      userId: input.actor.userId,
      actor: input.actor.username,
      resourceName: input.resourceName,
      ip: input.actor.ip,
      result: 'FAIL',
      detail: input.detail ?? '下载失败',
    });
  }

  private remember(key: string, now: number): void {
    if (this.lastLogAt.size >= MAX_TRACKED_KEYS) {
      for (const [entry, timestamp] of this.lastLogAt) {
        if (now - timestamp >= DOWNLOAD_AUDIT_WINDOW_MS) this.lastLogAt.delete(entry);
      }
    }
    this.lastLogAt.set(key, now);
  }
}
