import { Body, Controller, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import type { ApiResponse, UploadMergeResult } from '@arkiv/shared';
import type { Request } from 'express';
import { toActor } from '../../common/auth/ownership';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { resolveClientIp } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { AppConfigService } from '../../config/config.service';
import { UploadMergeService } from './upload-merge.service';

/** POST /api/uploads/:upload_id/merge（T-5.7 / T-5.8 / FR-83 / 附录 D）：校验、状态锁、流式拼接与事务落库 */
@Controller('uploads')
export class UploadMergeController {
  constructor(
    private readonly service: UploadMergeService,
    private readonly config: AppConfigService,
  ) {}

  @Post(':upload_id/merge')
  @HttpCode(HttpStatus.OK)
  async merge(
    @Req() request: Request,
    @Param('upload_id') uploadId: string,
    @Body() body: unknown,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<UploadMergeResult>> {
    if (!session) throw AppError.unauthorized();
    return ok(
      await this.service.handle(
        uploadId,
        body,
        toActor(session),
        resolveClientIp(request, this.config.server.trustedProxies),
        session.username,
      ),
    );
  }
}
