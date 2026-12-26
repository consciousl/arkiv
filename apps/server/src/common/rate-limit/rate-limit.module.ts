import { Global, Module } from '@nestjs/common';
import { RateLimitService } from './rate-limit.service';

/** 全局限流模块（T-2.7） */
@Global()
@Module({
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}
