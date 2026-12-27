import { Module } from '@nestjs/common';
import { SecurityModule } from '../../common/security/security.module';
import { UploadCancelController } from './upload-cancel.controller';
import { UploadCancelService } from './upload-cancel.service';
import { DirectUploadController } from './direct-upload.controller';
import { UploadChunkController } from './upload-chunk.controller';
import { UploadChunkService } from './upload-chunk.service';
import { DirectUploadService } from './direct-upload.service';
import { FileIdentityService } from './file-identity.service';
import { ResourcesService } from './resources.service';
import { UploadConfigController } from './upload-config.controller';
import { UploadConfigService } from './upload-config.service';
import { UploadInitController } from './upload-init.controller';
import { UploadInitService } from './upload-init.service';
import { UploadMergeController } from './upload-merge.controller';
import { UploadExpireSweepService } from './upload-expire-sweep.service';
import { UploadMergeRecoveryService } from './upload-merge-recovery.service';
import { UploadMergeService } from './upload-merge.service';
import { UploadProgressController } from './upload-progress.controller';
import { UploadProgressService } from './upload-progress.service';
import { UploadTaskChunkSync } from './upload-task-chunks';
import { UploadTempPaths } from './upload-temp-paths';

/** 上传模块（T-4.1～T-4.4 / T-5.2～T-5.9）：配置下发、直传、分片初始化、进度、分片接收、合并与取消 */
@Module({
  imports: [SecurityModule],
  controllers: [
    UploadConfigController,
    DirectUploadController,
    UploadInitController,
    UploadProgressController,
    UploadChunkController,
    UploadMergeController,
    UploadCancelController,
  ],
  providers: [
    UploadConfigService,
    DirectUploadService,
    FileIdentityService,
    ResourcesService,
    UploadInitService,
    UploadTempPaths,
    UploadTaskChunkSync,
    UploadProgressService,
    UploadChunkService,
    UploadMergeService,
    UploadMergeRecoveryService,
    UploadExpireSweepService,
    UploadCancelService,
  ],
  exports: [
    UploadConfigService,
    FileIdentityService,
    ResourcesService,
    UploadInitService,
    UploadTempPaths,
    UploadTaskChunkSync,
    UploadProgressService,
    UploadChunkService,
    UploadMergeService,
    UploadCancelService,
  ],
})
export class UploadConfigModule {}
