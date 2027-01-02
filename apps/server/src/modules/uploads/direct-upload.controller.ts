import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { formatBytes, type ApiResponse, type DirectUploadResult } from '@arkiv/shared';
import type { Request } from 'express';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { resolveClientIp } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { AppConfigService } from '../../config/config.service';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { DirectUploadService } from './direct-upload.service';
import { ResourcesService } from './resources.service';

/** POST /api/uploads/direct（T-4.3 / T-4.4 / T-4.8 / T-4.9 / 附录 D）：流式直传、落库、写日志与失败清理 */
@Controller('uploads')
export class DirectUploadController {
  constructor(
    private readonly service: DirectUploadService,
    private readonly resources: ResourcesService,
    private readonly audit: AuditService,
    private readonly config: AppConfigService,
  ) {}

  @Post('direct')
  @HttpCode(HttpStatus.OK)
  async upload(
    @Req() request: Request,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<DirectUploadResult>> {
    if (!session) throw AppError.unauthorized();
    const payload = await this.service.handle(request, session.userId);
    try {
      const result = await this.resources.createFromDirectUpload(payload, session.userId);
      await this.audit.record({
        action: AUDIT_ACTIONS.UPLOAD_COMPLETE,
        userId: session.userId,
        actor: session.username,
        resourceName: result.originalName,
        ip: resolveClientIp(request, this.config.server.trustedProxies),
        result: 'SUCCESS',
        detail: `上传完成（${formatBytes(result.size)}${result.instantUpload ? '，秒传' : ''}）`,
      });
      return ok(result);
    } catch (err) {
      // 兜底清理：即使落库或审计后的任意环节异常，也不允许留下「有文件无记录」
      await this.resources.cleanupFailedUpload(payload.relativePath);
      throw err;
    }
  }
}
