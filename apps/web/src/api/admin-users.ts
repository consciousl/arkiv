/**
 * 子管理员管理 API 封装（T-3.8 / FR-05 / 附录 D）
 */
import type {
  AdminUserItem,
  AdminUserListQuery,
  AdminUserListResult,
  CreateAdminUserResult,
  ResetPasswordResult,
} from '@arkiv/shared';
import { request } from './client';

function toQuery(query: AdminUserListQuery): string {
  const params = new URLSearchParams({
    page: String(query.page),
    pageSize: String(query.pageSize),
  });
  if (query.keyword) params.set('keyword', query.keyword);
  if (query.status) params.set('status', query.status);
  return params.toString();
}

export function listAdminUsers(query: AdminUserListQuery): Promise<AdminUserListResult> {
  return request<AdminUserListResult>(`/api/admin/users?${toQuery(query)}`);
}

export function createAdminUser(input: {
  username: string;
  initialPassword?: string;
}): Promise<CreateAdminUserResult> {
  return request<CreateAdminUserResult>('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateUserStatus(
  id: string,
  status: 'ACTIVE' | 'DISABLED',
): Promise<AdminUserItem> {
  return request<AdminUserItem>(`/api/admin/users/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}

export function resetUserPassword(id: string): Promise<ResetPasswordResult> {
  return request<ResetPasswordResult>(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
    method: 'POST',
  });
}
