import { Controller, Get, Query } from '@nestjs/common';
import type { ApiResponse, ResourceListResult, ResourceUploaderItem } from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { ok } from '../../common/responses/api-response';
import { SessionIdentity } from '../../common/session/session.service';
import { ResourcesListService } from './resources-list.service';

/** 资源列表接口（T-8.1～T-8.3 / FR-20 / FR-21 / 附录 D）：登录后可查看全部资源，操作列按角色与归属计算 */
@Controller('resources')
export class ResourcesListController {
  constructor(private readonly service: ResourcesListService) {}

  @Get('uploaders')
  async uploaders(): Promise<ApiResponse<ResourceUploaderItem[]>> {
    return ok(await this.service.listUploaders());
  }

  @Get()
  async list(
    @Query() query: unknown,
    @CurrentSession() actor: SessionIdentity | undefined,
  ): Promise<ApiResponse<ResourceListResult>> {
    return ok(await this.service.list(query, actor));
  }
}
