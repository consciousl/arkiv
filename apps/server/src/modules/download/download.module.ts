import { Module } from '@nestjs/common';
import { DownloadAuditService } from './download-audit.service';
import { DownloadController } from './download.controller';
import { DownloadService } from './download.service';

/** 源文件下载模块（T-10.1～T-10.5 / FR-40～FR-44） */
@Module({
  controllers: [DownloadController],
  providers: [DownloadService, DownloadAuditService],
  exports: [DownloadService],
})
export class DownloadModule {}
