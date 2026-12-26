import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { AppError } from '../errors/app-error';
import { AuthenticatedRequest } from '../session/auth.guard';
import { ROLES_KEY } from './roles.decorator';

/**
 * 角色守卫（T-2.5 / §3 P01～P08）：
 * 在 AuthGuard 之后执行，从会话身份读取角色（该角色由 SessionService.validate 每次请求实时查库获得）。
 * 仅标注 @Roles / @SuperAdminOnly 的接口受限；前端隐藏按钮不算权限控制。
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const session = request.session;
    if (!session) throw AppError.unauthorized();
    if (!required.includes(session.role)) {
      throw AppError.forbidden();
    }
    request.log = request.log?.child({ role: session.role });
    return true;
  }
}
