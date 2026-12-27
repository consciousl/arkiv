import { Module } from '@nestjs/common';
import { SecurityModule } from '../../common/security/security.module';
import { DirectUploadController } from './direct-upload.controller';
import { DirectUploadService } from './direct-upload.service';
import { UploadConfigController } from './upload-config.controller';
import { UploadConfigService } from './upload-config.service';

/** 上传模块（T-4.1～T-4.3）：配置下发与流式直传 */
@Module({
  imports: [SecurityModule],
  controllers: [UploadConfigController, DirectUploadController],
  providers: [UploadConfigService, DirectUploadService],
  exports: [UploadConfigService],
})
export class UploadConfigModule {}
