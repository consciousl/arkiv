import { Module } from '@nestjs/common';
import { SecurityModule } from '../../common/security/security.module';
import { UploadConfigController } from './upload-config.controller';
import { UploadConfigService } from './upload-config.service';

/** 上传配置模块（T-4.1）：阶段 4/5 上传相关能力的入口 */
@Module({
  imports: [SecurityModule],
  controllers: [UploadConfigController],
  providers: [UploadConfigService],
  exports: [UploadConfigService],
})
export class UploadConfigModule {}
