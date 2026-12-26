import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';

export interface CsrfRequestLike {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export interface CsrfResponseLike {
  setHeader: (name: string, value: string) => void;
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function header(request: CsrfRequestLike, name: string): string {
  const value = request.headers?.[name.toLowerCase()] ?? request.headers?.[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function readCookie(request: CsrfRequestLike, name: string): string {
  const raw = header(request, 'cookie');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

/** 同源 + 双重提交 CSRF 防护（T-2.6 / §6.2） */
@Injectable()
export class CsrfService {
  constructor(private readonly config: AppConfigService) {}

  /** 下发非 HttpOnly 的 CSRF cookie，并返回同值 token 供前端放入自定义请求头 */
  issue(response: CsrfResponseLike): string {
    const token = randomBytes(32).toString('base64url');
    const sec = this.config.security;
    const session = this.config.session;
    const maxAge = Math.max(1, Math.floor(session.idleHours * 3600));
    const attrs = [
      `${sec.csrfCookieName}=${token}`,
      'Path=/',
      `SameSite=${session.sameSite}`,
      `Max-Age=${maxAge}`,
    ];
    if (session.secure) attrs.push('Secure');
    response.setHeader('Set-Cookie', attrs.join('; '));
    return token;
  }

  isStateChanging(method?: string): boolean {
    return STATE_CHANGING_METHODS.has((method ?? 'GET').toUpperCase());
  }

  /** 校验 Origin / Referer 同源；无 Origin/Referer 时不因此拒绝（由双重提交 token 兜底） */
  assertSameOrigin(request: CsrfRequestLike): void {
    const host = header(request, 'host');
    const origin = header(request, 'origin');
    const referer = header(request, 'referer');
    const allowed = this.config.security.allowedOrigins;

    const candidate = origin || (referer ? this.extractOrigin(referer) : '');
    if (!candidate) return;

    if (allowed.includes(candidate)) return;
    if (host) {
      if (candidate === `http://${host}` || candidate === `https://${host}`) return;
    }
    throw AppError.forbidden('跨站请求已被拒绝');
  }

  /** 校验 cookie 与自定义请求头中的 CSRF token 一致（恒定时间比较） */
  assertDoubleSubmitToken(request: CsrfRequestLike): void {
    const sec = this.config.security;
    const cookieToken = readCookie(request, sec.csrfCookieName);
    const headerToken = header(request, sec.csrfHeaderName.toLowerCase());
    if (
      cookieToken.length < 32 ||
      headerToken.length < 32 ||
      cookieToken.length !== headerToken.length ||
      !timingSafeEqual(Buffer.from(cookieToken), Buffer.from(headerToken))
    ) {
      throw AppError.forbidden('CSRF 校验失败，请刷新页面后重试');
    }
  }

  check(request: CsrfRequestLike): void {
    if (!this.isStateChanging(request.method)) return;
    this.assertSameOrigin(request);
    if (this.config.security.csrfEnabled) this.assertDoubleSubmitToken(request);
  }

  private extractOrigin(referer: string): string {
    try {
      const url = new URL(referer);
      return `${url.protocol}//${url.host}`;
    } catch {
      return '';
    }
  }
}
