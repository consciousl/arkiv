/**
 * 认证相关 API 封装（T-3.4 / FR-02 / 附录 D）
 */
import type {
  ChangePasswordRequest,
  ChangePasswordResult,
  LoginRequest,
  LoginResult,
  MeResult,
} from '@arkiv/shared';
import { request } from './client';

/** GET /api/auth/me：获取当前会话用户与角色、改密标记 */
export function getMe(): Promise<MeResult> {
  return request<MeResult>('/api/auth/me');
}

/** POST /api/auth/login：账号密码登录（T-3.2） */
export function login(payload: LoginRequest): Promise<LoginResult> {
  return request<LoginResult>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** POST /api/auth/change-password：修改自己的密码（T-3.6） */
export function changePassword(payload: ChangePasswordRequest): Promise<ChangePasswordResult> {
  return request<ChangePasswordResult>('/api/auth/change-password', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** POST /api/auth/logout：撤销会话并清 cookie（T-3.3） */
export function logout(): Promise<{ loggedOut: true }> {
  return request<{ loggedOut: true }>('/api/auth/logout', { method: 'POST' });
}
