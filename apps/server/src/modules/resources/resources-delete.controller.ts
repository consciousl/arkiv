import { Body, Controller, Delete, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { ApiResponse } from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { AppError } from '../../common/errors/app-error';
import { resolveClientIp } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import type { SessionIdentity } from '../../common/session/session.service';
import { AppConfigService } from '../../config/config.service';
import {
  ResourcesDeleteService,
  type BatchDeleteResult,
  type ResourceDeleteResult,
} from './resources-delete.service';

/** 单条与批量资源删除接口（T-11.1 / T-11.3 / FR-54 / FR-55 / §3 P04/P05） */
@Controller('resources')
export class ResourcesDeleteController {
  constructor(
    private readonly service: ResourcesDeleteService,
    private readonly config: AppConfigService,
  ) {}

  /** 路由顺序：batch 必须先于 :id，避免被单条路由吞掉 */
  @Delete('batch')
  async removeBatch(
    @Body() body: unknown,
    @Req() request: Request,
    @CurrentSession() actor?: SessionIdentity,
  ): Promise<ApiResponse<BatchDeleteResult>> {
    if (!actor) throw AppError.unauthorized();
    return ok(
      await this.service.deleteBatch(
        body,
        actor,
        resolveClientIp(request, this.config.server.trustedProxies),
      ),
    );
  }

  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @Req() request: Request,
    @CurrentSession() actor?: SessionIdentity,
  ): Promise<ApiResponse<ResourceDeleteResult>> {
    if (!actor) throw AppError.unauthorized();
    return ok(
      await this.service.deleteOne(
        id,
        actor,
        resolveClientIp(request, this.config.server.trustedProxies),
      ),
    );
  }
}
