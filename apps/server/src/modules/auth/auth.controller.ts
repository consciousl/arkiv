import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { ApiResponse, ChangePasswordResult, LoginResult, MeResult } from '@arkiv/shared';
import { AppError } from '../../common/errors/app-error';
import { resolveClientIp } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import { AuthenticatedRequest } from '../../common/session/auth.guard';
import { Public } from '../../common/session/public.decorator';
import { CookieResponse } from '../../common/session/signed-cookie.service';
import { AppConfigService } from '../../config/config.service';
import { AuthService } from './auth.service';

interface LoginHttpRequest {
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
}

/** 认证接口（T-3.2 / 附录 D） */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: AppConfigService,
  ) {}

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(
    @Body() body: unknown,
    @Req() request: LoginHttpRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<ApiResponse<LoginResult>> {
    const userAgentHeader = request.headers?.['user-agent'];
    const result = await this.authService.login(
      body,
      {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
        userAgent: Array.isArray(userAgentHeader) ? userAgentHeader.join(', ') : userAgentHeader,
      },
      response,
    );
    return ok(result);
  }

  /** 当前用户信息（T-3.4 / FR-02 / 附录 D） */
  @Get('me')
  me(@Req() request: AuthenticatedRequest): ApiResponse<MeResult> {
    const session = request.session;
    if (!session) {
      // 认证中间件已保证此处必有会话；防御性兜底
      throw AppError.unauthorized();
    }
    return ok(this.authService.me(session));
  }

  /** 修改自己的密码（T-3.6 / FR-06 / 附录 D） */
  @HttpCode(HttpStatus.OK)
  @Post('change-password')
  async changePassword(
    @Body() body: unknown,
    @Req() request: AuthenticatedRequest & LoginHttpRequest,
  ): Promise<ApiResponse<ChangePasswordResult>> {
    const session = request.session;
    const token = request.sessionToken;
    if (!session || !token) throw AppError.unauthorized();
    return ok(
      await this.authService.changePassword(body, session, token, {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
      }),
    );
  }

  /** 主动登出（T-3.3 / FR-03 / 附录 D） */
  @HttpCode(HttpStatus.OK)
  @Post('logout')
  async logout(
    @Req() request: AuthenticatedRequest & LoginHttpRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<ApiResponse<{ loggedOut: true }>> {
    const session = request.session;
    const token = request.sessionToken;
    if (!session || !token) {
      // 认证中间件已保证此处必有会话；防御性兜底，避免签发空 cookie
      return ok({ loggedOut: true });
    }
    return ok(
      await this.authService.logout(
        session,
        token,
        { ip: resolveClientIp(request, this.config.server.trustedProxies) },
        response,
      ),
    );
  }
}
