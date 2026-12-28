/**
 * 资源列表与检索 API 封装（T-8.1～T-8.5 / FR-20～FR-23 / 附录 D）
 */
import type { ResourceListQuery, ResourceListResult, ResourceUploaderItem } from '@arkiv/shared';
import { request } from './client';

export function toResourceListQueryString(query: ResourceListQuery): string {
  const params = new URLSearchParams({
    pageSize: String(query.pageSize),
  });
  if (query.page !== undefined) params.set('page', String(query.page));
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.category) params.set('category', query.category);
  if (query.uploaderId) params.set('uploaderId', query.uploaderId);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.keyword) params.set('keyword', query.keyword);
  if (query.sortBy) params.set('sortBy', query.sortBy);
  if (query.order) params.set('order', query.order);
  return params.toString();
}

export function listResources(query: ResourceListQuery): Promise<ResourceListResult> {
  return request<ResourceListResult>(`/api/resources?${toResourceListQueryString(query)}`);
}

export function listResourceUploaders(): Promise<ResourceUploaderItem[]> {
  return request<ResourceUploaderItem[]>('/api/resources/uploaders');
}
