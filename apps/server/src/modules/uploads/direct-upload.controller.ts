import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { formatBytes, type ApiResponse, type DirectUploadResult } from '@arkiv/shared';
import type { Request } from 'express';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { DirectUploadService } from './direct-upload.service';
import { ResourcesService } from './resources.service';

/** POST /api/uploads/direct（T-4.3 / T-4.4 / T-4.8 / 附录 D）：流式 multipart 直传、落库并写操作日志 */
@Controller('uploads')
export class DirectUploadController {
  constructor(
    private readonly service: DirectUploadService,
    private readonly resources: ResourcesService,
    private readonly audit: AuditService,
  ) {}

  @Post('direct')
  @HttpCode(HttpStatus.OK)
  async upload(
    @Req() request: Request,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<DirectUploadResult>> {
    if (!session) throw AppError.unauthorized();
    const payload = await this.service.handle(request, session.userId);
    const result = await this.resources.createFromDirectUpload(payload, session.userId);
    await this.audit.record({
      action: AUDIT_ACTIONS.UPLOAD_COMPLETE,
      userId: session.userId,
      resourceName: result.originalName,
      ip: request.ip,
      result: 'SUCCESS',
      detail: `上传完成（${formatBytes(result.size)}${result.instantUpload ? '，秒传' : ''}）`,
    });
    return ok(result);
  }
}
