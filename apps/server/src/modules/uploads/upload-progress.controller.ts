import { Controller, Get, Param } from '@nestjs/common';
import type { ApiResponse, UploadProgressResult } from '@arkiv/shared';
import { toActor } from '../../common/auth/ownership';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { UploadProgressService } from './upload-progress.service';

/** GET /api/uploads/:upload_id/progress（T-5.3 / FR-82 / 附录 D）：查询分片上传进度 */
@Controller('uploads')
export class UploadProgressController {
  constructor(private readonly service: UploadProgressService) {}

  @Get(':upload_id/progress')
  async progress(
    @Param('upload_id') uploadId: string,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<UploadProgressResult>> {
    if (!session) throw AppError.unauthorized();
    return ok(await this.service.getProgress(uploadId, toActor(session)));
  }
}
