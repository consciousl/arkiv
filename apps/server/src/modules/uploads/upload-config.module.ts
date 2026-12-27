import { Module } from '@nestjs/common';
import { SecurityModule } from '../../common/security/security.module';
import { DirectUploadController } from './direct-upload.controller';
import { DirectUploadService } from './direct-upload.service';
import { FileIdentityService } from './file-identity.service';
import { ResourcesService } from './resources.service';
import { UploadConfigController } from './upload-config.controller';
import { UploadConfigService } from './upload-config.service';

/** 上传模块（T-4.1～T-4.4）：配置下发、流式直传、摘要与资源元信息落库 */
@Module({
  imports: [SecurityModule],
  controllers: [UploadConfigController, DirectUploadController],
  providers: [UploadConfigService, DirectUploadService, FileIdentityService, ResourcesService],
  exports: [UploadConfigService, FileIdentityService, ResourcesService],
})
export class UploadConfigModule {}
