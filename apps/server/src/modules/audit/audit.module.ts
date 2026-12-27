import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/** 全局操作日志写入能力，供各业务模块统一埋点（T-3.2 / FR-60） */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
