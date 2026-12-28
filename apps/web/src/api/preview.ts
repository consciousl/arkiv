/**
 * 预览 API 封装（T-9.1 / T-9.2 / FR-38 / FR-41）
 * - 元信息经 /api/resources/:id/preview 鉴权获取
 * - 内容统一走 /api/resources/:id/content 鉴权流式接口，不暴露静态存储 URL
 */
import type { ResourcePreviewInfo } from '@arkiv/shared';
import { request } from './client';

export function getPreviewInfo(id: string): Promise<ResourcePreviewInfo> {
  return request<ResourcePreviewInfo>(`/api/resources/${encodeURIComponent(id)}/preview`);
}

export function resourceContentUrl(id: string): string {
  return `/api/resources/${encodeURIComponent(id)}/content`;
}

/** 预览页与列表页统一下载入（T-9.8 / T-10.1） */
export function resourceDownloadUrl(id: string): string {
  return `/api/resources/${encodeURIComponent(id)}/download`;
}
