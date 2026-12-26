import { INestApplication } from '@nestjs/common';
import { ErrorCode } from '@arkiv/shared';
import express from 'express';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';
import { CsrfService } from './csrf.service';

type ExpressRequest = {
  path?: string;
  url?: string;
  method?: string;
  headers: Record<string, string | string[] | undefined>;
};
type ExpressResponse = { setHeader: (name: string, value: string) => void };
type NextFn = (err?: unknown) => void;
type Middleware3 = (req: ExpressRequest, res: ExpressResponse, next: NextFn) => void;
type Middleware4 = (err: unknown, req: ExpressRequest, res: ExpressResponse, next: NextFn) => void;
type ExpressLike = {
  use: (
    handler:
      | Middleware3
      | Middleware4
      | ReturnType<typeof express.json>
      | ReturnType<typeof express.urlencoded>,
  ) => void;
};

/**
 * 安全中间件（T-2.6 / §6.2）：
 * - 安全响应头（nosniff / DENY / Referrer-Policy）
 * - 同源 + 双重提交 CSRF 校验（仅 /api/* 变更类请求）
 * - Content-Length 粗粒度预检（不读请求体）
 * - JSON / urlencoded 请求体流式限额解析；multipart 与 octet-stream 不经过整包解析，
 *   交由 T-4.3 / T-5.3 的流式上传实现，保证 2GB 上传内存 < 100MB。
 */
export function registerSecurityMiddleware(app: INestApplication): void {
  const config = app.get(AppConfigService);
  const csrf = app.get(CsrfService);
  const expressApp = app.getHttpAdapter().getInstance() as ExpressLike;
  const prefix = `/${config.server.apiPrefix}`;

  const guard: Middleware3 = (request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'same-origin');

    const path = (request.path ?? request.url ?? '').split('?')[0];
    if (path !== prefix && !path.startsWith(`${prefix}/`)) {
      next();
      return;
    }
    try {
      csrf.check(request);
    } catch (err) {
      next(err);
      return;
    }
    const length = Number(request.headers['content-length'] ?? 0);
    if (Number.isFinite(length) && length > config.upload.requestBodyLimitBytes) {
      next(new AppError(ErrorCode.PAYLOAD_TOO_LARGE));
      return;
    }
    next();
  };

  const parserErrorHandler: Middleware4 = (err, _req, _res, next) => {
    const e = err as { type?: string; status?: number } | null;
    if (e && (e.type === 'entity.too.large' || e.status === 413)) {
      next(new AppError(ErrorCode.PAYLOAD_TOO_LARGE));
      return;
    }
    if (e && (e.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      next(AppError.badRequest('请求体不是合法的 JSON 格式'));
      return;
    }
    next(err);
  };

  expressApp.use(guard);
  expressApp.use(
    express.json({ limit: config.security.jsonBodyLimitBytes, type: 'application/json' }),
  );
  expressApp.use(
    express.urlencoded({
      extended: false,
      limit: config.security.formBodyLimitBytes,
      type: 'application/x-www-form-urlencoded',
    }),
  );
  expressApp.use(parserErrorHandler);
}
