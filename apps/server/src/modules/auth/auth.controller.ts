import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { ApiResponse, LoginResult } from '@arkiv/shared';
import { clientIpOf } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import { Public } from '../../common/session/public.decorator';
import { CookieResponse } from '../../common/session/signed-cookie.service';
import { AuthService } from './auth.service';

interface LoginHttpRequest {
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | undefined>;
}

/** 认证接口（T-3.2 / 附录 D） */
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(
    @Body() body: unknown,
    @Req() request: LoginHttpRequest,
    @Res({ passthrough: true }) response: CookieResponse,
  ): Promise<ApiResponse<LoginResult>> {
    const result = await this.authService.login(
      body,
      {
        ip: clientIpOf(request.socket),
        userAgent: request.headers?.['user-agent'],
      },
      response,
    );
    return ok(result);
  }
}
