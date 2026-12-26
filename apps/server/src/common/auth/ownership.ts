import { UserRole } from '@prisma/client';
import { AppError } from '../errors/app-error';
import { SessionIdentity } from '../session/session.service';

/** 归属校验的调用主体（T-2.5 / §3 权限实现要求） */
export interface OwnershipActor {
  userId: string;
  role: UserRole;
}

export function toActor(session: SessionIdentity): OwnershipActor {
  return { userId: session.userId, role: session.role };
}

/** 仅超管可执行（P06 创建/停用/重置子管理员、P07 查看操作日志） */
export function assertSuperAdmin(actor: OwnershipActor): void {
  if (actor.role !== UserRole.SUPER_ADMIN) throw AppError.forbidden();
}

/** 严格本人校验：上传任务只能由发起人查询、续传、合并、取消（§3 权限实现要求 / §5.3） */
export function assertUploadTaskOwner(actor: OwnershipActor, uploaderId: string): void {
  if (actor.userId !== uploaderId) throw AppError.forbidden();
}

/** 资源删除（P04 + P05）：超管可删任意资源，子管理员仅可删本人上传 */
export function assertResourceDeleteAccess(actor: OwnershipActor, uploaderId: string): void {
  if (actor.role === UserRole.SUPER_ADMIN || actor.userId === uploaderId) return;
  throw AppError.forbidden();
}

/** 账号自操作（P01 修改自己密码）：只能操作自己的账号 */
export function assertSelfAccess(actor: OwnershipActor, targetUserId: string): void {
  if (actor.userId !== targetUserId) throw AppError.forbidden();
}
