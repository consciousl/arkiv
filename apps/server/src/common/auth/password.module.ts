import { Global, Module } from '@nestjs/common';
import { PasswordService } from './password.service';

/** 全局密码服务（T-3.1） */
@Global()
@Module({
  providers: [PasswordService],
  exports: [PasswordService],
})
export class PasswordModule {}
