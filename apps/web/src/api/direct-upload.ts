/**
 * POST /api/uploads/direct（T-4.6 / FR-11 / FR-15）
 * 直传链路：FormData 携带 file、lastModified 与可选备注，CSRF 与会话 cookie 由 request 统一处理。
 */
import type { DirectUploadResult } from '@arkiv/shared';
import { request } from './client';

export async function uploadDirectFile(file: File, remark = ''): Promise<DirectUploadResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('lastModified', String(file.lastModified));
  const trimmed = remark.trim();
  if (trimmed) form.append('remark', trimmed);
  return request<DirectUploadResult>('/api/uploads/direct', {
    method: 'POST',
    body: form,
  });
}
