import { Controller, Get, Headers, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { resolveClientIp } from '../../common/request-ip';
import type { SessionIdentity } from '../../common/session/session.service';
import { AppConfigService } from '../../config/config.service';
import { DownloadAuditService } from './download-audit.service';
import {
  contentDispositionAttachment,
  DownloadLookupError,
  DownloadService,
} from './download.service';

/** 鉴权下载接口（T-10.1～T-10.4 / FR-40 / FR-41 / FR-43 / FR-44 / FR-38） */
@Controller('resources')
export class DownloadController {
  constructor(
    private readonly service: DownloadService,
    private readonly downloadAudit: DownloadAuditService,
    private readonly logger: AppLoggerService,
    private readonly config: AppConfigService,
  ) {}

  @Get(':id/download')
  async download(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Headers('if-range') ifRange: string | undefined,
    @Req() request: Request,
    @Res() res: Response,
    @CurrentSession() actor?: SessionIdentity,
  ): Promise<void> {
    if (!actor) throw AppError.unauthorized();
    const auditActor = {
      userId: actor.userId,
      username: actor.username,
      ip: resolveClientIp(request, this.config.server.trustedProxies),
    };
    try {
      const result = await this.service.openDownload(id, range, ifRange);
      if (result.kind === 'unsatisfiable') {
        await this.downloadAudit.recordFailure({
          resourceId: id,
          resourceName: '',
          actor: auditActor,
          range: Boolean(range),
          detail: '下载失败（Range 越界 416）',
        });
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
          await this.downloadAudit.recordFailure({
            resourceId: id,
            resourceName: result.originalName,
            actor: auditActor,
            range: Boolean(range),
            detail: '下载失败（传输中断）',
          });
          res.destroy();
          return;
        }
        throw err;
      }
      await this.downloadAudit.recordSuccess({
        resourceId: id,
        resourceName: result.originalName,
        actor: auditActor,
        range: Boolean(range),
      });
    } catch (err) {
      const appError = err instanceof DownloadLookupError ? err.appError : err;
      const resourceName = err instanceof DownloadLookupError ? err.resourceName : '';
      const code = appError instanceof AppError ? appError.code : 500;
      await this.downloadAudit.recordFailure({
        resourceId: id,
        resourceName,
        actor: auditActor,
        range: Boolean(range),
        detail: `下载失败（code=${code}）`,
      });
      throw appError;
    }
  }
}
