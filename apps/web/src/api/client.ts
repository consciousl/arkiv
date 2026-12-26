/**
 * 统一请求封装（T-0.5 / T-0.7 / FR-02 / §6.6）
 * - 所有请求携带 httpOnly cookie（credentials: 'include'）
 * - 统一响应体解析与中文错误提示；不向界面暴露堆栈、SQL 或磁盘路径
 * - 401 自动跳登录页（前端路由守卫与真实会话状态由 T-3.4 接入）
 * - T-0.7 接入 `@arkiv/shared` 的 ApiResponse / ErrorCode / HealthStatus
 */
import {
  ERROR_MESSAGES,
  ErrorCode,
  isHealthStatus,
  type ApiResponse,
  type HealthStatus,
} from '@arkiv/shared';

export const LOGIN_PATH = '/login';

export { type ApiResponse, ErrorCode };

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

async function fetchWithAuth(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers, credentials: 'include' });
  } catch {
    throw new ApiError(ErrorCode.NETWORK_ERROR, ERROR_MESSAGES[ErrorCode.NETWORK_ERROR], 0);
  }

  if (response.status === ErrorCode.UNAUTHORIZED) {
    redirectToLogin();
    throw new ApiError(ErrorCode.UNAUTHORIZED, ERROR_MESSAGES[ErrorCode.UNAUTHORIZED], 401);
  }
  return response;
}

/** 统一包装响应：{ code, message, data }，code === 0 为成功 */
export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetchWithAuth(path, init);

  let payload: ApiResponse<T>;
  try {
    payload = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new ApiError(
      ErrorCode.INVALID_RESPONSE,
      ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE],
      response.status,
    );
  }

  if (!response.ok || payload.code !== ErrorCode.SUCCESS) {
    throw new ApiError(
      payload.code ?? response.status,
      payload.message || ERROR_MESSAGES[ErrorCode.INTERNAL_ERROR],
      response.status,
    );
  }
  return payload.data;
}

/** 无统一响应包装的接口（如 /health）使用 */
export async function requestRaw<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetchWithAuth(path, init);
  if (!response.ok) {
    throw new ApiError(
      response.status,
      ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE],
      response.status,
    );
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(
      ErrorCode.INVALID_RESPONSE,
      ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE],
      response.status,
    );
  }
}

/** GET /health：返回应用与数据库状态，供界面展示联调状态 */
export async function getHealth(): Promise<HealthStatus> {
  const data = await requestRaw<unknown>('/health');
  if (!isHealthStatus(data)) {
    throw new ApiError(ErrorCode.INVALID_RESPONSE, ERROR_MESSAGES[ErrorCode.INVALID_RESPONSE], 200);
  }
  return data;
}
