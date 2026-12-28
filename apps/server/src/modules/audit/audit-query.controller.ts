import { Controller, Get, Query } from '@nestjs/common';
import type { ApiResponse, AuditLogListResult } from '@arkiv/shared';
import { SuperAdminOnly } from '../../common/auth/roles.decorator';
import { ok } from '../../common/responses/api-response';
import { AuditQueryService } from './audit-query.service';

/** 操作日志只读查询接口（T-12.3 / FR-62 / P07）：仅超管，不提供修改/删除路由 */
@Controller('audit')
@SuperAdminOnly()
export class AuditQueryController {
  constructor(private readonly service: AuditQueryService) {}

  @Get('logs')
  async list(@Query() query: unknown): Promise<ApiResponse<AuditLogListResult>> {
    return ok(await this.service.list(query));
  }
}
