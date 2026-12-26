import { Injectable } from '@nestjs/common';
import type { HealthStatus } from '@arkiv/shared';
import { probeDatabase } from '../../database/database-probe';

@Injectable()
export class HealthService {
  async check(): Promise<HealthStatus> {
    // 业务模块只调用数据访问层，不直接写 SQL / 操作 fs（§6.4 分层）
    return { app: 'ok', db: await probeDatabase() };
  }
}
