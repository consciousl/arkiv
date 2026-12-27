import { Controller, HttpCode, HttpStatus, Post, Param, Query, Req } from '@nestjs/common';
import type { ApiResponse, UploadChunkResult } from '@arkiv/shared';
import type { Request } from 'express';
import { toActor } from '../../common/auth/ownership';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { UploadChunkService } from './upload-chunk.service';

/** POST /api/uploads/:upload_id/chunks（T-5.5 / FR-81 / 附录 D）：流式接收单个分片 */
@Controller('uploads')
export class UploadChunkController {
  constructor(private readonly service: UploadChunkService) {}

  @Post(':upload_id/chunks')
  @HttpCode(HttpStatus.OK)
  async uploadChunk(
    @Req() request: Request,
    @Param('upload_id') uploadId: string,
    @Query('index') index: string | undefined,
    @Query('hash') hash: string | undefined,
    @CurrentSession() session?: SessionIdentity,
  ): Promise<ApiResponse<UploadChunkResult>> {
    if (!session) throw AppError.unauthorized();
    return ok(await this.service.handle(request, uploadId, index, hash, toActor(session)));
  }
}
