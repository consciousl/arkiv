import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';
import { SessionIdentity, SessionService } from './session.service';
import { CookieRequest, SignedCookieService } from './signed-cookie.service';

export interface AuthenticatedSession {
  identity: SessionIdentity;
  token: string;
}

/** 认证核心逻辑：中间件与全局守卫共用，避免两套校验（T-2.4） */
@Injectable()
export class SessionAuthService {
  constructor(
    private readonly config: AppConfigService,
    private readonly cookies: SignedCookieService,
    private readonly sessions: SessionService,
  ) {}

  isPublicApiPath(method: string, path: string): boolean {
    const upper = method.toUpperCase();
    const prefix = `/${this.config.server.apiPrefix}`;
    return (
      (upper === 'POST' && path === `${prefix}/auth/login`) ||
      (upper === 'GET' && path === `${prefix}/auth/csrf`)
    );
  }

  async authenticate(request: CookieRequest): Promise<AuthenticatedSession> {
    const token = this.cookies.verify(this.cookies.read(request));
    if (!token) throw AppError.unauthorized();
    const identity = await this.sessions.validate(token);
    if (!identity) throw AppError.unauthorized();
    return { identity, token };
  }
}
