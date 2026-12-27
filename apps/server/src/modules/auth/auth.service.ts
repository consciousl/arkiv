import { AuditResult, UserStatus } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import type { LoginResult, MeResult } from '@arkiv/shared';
import { z } from 'zod';
import { PasswordService } from '../../common/auth/password.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { SessionIdentity, SessionMeta, SessionService } from '../../common/session/session.service';
import { CookieResponse, SignedCookieService } from '../../common/session/signed-cookie.service';
import { DatabaseService } from '../../database/database.service';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
});

/**
 * 账号密码登录（T-3.2 / FR-01 / FR-60 / §6.2 限流）：
 * - 账号不存在、已停用、密码错误统一返回「账号或密码错误」（ErrorCode.INVALID_CREDENTIALS）
 * - 账号不存在/停用时仍执行与真实哈希同成本的 bcrypt 比较，消除耗时侧信道
 * - 登录限流由 T-2.7 中间件按 IP 桶执行；本服务负责会话签发、cookie 与操作日志
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly database: DatabaseService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly cookies: SignedCookieService,
    private readonly audit: AuditService,
    private readonly logger: AppLoggerService,
  ) {}

  async login(input: unknown, meta: SessionMeta, response: CookieResponse): Promise<LoginResult> {
    const parsed = loginSchema.safeParse(input);
    if (!parsed.success) {
      throw AppError.badRequest('请输入有效的账号和密码');
    }
    const { username, password } = parsed.data;

    const user = await this.database.client.user.findUnique({ where: { username } });
    const active = user !== null && user.status === UserStatus.ACTIVE;
    const passwordOk = active
      ? await this.passwords.verify(password, user.passwordHash)
      : await this.passwords.verifyDummy(password);

    if (!active || !passwordOk) {
      this.audit.recordAsync({
        action: AUDIT_ACTIONS.LOGIN_FAIL,
        userId: user?.id ?? null,
        actor: username,
        ip: meta.ip,
        result: AuditResult.FAIL,
        detail: '账号或密码错误',
      });
      this.logger.info(
        { event: 'auth.login', result: 'fail', reason: 'invalid_credentials', ip: meta.ip },
        'auth.login',
      );
      // 不区分账号不存在、已停用与密码错误，提示与错误码完全一致
      throw AppError.invalidCredentials();
    }

    await this.database.client.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });
    const { token, expiresAt } = await this.sessions.create(user.id, meta);
    this.cookies.set(response, token, expiresAt);
    this.audit.recordAsync({
      action: AUDIT_ACTIONS.LOGIN_SUCCESS,
      userId: user.id,
      actor: user.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
    });
    this.logger.info(
      { event: 'auth.login', result: 'success', userId: user.id, ip: meta.ip },
      'auth.login',
    );

    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        mustChangePassword: user.mustChangePassword,
      },
    };
  }

  /**
   * 当前会话用户信息（T-3.4 / FR-02 / 附录 D）：
   * 角色与 mustChangePassword 来自 SessionService.validate 的实时查库结果，
   * 不信任前端状态，也不在响应中暴露密码哈希。
   */
  me(session: SessionIdentity): MeResult {
    return {
      user: {
        id: session.userId,
        username: session.username,
        role: session.role,
        mustChangePassword: session.mustChangePassword,
      },
    };
  }

  /** 主动登出：立即撤销 MySQL 会话并清 cookie（T-3.3 / FR-03 / FR-60） */
  async logout(
    session: SessionIdentity,
    token: string,
    meta: { ip?: string },
    response: CookieResponse,
  ): Promise<{ loggedOut: true }> {
    await this.sessions.revoke(token);
    this.cookies.clear(response);
    this.audit.recordAsync({
      action: AUDIT_ACTIONS.LOGOUT,
      userId: session.userId,
      actor: session.username,
      ip: meta.ip,
      result: AuditResult.SUCCESS,
    });
    this.logger.info({ event: 'auth.logout', userId: session.userId, ip: meta.ip }, 'auth.logout');
    return { loggedOut: true };
  }
}
