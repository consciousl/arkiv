import { Module } from '@nestjs/common';
import { CsrfController } from './csrf.controller';
import { CsrfService } from './csrf.service';
import { FileSafetyService } from './file-safety';

/** 安全横切模块（T-2.6 / T-2.9）：CSRF 与文件安全校验 */
@Module({
  controllers: [CsrfController],
  providers: [CsrfService, FileSafetyService],
  exports: [CsrfService, FileSafetyService],
})
export class SecurityModule {}
