import { Controller, Delete, Param } from '@nestjs/common';
import type { ApiResponse } from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { ResourcesDeleteService, type ResourceDeleteResult } from './resources-delete.service';

/** 单条资源删除接口（T-11.1 / FR-54 / §3 P04/P05） */
@Controller('resources')
export class ResourcesDeleteController {
  constructor(private readonly service: ResourcesDeleteService) {}

  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @CurrentSession() actor?: SessionIdentity,
  ): Promise<ApiResponse<ResourceDeleteResult>> {
    if (!actor) throw AppError.unauthorized();
    return ok(await this.service.deleteOne(id, actor));
  }
}
