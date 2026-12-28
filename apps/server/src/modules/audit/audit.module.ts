import { Global, Module } from '@nestjs/common';
import { AuditQueryController } from './audit-query.controller';
import { AuditQueryService } from './audit-query.service';
import { AuditService } from './audit.service';

/** 全局操作日志写入与超管只读查询（T-3.2 / T-12.1 / T-12.3 / FR-60 / FR-62） */
@Global()
@Module({
  controllers: [AuditQueryController],
  providers: [AuditService, AuditQueryService],
  exports: [AuditService],
})
export class AuditModule {}
