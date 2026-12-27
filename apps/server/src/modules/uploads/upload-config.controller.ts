import { Controller, Get } from '@nestjs/common';
import type { ApiResponse, UploadConfigResult } from '@arkiv/shared';
import { ok } from '../../common/responses/api-response';
import { UploadConfigService } from './upload-config.service';

/** GET /api/uploads/config（T-4.1 / 附录 D）：受认证保护，供前端同源生成 accept 与提示 */
@Controller('uploads')
export class UploadConfigController {
  constructor(private readonly service: UploadConfigService) {}

  @Get('config')
  getConfig(): ApiResponse<UploadConfigResult> {
    return ok(this.service.getConfig());
  }
}
