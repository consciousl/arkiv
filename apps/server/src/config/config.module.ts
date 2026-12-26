import { Global, Module } from '@nestjs/common';
import { AppConfigService } from './config.service';

/** 全局配置模块（T-1.3）：业务/数据访问层统一注入 AppConfigService。 */
@Global()
@Module({
  providers: [AppConfigService],
  exports: [AppConfigService],
})
export class ConfigModule {}
