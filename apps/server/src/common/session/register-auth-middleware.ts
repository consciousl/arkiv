import { INestApplication } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AuthMiddleware } from './auth.middleware';
import { SessionAuthService } from './session-auth.service';

type ExpressLike = {
  use: (fn: (req: unknown, res: unknown, next: (err?: unknown) => void) => void) => void;
};

/** 在 Express 应用级注册认证中间件，覆盖未匹配路由（T-2.4） */
export function registerAuthMiddleware(app: INestApplication): void {
  const middleware = new AuthMiddleware(app.get(AppConfigService), app.get(SessionAuthService));
  const express = app.getHttpAdapter().getInstance() as ExpressLike;
  express.use((req, res, next) => middleware.use(req as never, res as never, next));
}
