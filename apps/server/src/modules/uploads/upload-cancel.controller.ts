import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import type { ApiResponse, UploadCancelResult } from '@arkiv/shared';
import { toActor } from '../../common/auth/ownership';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { UploadCancelService } from './upload-cancel.service';

/** POST /api/uploads/:upload_id/cancel（T-5.9 / §5.5 / 附录 D）：取消上传任务并清理临时分片 */
@Controller('uploads')
export class UploadCancelController {
  constructor(private readonly service: UploadCancelService) {}

  @Post(':upload_id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Param('upload_id') uploadId: string,
    @Body() body: unknown,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<UploadCancelResult>> {
    if (!session) throw AppError.unauthorized();
    return ok(await this.service.handle(uploadId, body, toActor(session)));
  }
}
