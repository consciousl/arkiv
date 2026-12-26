import { Module } from '@nestjs/common';
import { DatabaseProbe } from './database-probe';

/** 数据访问层模块（T-1.3）：向业务模块提供数据库探测能力。 */
@Module({
  providers: [DatabaseProbe],
  exports: [DatabaseProbe],
})
export class DatabaseModule {}
