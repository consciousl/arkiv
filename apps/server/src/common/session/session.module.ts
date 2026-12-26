import { Global, Module } from '@nestjs/common';
import { SessionAuthService } from './session-auth.service';
import { SessionService } from './session.service';
import { SignedCookieService } from './signed-cookie.service';

/** 全局会话与签名 cookie 模块（T-2.3 / T-2.4）。 */
@Global()
@Module({
  providers: [SessionService, SignedCookieService, SessionAuthService],
  exports: [SessionService, SignedCookieService, SessionAuthService],
})
export class SessionModule {}
