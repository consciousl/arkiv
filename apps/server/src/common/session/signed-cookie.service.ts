import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';

export interface CookieRequest {
  headers?: Record<string, string | undefined>;
}
export interface CookieResponse {
  setHeader?: (name: string, value: string) => void;
}

/** HMAC-SHA256 签名 cookie（T-2.4 / §6.2 / §7 会话） */
@Injectable()
export class SignedCookieService {
  private readonly secret: string;
  private readonly cookieName: string;
  private readonly sameSite: 'lax' | 'strict' | 'none';
  private readonly secure: boolean;

  constructor(private readonly config: AppConfigService) {
    this.secret = config.session.secret;
    this.cookieName = config.session.cookieName;
    this.sameSite = config.session.sameSite;
    this.secure = config.session.secure;
  }

  /** 签名格式：<token>.<hmac-base64url> */
  sign(token: string): string {
    const mac = createHmac('sha256', this.secret).update(token).digest('base64url');
    return `${token}.${mac}`;
  }

  /** 恒定时间比较 HMAC，签名不匹配或格式非法返回 null */
  verify(signed: string | undefined): string | null {
    if (!signed) return null;
    const dot = signed.lastIndexOf('.');
    if (dot <= 0) return null;
    const token = signed.slice(0, dot);
    const provided = signed.slice(dot + 1);
    const expected = createHmac('sha256', this.secret).update(token).digest('base64url');
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return token;
  }

  read(request: CookieRequest): string | undefined {
    const header = request.headers?.cookie;
    if (!header) return undefined;
    for (const part of header.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      if (name !== this.cookieName) continue;
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  set(response: CookieResponse, token: string, expiresAt: Date): void {
    const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    const parts = [
      `${this.cookieName}=${encodeURIComponent(this.sign(token))}`,
      'Path=/',
      'HttpOnly',
      `SameSite=${this.sameSite}`,
      `Max-Age=${maxAge}`,
    ];
    if (this.secure) parts.push('Secure');
    response.setHeader?.('Set-Cookie', parts.join('; '));
  }

  clear(response: CookieResponse): void {
    const parts = [
      `${this.cookieName}=`,
      'Path=/',
      'HttpOnly',
      `SameSite=${this.sameSite}`,
      'Max-Age=0',
    ];
    if (this.secure) parts.push('Secure');
    response.setHeader?.('Set-Cookie', parts.join('; '));
  }
}
