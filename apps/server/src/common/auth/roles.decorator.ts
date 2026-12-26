import { SetMetadata } from '@nestjs/common';
import { UserRole } from '@prisma/client';

/** 角色守卫元数据键（T-2.5 / §3 P01～P08） */
export const ROLES_KEY = 'arkiv:required_roles';

/** 声明允许访问该接口的角色；未标注表示所有已认证角色均可访问 */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);

/** 仅超级管理员可访问（P05 / P06 / P07） */
export const SuperAdminOnly = () => Roles(UserRole.SUPER_ADMIN);
