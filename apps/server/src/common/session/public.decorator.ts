import { SetMetadata } from '@nestjs/common';

/** 标记为公开接口，绕过全局认证守卫（T-2.4）：仅用于 /health 与登录入口 */
export const IS_PUBLIC_KEY = 'arkiv:isPublic';
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);
