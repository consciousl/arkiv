import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthenticatedRequest } from '../session/auth.guard';
import { SessionIdentity } from '../session/session.service';

/** 注入当前已认证会话身份（T-2.5） */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): SessionIdentity | undefined => {
    if (context.getType<string>() !== 'http') return undefined;
    return context.switchToHttp().getRequest<AuthenticatedRequest>().session;
  },
);
