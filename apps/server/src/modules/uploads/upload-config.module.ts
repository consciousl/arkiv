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

/** 上传模块（T-4.1～T-4.4 / T-5.2）：配置下发、流式直传、分片初始化与资源元信息落库 */
@Module({
  imports: [SecurityModule],
  controllers: [UploadConfigController, DirectUploadController, UploadInitController],
  providers: [
    UploadConfigService,
    DirectUploadService,
    FileIdentityService,
    ResourcesService,
    UploadInitService,
  ],
  exports: [UploadConfigService, FileIdentityService, ResourcesService, UploadInitService],
})
export class UploadConfigModule {}
