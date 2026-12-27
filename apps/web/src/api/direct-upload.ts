/**
 * POST /api/uploads/direct（T-4.6 / T-4.7 / FR-11 / FR-13 / FR-15）
 *
 * 使用 XHR 上传以便获得真实上传进度（fetch 在浏览器端无法读取请求体进度）；
 * 会话 cookie 携带由浏览器同源自动完成，CSRF token 复用统一请求封装的缓存与刷新机制。
 */
import {
  ERROR_MESSAGES,
  ErrorCode,
  type ApiResponse,
  type DirectUploadResult,
} from '@arkiv/shared';
import { ApiError, getCsrfToken, redirectToLogin } from './client';

function parseResponse(xhr: XMLHttpRequest): ApiResponse<DirectUploadResult> | null {
  try {
    return JSON.parse(xhr.responseText) as ApiResponse<DirectUploadResult>;
  } catch {
    return null;
  }
}

interface SendOptions {
  form: FormData;
  csrfToken: string;
  onProgress?: (percent: number) => void;
}

function sendDirectUpload({
  form,
  csrfToken,
  onProgress,
}: SendOptions): Promise<DirectUploadResult> {
  return new Promise<DirectUploadResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/uploads/direct', true);
    xhr.withCredentials = true;
    if (csrfToken) xhr.setRequestHeader('X-CSRF-Token', csrfToken);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress?.(Math.min(99, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      const payload = parseResponse(xhr);
      if (xhr.status === ErrorCode.UNAUTHORIZED) {
        redirectToLogin();
        reject(
          new ApiError(
            payload?.code ?? ErrorCode.UNAUTHORIZED,
            payload?.message || ERROR_MESSAGES[ErrorCode.UNAUTHORIZED],
            xhr.status,
          ),
        );
        return;
      }
      if (xhr.status !== 200 || !payload || payload.code !== ErrorCode.SUCCESS || !payload.data) {
        reject(
          new ApiError(
            payload?.code ?? xhr.status,
            payload?.message || ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR],
            xhr.status,
          ),
        );
        return;
      }
      onProgress?.(100);
      resolve(payload.data);
    };
    xhr.onerror = () =>
      reject(new ApiError(ErrorCode.NETWORK_ERROR, ERROR_MESSAGES[ErrorCode.NETWORK_ERROR], 0));
    xhr.onabort = () =>
      reject(new ApiError(ErrorCode.NETWORK_ERROR, '上传已中断，请点击「重试」', 0));
    xhr.send(form);
  });
}

export async function uploadDirectFile(
  file: File,
  remark = '',
  onProgress?: (percent: number) => void,
): Promise<DirectUploadResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('lastModified', String(file.lastModified));
  const trimmed = remark.trim();
  if (trimmed) form.append('remark', trimmed);

  const csrfToken = await getCsrfToken();
  try {
    return await sendDirectUpload({ form, csrfToken, onProgress });
  } catch (err) {
    // 与 client.ts 一致：CSRF token 过期时刷新一次并重试，避免用户手工刷新页面
    if (err instanceof ApiError && err.status === 403 && err.message.includes('CSRF')) {
      const refreshed = await getCsrfToken(true);
      return sendDirectUpload({ form, csrfToken: refreshed, onProgress });
    }
    throw err;
  }
}
