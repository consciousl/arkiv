/** 操作日志只读查询 API（T-12.3 / T-12.4 / FR-62） */
import type { AuditLogListResult } from '@arkiv/shared';
import { request } from './client';

export interface AuditLogQuery {
  page?: number;
  pageSize?: number;
  from?: string;
  to?: string;
  actor?: string;
  action?: string;
  result?: 'SUCCESS' | 'FAIL';
}

export function queryAuditLogs(params: AuditLogQuery = {}): Promise<AuditLogListResult> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return request<AuditLogListResult>(`/api/audit/logs${qs ? `?${qs}` : ''}`);
}
