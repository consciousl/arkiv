import { Controller, Get, Headers, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { contentDispositionAttachment, DownloadService } from './download.service';

/** 鉴权下载接口（T-10.1 / T-10.2 / FR-40 / FR-41 / FR-44 / FR-38） */
@Controller('resources')
export class DownloadController {
  constructor(
    private readonly service: DownloadService,
    private readonly logger: AppLoggerService,
  ) {}

  @Get(':id/download')
  async download(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Headers('if-range') ifRange: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.service.openDownload(id, range, ifRange);
    if (result.kind === 'unsatisfiable') {
      res.status(416);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Range', `bytes */${result.size}`);
      res.setHeader('ETag', result.etag);
      res.setHeader('Cache-Control', 'private, no-store');
      res.end();
      return;
    }
    res.status(result.status);
    res.setHeader('Content-Type', result.mime);
    res.setHeader('Content-Length', String(result.length));
    res.setHeader('Content-Disposition', contentDispositionAttachment(result.originalName));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('ETag', result.etag);
    if (result.contentRange) res.setHeader('Content-Range', result.contentRange);
    try {
      await pipeline(result.stream, res);
    } catch (err) {
      if (res.headersSent) {
        this.logger.warn(
          { event: 'download.stream_aborted', resourceId: id },
          'download.stream_aborted',
        );
        res.destroy();
        return;
      }
      throw err;
    }
  }
}
