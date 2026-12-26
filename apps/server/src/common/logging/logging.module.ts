import { Global, Module } from '@nestjs/common';
import { AppLoggerService } from './app-logger.service';

/** 全局结构化应用日志模块（T-2.2）。 */
@Global()
@Module({
  providers: [AppLoggerService],
  exports: [AppLoggerService],
})
export class LoggingModule {}
