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
    /** 服务端下发的无害业务明细（如 CHUNK_MISSING 的 missingChunkIndexes） */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function redirectToLogin(): void {
  const location = globalThis.location;
  if (!location) return;
  // 已在登录页时不重复跳转，避免初始化 /api/auth/me 的 401 触发无限刷新
  if (location.pathname.startsWith(LOGIN_PATH)) return;
  const current = `${location.pathname}${location.search}`;
  location.assign(`${LOGIN_PATH}?redirect=${encodeURIComponent(current)}`);
}

let csrfTokenPromise: Promise<string> | undefined;

/** 获取并缓存 CSRF token（T-2.6 / §6.2）；失败时返回空串，由服务端给出明确 403 */
export function getCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && csrfTokenPromise) return csrfTokenPromise;
  csrfTokenPromise = (async () => {
    try {
      const response = await fetch('/api/auth/csrf', { credentials: 'include' });
      if (!response.ok) return '';
      const payload = (await response.json()) as ApiResponse<{ csrfToken: string }>;
      return payload.data?.csrfToken ?? '';
    } catch {
      return '';
    }
  })();
  return csrfTokenPromise;
}

function isMutation(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

async function doFetch(path: string, init: RequestInit, headers: Headers): Promise<Response> {
  try {
    return await fetch(path, { ...init, headers, credentials: 'include' });
  } catch {
    throw new ApiError(ErrorCode.NETWORK_ERROR, ERROR_MESSAGES[ErrorCode.NETWORK_ERROR], 0);
  }
}

async function fetchWithAuth(path: string, init: RequestInit): Promise<Response> {
  const method = init.method ?? 'GET';
  const mutation = isMutation(method);
  const headers = new Headers(init.headers);
  // FormData 必须由浏览器自动设置含 boundary 的 multipart/form-data，不能手工指定
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const token = mutation ? await getCsrfToken() : '';
  if (mutation && token) headers.set('X-CSRF-Token', token);

  let response = await doFetch(path, init, headers);
  if (response.status === 403 && mutation) {
    const payload = (await response
      .clone()
      .json()
      .catch(() => null)) as { message?: string } | null;
    if (payload?.message?.includes('CSRF')) {
      await getCsrfToken(true);
      const refreshed = await getCsrfToken();
      if (refreshed) headers.set('X-CSRF-Token', refreshed);
      response = await doFetch(path, init, headers);
    }
  }

  if (response.status === ErrorCode.UNAUTHORIZED) {
    // 登录接口的 401 是凭证错误，保留服务端「账号或密码错误」提示且不跳转；
    // 其他接口的 401 才是会话失效，统一跳登录页。
    const payload = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: number; message?: string } | null;
    if (!path.includes('/api/auth/login')) redirectToLogin();
    throw new ApiError(
      payload?.code ?? ErrorCode.UNAUTHORIZED,
      payload?.message || ERROR_MESSAGES[ErrorCode.UNAUTHORIZED],
      401,
    );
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
      payload.data ?? undefined,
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
