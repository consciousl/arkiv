import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import type { ApiResponse, UploadInitResult } from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { UploadInitService } from './upload-init.service';

/** POST /api/uploads/init（T-5.2 / FR-80 / FR-82 / 附录 D）：分片任务初始化与续传查询 */
@Controller('uploads')
export class UploadInitController {
  constructor(private readonly service: UploadInitService) {}

  @Post('init')
  @HttpCode(HttpStatus.OK)
  async init(
    @Body() body: unknown,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<UploadInitResult>> {
    if (!session) throw AppError.unauthorized();
    return ok(await this.service.init(body, session.userId));
  }
}
