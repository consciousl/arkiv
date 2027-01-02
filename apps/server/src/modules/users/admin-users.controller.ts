import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type {
  AdminUserItem,
  AdminUserListResult,
  ApiResponse,
  CreateAdminUserResult,
  DeleteAdminUserResult,
  ResetPasswordResult,
} from '@arkiv/shared';
import { CurrentSession } from '../../common/auth/current-session.decorator';
import { SuperAdminOnly } from '../../common/auth/roles.decorator';
import { resolveClientIp } from '../../common/request-ip';
import { ok } from '../../common/responses/api-response';
import { SessionIdentity } from '../../common/session/session.service';
import { AppConfigService } from '../../config/config.service';
import { AdminUsersService } from './admin-users.service';

interface AdminHttpRequest {
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
}

/** 子管理员管理接口（T-3.7 / FR-05 / P06 / 附录 D）：仅超级管理员可访问 */
@SuperAdminOnly()
@Controller('admin/users')
export class AdminUsersController {
  constructor(
    private readonly service: AdminUsersService,
    private readonly config: AppConfigService,
  ) {}

  @Get()
  async list(@Query() query: unknown): Promise<ApiResponse<AdminUserListResult>> {
    return ok(await this.service.list(query));
  }

  @HttpCode(HttpStatus.CREATED)
  @Post()
  async create(
    @Body() body: unknown,
    @CurrentSession() actor: SessionIdentity | undefined,
    @Req() request: AdminHttpRequest,
  ): Promise<ApiResponse<CreateAdminUserResult>> {
    return ok(
      await this.service.create(body, actor, {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
      }),
    );
  }

  @Patch(':id/status')
  async updateStatus(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentSession() actor: SessionIdentity | undefined,
    @Req() request: AdminHttpRequest,
  ): Promise<ApiResponse<AdminUserItem>> {
    return ok(
      await this.service.updateStatus(id, body, actor, {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
      }),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post(':id/reset-password')
  async resetPassword(
    @Param('id') id: string,
    @CurrentSession() actor: SessionIdentity | undefined,
    @Req() request: AdminHttpRequest,
  ): Promise<ApiResponse<ResetPasswordResult>> {
    return ok(
      await this.service.resetPassword(id, actor, {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
      }),
    );
  }

  /** 超管删除子管理员；目标有资源/上传任务时须带 `?force=true` 二次确认（FR-05 / v1.1） */
  @Delete(':id')
  async remove(
    @Param('id') id: string,
    @Query() query: unknown,
    @CurrentSession() actor: SessionIdentity | undefined,
    @Req() request: AdminHttpRequest,
  ): Promise<ApiResponse<DeleteAdminUserResult>> {
    return ok(
      await this.service.deleteUser(id, query, actor, {
        ip: resolveClientIp(request, this.config.server.trustedProxies),
      }),
    );
  }
}
