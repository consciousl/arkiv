import { AuditResult } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';

/** 操作类型常量（T-3.2 先落地登录两类，后续任务按 FR-60 追加） */
export const AUDIT_ACTIONS = {
  LOGIN_SUCCESS: 'LOGIN_SUCCESS',
  LOGIN_FAIL: 'LOGIN_FAIL',
  LOGOUT: 'LOGOUT',
  CHANGE_PASSWORD: 'CHANGE_PASSWORD',
  USER_CREATE: 'USER_CREATE',
  USER_STATUS_UPDATE: 'USER_STATUS_UPDATE',
  USER_PASSWORD_RESET: 'USER_PASSWORD_RESET',
  USER_DELETE: 'USER_DELETE',
  UPLOAD_COMPLETE: 'UPLOAD_COMPLETE',
  DOWNLOAD_SUCCESS: 'DOWNLOAD_SUCCESS',
  DOWNLOAD_FAIL: 'DOWNLOAD_FAIL',
  RESOURCE_DELETE: 'RESOURCE_DELETE',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS] | (string & {});

export interface AuditEntry {
  action: AuditAction;
  /** 已认证用户的 id；账号不存在时留空，由 actor 记录尝试的账号名 */
  userId?: string | null;
  actor?: string;
  resourceName?: string;
  ip?: string;
  result: AuditResult;
  detail?: string;
}

/** 统一埋点入口的操作者身份（登录失败时只传尝试的账号名） */
export interface AuditUser {
  userId?: string | null;
  username?: string;
}

/**
 * 操作日志写入服务（T-3.2 / FR-60 / FR-61；T-12.1 统一埋点的起点）：
 * - 与 pino 应用日志物理分离，落 MySQL `audit_logs`
 * - 异步/不阻塞主链路；写入失败只记应用日志，绝不影响业务响应
 * - 不记录密码、令牌等敏感字段
 */
@Injectable()
export class AuditService {
  constructor(
    private readonly database: DatabaseService,
    private readonly logger: AppLoggerService,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.database.client.auditLog.create({
        data: {
          userId: entry.userId ?? null,
          actor: entry.actor?.slice(0, 64) || null,
          action: entry.action.slice(0, 64),
          resourceName: entry.resourceName?.slice(0, 255) || null,
          ip: entry.ip?.slice(0, 64) || null,
          result: entry.result,
          detail: entry.detail?.slice(0, 1000) || null,
        },
      });
    } catch (err) {
      this.logger.error(
        {
          event: 'audit.write_failed',
          action: entry.action,
          reason: err instanceof Error ? err.message : String(err),
        },
        'audit.write_failed',
      );
    }
  }

  recordAsync(entry: AuditEntry): void {
    void this.record(entry);
  }

  /**
   * 统一埋点入口（T-12.1 / FR-60）：
   * `audit(action, user, resourceName, ip, result, detail?)`
   * 异步写入、不阻塞主链路；写入失败只记应用日志。新埋点一律使用本方法。
   */
  audit(
    action: AuditAction,
    user: AuditUser | string | null | undefined,
    resourceName: string | undefined,
    ip: string | undefined,
    result: AuditResult,
    detail?: string,
  ): void {
    const identity = typeof user === 'string' ? { userId: null, username: user } : (user ?? {});
    this.recordAsync({
      action,
      userId: identity.userId ?? null,
      actor: identity.username,
      resourceName,
      ip,
      result,
      detail,
    });
  }
}
