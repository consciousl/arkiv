import { Injectable, NestMiddleware } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AuthenticatedRequest } from './auth.guard';

import { SessionAuthService } from './session-auth.service';

/**
 * API 前缀级认证中间件（T-2.4）：
 * 未登录访问任意 /api/* 路径（含尚未注册的路由）一律 401，避免暴露路由是否存在；
 * /health 与 /storage/* 等非 API 路径不经过此中间件，保留健康检查与静态猜测 404 行为。
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    private readonly config: AppConfigService,
    private readonly auth: SessionAuthService,
  ) {}

  use(
    request: AuthenticatedRequest & { path?: string; url?: string; method?: string },
    _response: unknown,
    next: (err?: unknown) => void,
  ): void {
    const path = (request.path ?? request.url ?? '').split('?')[0];
    const prefix = `/${this.config.server.apiPrefix}`;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) {
      next();
      return;
    }
    if (this.auth.isPublicApiPath(request.method ?? 'GET', path)) {
      next();
      return;
    }
    this.auth
      .authenticate(request)
      .then(({ identity, token }) => {
        request.session = identity;
        request.sessionToken = token;
        next();
      })
      .catch((err: unknown) => next(err));
  }
}
