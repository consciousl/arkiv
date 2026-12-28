import { Controller, Get, Headers, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';
import type { ApiResponse, ResourcePreviewInfo } from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { ok } from '../../common/responses/api-response';
import { SessionIdentity } from '../../common/session/session.service';
import { PreviewService } from './preview.service';

/** 预览鉴权与流式内容接口（T-9.1 / FR-38 / FR-41 / §6.2） */
@Controller('resources')
export class PreviewController {
  constructor(
    private readonly service: PreviewService,
    private readonly logger: AppLoggerService,
  ) {}

  @Get(':id/preview')
  async previewInfo(
    @Param('id') id: string,
    @CurrentSession() actor: SessionIdentity | undefined,
  ): Promise<ApiResponse<ResourcePreviewInfo>> {
    if (!actor) throw AppError.unauthorized();
    return ok(await this.service.getPreviewInfo(id, actor));
  }

  @Get(':id/content')
  async content(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.service.openContent(id, range);
    if ('kind' in result && result.kind === 'unsatisfiable') {
      res.status(416);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Range', `bytes */${result.size}`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.end();
      return;
    }
    res.status(result.status);
    res.setHeader('Content-Type', result.mime);
    res.setHeader('Content-Length', String(result.length));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(result.originalName)}`,
    );
    if (result.contentRange) res.setHeader('Content-Range', result.contentRange);
    try {
      await pipeline(result.stream, res);
    } catch (err) {
      if (res.headersSent) {
        this.logger.warn(
          { event: 'preview.stream_aborted', resourceId: id },
          'preview.stream_aborted',
        );
        res.destroy();
        return;
      }
      throw err;
    }
  }
}
