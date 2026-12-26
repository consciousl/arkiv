import { Global, Module } from '@nestjs/common';
import { DatabaseProbe } from './database-probe';
import { DatabaseService } from './database.service';
import { TransactionRunner } from './transaction.util';

/** 数据访问层模块（T-1.3 / T-1.8）：全局提供数据库探测、连接与事务工具。 */
@Global()
@Module({
  providers: [DatabaseProbe, DatabaseService, TransactionRunner],
  exports: [DatabaseProbe, DatabaseService, TransactionRunner],
})
export class DatabaseModule {}
