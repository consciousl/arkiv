import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppLoggerService } from '../logging/app-logger.service';
import { IS_PUBLIC_KEY } from './public.decorator';
import { SessionAuthService } from './session-auth.service';
import { SessionIdentity } from './session.service';
import { CookieRequest } from './signed-cookie.service';

export interface AuthenticatedRequest extends CookieRequest {
  session?: SessionIdentity;
  sessionToken?: string;
  log?: ReturnType<AppLoggerService['child']>;
}

/** 全局认证守卫（T-2.4 / FR-02 / §6.2）：优先复用中间件结果，并对带 @Public() 的路由放行 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: SessionAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType<string>() !== 'http') return true;
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (request.session) {
      request.log = request.log?.child({ userId: request.session.userId });
      return true;
    }

    const { identity, token } = await this.auth.authenticate(request);
    request.session = identity;
    request.sessionToken = token;
    request.log = request.log?.child({ userId: identity.userId });
    return true;
  }
}
