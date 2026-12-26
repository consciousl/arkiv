import { Global, Module } from '@nestjs/common';
import { SessionService } from './session.service';

/** 全局会话服务模块（T-2.3）：会话状态落 MySQL，进程重启仍有效。 */
@Global()
@Module({
  providers: [SessionService],
  exports: [SessionService],
})
export class SessionModule {}
