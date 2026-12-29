import { AuditResult, Prisma, UserRole, UserStatus } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  type AdminUserItem,
  type AdminUserListResult,
  type CreateAdminUserResult,
  type DeleteAdminUserResult,
  type ResetPasswordResult,
} from '@arkiv/shared';
import { z } from 'zod';
import { PasswordService } from '../../common/auth/password.service';
import { SessionIdentity } from '../../common/session/session.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { DatabaseService } from '../../database/database.service';
import { TransactionRunner } from '../../database/transaction.util';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { ResourcesService } from '../uploads/resources.service';
import { UploadTempPaths } from '../uploads/upload-temp-paths';

const listSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  keyword: z.string().trim().max(64).optional(),
  status: z.enum(['ACTIVE', 'DISABLED']).optional(),
});

const createSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]{3,64}$/, '账号须为 3～64 位字母、数字、下划线、点或连字符'),
  initialPassword: z.string().min(1).max(128).optional(),
});

const statusSchema = z.object({
  status: z.enum(['ACTIVE', 'DISABLED']),
});

interface UserRow {
  id: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

function toItem(user: UserRow): AdminUserItem {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
  };
}

function parseForceFlag(query: unknown): boolean {
  if (query === undefined || query === null) return false;
  if (typeof query !== 'object') throw AppError.badRequest('查询参数无效');
  const raw = (query as { force?: unknown }).force;
  if (raw === undefined) return false;
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  throw AppError.badRequest('force 参数无效');
}

/** 子管理员管理（T-3.7 / FR-05 / P06 / 附录 D），仅超管可调用（控制器 @SuperAdminOnly） */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactions: TransactionRunner,
    private readonly passwords: PasswordService,
    private readonly audit: AuditService,
    private readonly logger: AppLoggerService,
    private readonly resources: ResourcesService,
    private readonly uploadPaths: UploadTempPaths,
  ) {}

  async list(query: unknown): Promise<AdminUserListResult> {
    const parsed = listSchema.safeParse(query ?? {});
    if (!parsed.success) throw AppError.badRequest('查询参数无效');
    const { page, pageSize, keyword, status } = parsed.data;
    const where: Prisma.UserWhereInput = {
      ...(keyword ? { username: { contains: keyword } } : {}),
      ...(status ? { status: status as UserStatus } : {}),
    };
    const [items, total] = await Promise.all([
      this.database.client.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.database.client.user.count({ where }),
    ]);
    return { items: items.map(toItem), total, page, pageSize };
  }

  async create(
    input: unknown,
    actor: SessionIdentity | undefined,
    meta: { ip?: string },
  ): Promise<CreateAdminUserResult> {
    if (!actor) throw AppError.unauthorized();
    const parsed = createSchema.safeParse(input);
    if (!parsed.success) {
      throw AppError.badRequest(parsed.error.issues[0]?.message ?? '账号参数无效');
    }
    const { username } = parsed.data;
    const initialPassword =
      parsed.data.initialPassword ?? this.generateValidInitialPassword(username);
    this.passwords.assertStrength(initialPassword, username);
    const passwordHash = await this.passwords.hash(initialPassword);

    let created;
    try {
      created = await this.database.client.user.create({
        data: {
          id: username,
          username,
          passwordHash,
          role: UserRole.SUB_ADMIN,
          status: UserStatus.ACTIVE,
          mustChangePassword: true,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw AppError.conflict('账号已存在');
      }
      throw err;
    }

    this.audit.recordAsync({
      action: AUDIT_ACTIONS.USER_CREATE,
      userId: actor.userId,
      actor: actor.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
      detail: `创建子管理员 ${username}`,
    });
    this.logger.info(
      { event: 'admin.user_create', actorId: actor.userId, target: username, ip: meta.ip },
      'admin.user_create',
    );
    return { user: toItem(created), initialPassword };
  }

  async updateStatus(
    id: string,
    input: unknown,
    actor: SessionIdentity | undefined,
    meta: { ip?: string },
  ): Promise<AdminUserItem> {
    if (!actor) throw AppError.unauthorized();
    const parsed = statusSchema.safeParse(input);
    if (!parsed.success) throw AppError.badRequest('状态参数无效');
    const { status } = parsed.data;
    if (id === actor.userId) {
      throw AppError.badRequest('不能变更当前登录账号状态，请使用修改密码功能');
    }

    const target = await this.database.client.user.findUnique({ where: { id } });
    if (!target) throw AppError.notFound('账号不存在');

    const updated = await this.transactions.run(async (tx) => {
      const user = await tx.user.update({
        where: { id },
        data: { status: status as UserStatus },
      });
      if (status === 'DISABLED') {
        await tx.session.deleteMany({ where: { userId: id } });
      }
      return user;
    });

    this.audit.recordAsync({
      action: AUDIT_ACTIONS.USER_STATUS_UPDATE,
      userId: actor.userId,
      actor: actor.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
      detail: `${target.username} → ${status}`,
    });
    this.logger.info(
      { event: 'admin.user_status', actorId: actor.userId, target: id, status, ip: meta.ip },
      'admin.user_status',
    );
    return toItem(updated);
  }

  async resetPassword(
    id: string,
    actor: SessionIdentity | undefined,
    meta: { ip?: string },
  ): Promise<ResetPasswordResult> {
    if (!actor) throw AppError.unauthorized();
    if (id === actor.userId) {
      throw AppError.badRequest('请通过修改密码功能修改自己的密码');
    }
    const target = await this.database.client.user.findUnique({ where: { id } });
    if (!target) throw AppError.notFound('账号不存在');

    const initialPassword = this.generateValidInitialPassword(target.username);
    const passwordHash = await this.passwords.hash(initialPassword);
    const updated = await this.transactions.run(async (tx) => {
      const user = await tx.user.update({
        where: { id },
        data: { passwordHash, mustChangePassword: true },
      });
      await tx.session.deleteMany({ where: { userId: id } });
      return user;
    });

    this.audit.recordAsync({
      action: AUDIT_ACTIONS.USER_PASSWORD_RESET,
      userId: actor.userId,
      actor: actor.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
      detail: `重置 ${target.username} 密码`,
    });
    this.logger.info(
      { event: 'admin.user_reset_password', actorId: actor.userId, target: id, ip: meta.ip },
      'admin.user_reset_password',
    );
    return { user: toItem(updated), initialPassword };
  }

  /**
   * 超管删除子管理员（v1.1 增量需求 / FR-05）：
   * - 仅超管可调用（控制器 @SuperAdminOnly）；不能删除自己或超级管理员账号
   * - 账号名下仍有资源或上传任务时，未带 force=true 返回 409 与数量明细，
   *   前端提示后由超管二次确认强制删除
   * - 强制删除：资源复用 `ResourcesService.removeResourceById`（秒传共享文件按引用计数保留），
   *   上传任务及其分片记录删除并清理临时分片目录
   * - 历史操作日志保留：`audit_logs.user_id` 置空、`actor` 账号名快照不变
   * - 会话全部清理，账号立即失效且无法登录；同名账号之后可重新创建
   */
  async deleteUser(
    id: string,
    query: unknown,
    actor: SessionIdentity | undefined,
    meta: { ip?: string },
  ): Promise<DeleteAdminUserResult> {
    if (!actor) throw AppError.unauthorized();
    const force = parseForceFlag(query);
    if (id === actor.userId) {
      throw AppError.badRequest('不能删除当前登录账号');
    }

    const target = await this.database.client.user.findUnique({ where: { id } });
    if (!target) throw AppError.notFound('账号不存在');
    if (target.role === UserRole.SUPER_ADMIN) {
      throw AppError.forbidden('不能删除超级管理员账号');
    }

    const [resourceCount, uploadTaskCount] = await Promise.all([
      this.database.client.resource.count({ where: { uploaderId: id } }),
      this.database.client.uploadTask.count({ where: { uploaderId: id } }),
    ]);
    const hasOwnedData = resourceCount > 0 || uploadTaskCount > 0;
    if (hasOwnedData && !force) {
      throw new AppError(
        ErrorCode.CONFLICT,
        `该子管理员名下有 ${resourceCount} 个资源、${uploadTaskCount} 个未完成上传任务，确认后可强制删除`,
        undefined,
        undefined,
        { requiresForce: true, resourceCount, uploadTaskCount },
      );
    }

    // 先清会话，使目标账号立即无法继续登录或在途操作
    await this.database.client.session.deleteMany({ where: { userId: id } });

    let removedResources = 0;
    if (resourceCount > 0) {
      const rows = await this.database.client.resource.findMany({
        where: { uploaderId: id },
      });
      for (const row of rows) {
        const outcome = await this.resources.removeResourceById(row.id);
        if (outcome.deleted) removedResources += 1;
      }
    }

    let removedTasks = 0;
    if (uploadTaskCount > 0) {
      const taskRows = await this.database.client.uploadTask.findMany({
        where: { uploaderId: id },
      });
      const result = await this.transactions.run(async (tx) => {
        return tx.uploadTask.deleteMany({ where: { uploaderId: id } });
      });
      removedTasks = result.count;
      for (const task of taskRows) {
        try {
          await this.uploadPaths.removeTaskDir(task.id);
        } catch (err) {
          this.logger.error(
            {
              event: 'upload.cleanup_failed',
              uploadId: task.id,
              relativePath: this.uploadPaths.taskDir(task.id),
              reason: err instanceof Error ? err.message : String(err),
            },
            'upload.cleanup_failed',
          );
        }
      }
    }

    try {
      await this.transactions.run(async (tx) => {
        // 历史操作日志保留，仅脱钩用户外键；actor 快照仍记录原账号名
        await tx.auditLog.updateMany({ where: { userId: id }, data: { userId: null } });
        await tx.session.deleteMany({ where: { userId: id } });
        await tx.user.delete({ where: { id } });
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        (err.code === 'P2003' || err.code === 'P2014')
      ) {
        throw AppError.conflict('该账号仍有未清理的数据或正在操作，请稍后重试');
      }
      throw err;
    }

    const forced = force && hasOwnedData;
    this.audit.recordAsync({
      action: AUDIT_ACTIONS.USER_DELETE,
      userId: actor.userId,
      actor: actor.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
      detail: forced
        ? `删除子管理员 ${target.username}（强制清理资源 ${removedResources} 个、上传任务 ${removedTasks} 个）`
        : `删除子管理员 ${target.username}`,
    });
    this.logger.info(
      {
        event: 'admin.user_delete',
        actorId: actor.userId,
        target: id,
        username: target.username,
        forced,
        removedResources,
        removedTasks,
        ip: meta.ip,
      },
      'admin.user_delete',
    );
    return {
      deleted: true,
      user: { id: target.id, username: target.username },
      resourceCount: removedResources,
      uploadTaskCount: removedTasks,
      forced,
    };
  }

  private generateValidInitialPassword(username: string): string {
    for (let i = 0; i < 10; i += 1) {
      const candidate = this.passwords.generateInitialPassword();
      try {
        this.passwords.assertStrength(candidate, username);
        return candidate;
      } catch {
        // 极小概率包含账号名，重新生成
      }
    }
    throw AppError.internal(undefined, '无法生成合规初始密码');
  }
}
