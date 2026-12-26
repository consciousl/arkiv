import { Controller, Get, Res } from '@nestjs/common';
import type { ApiResponse } from '@arkiv/shared';
import { ok } from '../responses/api-response';
import { Public } from '../session/public.decorator';
import { CsrfService, CsrfResponseLike } from './csrf.service';

/** 下发 CSRF token（GET 公开接口，供前端在变更类请求前获取） */
@Controller('auth')
export class CsrfController {
  constructor(private readonly csrf: CsrfService) {}

  @Public()
  @Get('csrf')
  issue(
    @Res({ passthrough: true }) response: CsrfResponseLike,
  ): ApiResponse<{ csrfToken: string }> {
    return ok({ csrfToken: this.csrf.issue(response) });
  }
}
