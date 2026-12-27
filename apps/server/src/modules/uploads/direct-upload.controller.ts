import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { ApiResponse, DirectUploadResult } from '@arkiv/shared';
import type { Request } from 'express';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { DirectUploadService } from './direct-upload.service';

/** POST /api/uploads/direct（T-4.3 / 附录 D）：流式 multipart 直传 */
@Controller('uploads')
export class DirectUploadController {
  constructor(private readonly service: DirectUploadService) {}

  @Post('direct')
  @HttpCode(HttpStatus.OK)
  async upload(
    @Req() request: Request,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<DirectUploadResult>> {
    if (!session) throw AppError.unauthorized();
    const payload = await this.service.handle(request, session.userId);
    return ok({
      originalName: payload.originalName,
      extension: payload.extension,
      mime: payload.mime,
      size: payload.size,
      sha256: payload.sha256,
      storedName: payload.storedName,
      remark: payload.remark,
    });
  }
}
