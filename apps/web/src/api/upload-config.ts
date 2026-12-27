/**
 * GET /api/uploads/config（T-4.1 / FR-10 / FR-70）
 * 后端配置中心是扩展名白名单与上传约束的唯一来源，前端 accept 与提示文案同源生成。
 */
import {
  ERROR_MESSAGES,
  ErrorCode,
  isUploadConfigResult,
  type UploadConfigResult,
} from '@arkiv/shared';
import { ApiError, request } from './client';

export async function getUploadConfig(): Promise<UploadConfigResult> {
  const data = await request<unknown>('/api/uploads/config');
  if (!isUploadConfigResult(data)) {
    throw new ApiError(ErrorCode.INVALID_RESPONSE, ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE], 200);
  }
  return data;
}
