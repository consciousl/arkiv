/**
 * 资源删除 API 封装（T-11.1 / T-11.3 / T-11.4 / FR-54 / FR-55）
 * - 单条与批量删除均走服务端鉴权、CSRF 与归属校验
 * - 批量删除返回逐条结果，供前端展示部分成功/部分拒绝的具体原因
 */
import { request } from './client';

export interface ResourceDeleteResult {
  id: string;
  originalName: string;
  deleted: boolean;
  fileDeleted: boolean;
}

export type BatchDeleteItemStatus = 'deleted' | 'forbidden' | 'not_found' | 'failed';

export interface BatchDeleteItemResult {
  id: string;
  originalName: string;
  status: BatchDeleteItemStatus;
  message: string;
  deleted: boolean;
  fileDeleted: boolean;
}

export interface BatchDeleteResult {
  total: number;
  succeeded: number;
  failed: number;
  items: BatchDeleteItemResult[];
}

export function deleteResource(id: string): Promise<ResourceDeleteResult> {
  return request<ResourceDeleteResult>(`/api/resources/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function batchDeleteResources(ids: string[]): Promise<BatchDeleteResult> {
  return request<BatchDeleteResult>('/api/resources/batch', {
    method: 'DELETE',
    body: JSON.stringify({ ids }),
  });
}
