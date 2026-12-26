/**
 * 统一请求封装（T-0.5 / FR-02 / §6.6）
 * - 所有请求携带 httpOnly cookie（credentials: 'include'）
 * - 统一响应体解析与中文错误提示；不向界面暴露堆栈、SQL 或磁盘路径
 * - 401 自动跳登录页（前端路由守卫与真实会话状态由 T-3.4 接入）
 * 响应体结构以 T-2.1 的统一响应体为准，届时如有差异需同步本文件与共享 DTO。
 */

export const LOGIN_PATH = '/login';

export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

export class ApiError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function redirectToLogin(): void {
  const location = globalThis.location;
  if (!location) return;
  const current = `${location.pathname}${location.search}`;
  const target = current.startsWith(LOGIN_PATH)
    ? LOGIN_PATH
    : `${LOGIN_PATH}?redirect=${encodeURIComponent(current)}`;
  location.assign(target);
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers, credentials: 'include' });
  } catch {
    throw new ApiError(-1, '网络连接失败，请检查网络后重试', 0);
  }

  if (response.status === 401) {
    redirectToLogin();
    throw new ApiError(401, '登录已失效，请重新登录', 401);
  }

  let payload: ApiResponse<T>;
  try {
    payload = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new ApiError(-2, '服务器返回异常，请稍后重试', response.status);
  }

  if (!response.ok || payload.code !== 0) {
    throw new ApiError(
      payload.code ?? response.status,
      payload.message || '请求失败，请稍后重试',
      response.status,
    );
  }
  return payload.data;
}
