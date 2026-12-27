import { Module } from '@nestjs/common';
import { SecurityModule } from '../../common/security/security.module';
import { DirectUploadController } from './direct-upload.controller';
import { DirectUploadService } from './direct-upload.service';
import { FileIdentityService } from './file-identity.service';
import { ResourcesService } from './resources.service';
import { UploadConfigController } from './upload-config.controller';
import { UploadConfigService } from './upload-config.service';
import { UploadInitController } from './upload-init.controller';
import { UploadInitService } from './upload-init.service';
import { UploadProgressController } from './upload-progress.controller';
import { UploadProgressService } from './upload-progress.service';
import { UploadTaskChunkSync } from './upload-task-chunks';
import { UploadTempPaths } from './upload-temp-paths';

/** 上传模块（T-4.1～T-4.4 / T-5.2～T-5.3）：配置下发、直传、分片初始化与进度查询 */
@Module({
  imports: [SecurityModule],
  controllers: [
    UploadConfigController,
    DirectUploadController,
    UploadInitController,
    UploadProgressController,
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
  ],
  exports: [
    UploadConfigService,
    FileIdentityService,
    ResourcesService,
    UploadInitService,
    UploadTempPaths,
    UploadTaskChunkSync,
    UploadProgressService,
  ],
})
export class UploadConfigModule {}
