import { Module } from '@nestjs/common';
import { CsrfController } from './csrf.controller';
import { CsrfService } from './csrf.service';

/** 安全横切模块（T-2.6）：CSRF token 下发与校验服务 */
@Module({
  controllers: [CsrfController],
  providers: [CsrfService],
  exports: [CsrfService],
})
export class SecurityModule {}
