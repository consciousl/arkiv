import { INestApplication } from '@nestjs/common';
import { ErrorCode } from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';
import { resolveClientIp } from '../request-ip';
import { AuthenticatedRequest } from '../session/auth.guard';
import { RateLimitService } from './rate-limit.service';

type RateLimitRequest = AuthenticatedRequest & {
  path?: string;
  url?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
};
type RateLimitResponse = { setHeader: (name: string, value: string) => void };
type NextFn = (err?: unknown) => void;

type LimitRule = { bucket: 'login' | 'upload' | 'chunk'; max: number; windowSeconds: number };

function clientIp(request: RateLimitRequest, trustedProxies: readonly string[]): string {
  return resolveClientIp(request, trustedProxies) ?? 'unknown';
}

/** 依据附录 D 的接口路径区分登录、上传（含初始化/合并/取消）与分片桶 */
function resolveRule(path: string, config: AppConfigService): LimitRule | null {
  const prefix = `/${config.server.apiPrefix}`;
  const rate = config.rateLimit;
  if (path === `${prefix}/auth/login`) {
    return { bucket: 'login', max: rate.loginMax, windowSeconds: rate.loginWindowSeconds };
  }
  // 批量删除复用上传桶（按用户维度可配置，默认 30 次/60 秒，超限 429 + Retry-After）
  if (path === `${prefix}/resources/batch`) {
    return { bucket: 'upload', max: rate.uploadMax, windowSeconds: rate.uploadWindowSeconds };
  }
  if (!path.startsWith(`${prefix}/uploads/`)) return null;
  if (/^\/uploads\/[^/]+\/chunks(?:\/|$)/.test(path.slice(prefix.length))) {
    return { bucket: 'chunk', max: rate.chunkMax, windowSeconds: rate.chunkWindowSeconds };
  }
  return { bucket: 'upload', max: rate.uploadMax, windowSeconds: rate.uploadWindowSeconds };
}

/** 注册限流中间件（T-2.7）：必须在认证中间件之后，以便按用户维度计数 */
export function registerRateLimitMiddleware(app: INestApplication): void {
  const config = app.get(AppConfigService);
  const limiter = app.get(RateLimitService);
  const expressApp = app.getHttpAdapter().getInstance() as {
    use: (fn: (req: RateLimitRequest, res: RateLimitResponse, next: NextFn) => void) => void;
  };

  expressApp.use((request, response, next) => {
    const path = (request.path ?? request.url ?? '').split('?')[0];
    const rule = resolveRule(path, config);
    if (!rule) {
      next();
      return;
    }
    const identity = request.session?.userId
      ? `user:${request.session.userId}`
      : `ip:${clientIp(request, config.server.trustedProxies)}`;
    const decision = limiter.consume(rule.bucket, identity, rule.max, rule.windowSeconds);
    if (!decision.allowed) {
      response.setHeader('Retry-After', String(decision.retryAfterSeconds));
      next(new AppError(ErrorCode.RATE_LIMITED));
      return;
    }
    next();
  });
}
