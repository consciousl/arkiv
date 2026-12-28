import type { TestServer } from './server';

export interface ApiEnvelope<T = unknown> {
  code: number;
  message: string;
  data: T;
}

export interface JsonResult<T = unknown> {
  status: number;
  body: ApiEnvelope<T>;
}

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** 与服务端默认配置 `security.csrfHeaderName` 保持一致（config/default.yaml） */
const CSRF_HEADER_NAME = 'X-CSRF-Token';

/**
 * 测试用 HTTP 客户端：自动维护 Cookie、自动获取并携带 CSRF Token，
 * 统一解析 `{ code, message, data }` 响应体；适用于登录态辅助与全链路接口测试。
 */
export class TestClient {
  private readonly cookies = new Map<string, string>();
  private csrfToken = '';
  private csrfPromise: Promise<string> | null = null;

  constructor(private readonly target: Pick<TestServer, 'baseUrl' | 'apiPrefix'>) {}

  get baseUrl(): string {
    return this.target.baseUrl;
  }

  url(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return `${this.target.baseUrl}/${this.target.apiPrefix}${normalized}`;
  }

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  cookie(name: string): string | undefined {
    return this.cookies.get(name);
  }

  /** 直接写入或覆盖 Cookie（用于构造被篡改的会话 cookie 等安全测试场景） */
  setCookie(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  clearCookies(): void {
    this.cookies.clear();
    this.csrfToken = '';
    this.csrfPromise = null;
  }

  /** 发送原始请求（自动附带 Cookie；写请求自动附带 X-CSRF-Token），返回原始 Response */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    if (MUTATION_METHODS.has(method)) {
      // 先取 CSRF token（首次会写入 csrf cookie），再拼 Cookie 头，避免漏发双重提交 cookie
      const token = await this.ensureCsrfToken();
      if (token) headers.set(CSRF_HEADER_NAME, token);
      if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
    }
    const cookie = this.cookieHeader();
    if (cookie) headers.set('Cookie', cookie);
    const response = await fetch(this.url(path), { ...init, method, headers });
    this.storeCookies(response.headers);
    return response;
  }

  /** 返回 JSON 包装结果的请求（适合所有 API 接口） */
  async json<T = unknown>(path: string, init: RequestInit = {}): Promise<JsonResult<T>> {
    const response = await this.fetch(path, init);
    const text = await response.text();
    let body: ApiEnvelope<T>;
    try {
      body = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      // 非 JSON 响应（例如静态回退页面）保留状态码与片段，便于断言失败原因
      body = { code: -1, message: text.slice(0, 200), data: null as T };
    }
    return { status: response.status, body };
  }

  get<T = unknown>(path: string): Promise<JsonResult<T>> {
    return this.json<T>(path);
  }

  post<T = unknown>(path: string, data?: unknown): Promise<JsonResult<T>> {
    return this.json<T>(path, {
      method: 'POST',
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }

  postForm<T = unknown>(path: string, form: FormData): Promise<JsonResult<T>> {
    return this.json<T>(path, { method: 'POST', body: form });
  }

  postBinary<T = unknown>(
    path: string,
    body: Uint8Array | Buffer,
    contentType = 'application/octet-stream',
  ): Promise<JsonResult<T>> {
    return this.json<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: body as unknown as RequestInit['body'],
    });
  }

  delete<T = unknown>(path: string, data?: unknown): Promise<JsonResult<T>> {
    return this.json<T>(path, {
      method: 'DELETE',
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }

  /** 下载等原样响应（不预先解析 JSON），由调用方决定如何消费响应体 */
  download(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return this.fetch(path, { headers });
  }

  async login(
    username: string,
    password: string,
  ): Promise<JsonResult<{ user: { id: string; username: string; role: string } }>> {
    return this.post('/auth/login', { username, password });
  }

  /** 以测试账号登录；失败直接抛错，便于用例快速失败定位 */
  async loginAs(user: { username: string; password: string }): Promise<void> {
    const result = await this.login(user.username, user.password);
    if (result.status !== 200 || result.body.code !== 0) {
      throw new Error(
        `测试用户 ${user.username} 登录失败：${result.status} ${result.body.message}`,
      );
    }
  }

  /** 旧的登录态是否仍有效（GET /api/auth/me） */
  async me<T = unknown>(): Promise<JsonResult<T>> {
    return this.get<T>('/auth/me');
  }

  /** 并发写请求共用同一次 CSRF 获取，避免各自下发新 token 覆盖 cookie 导致双重提交校验失败 */
  private ensureCsrfToken(): Promise<string> {
    if (this.csrfToken && this.cookies.size > 0) return Promise.resolve(this.csrfToken);
    if (!this.csrfPromise) {
      this.csrfPromise = this.fetchCsrfToken().finally(() => {
        this.csrfPromise = null;
      });
    }
    return this.csrfPromise;
  }

  private async fetchCsrfToken(): Promise<string> {
    const headers = new Headers();
    const cookie = this.cookieHeader();
    if (cookie) headers.set('Cookie', cookie);
    const response = await fetch(this.url('/auth/csrf'), { headers });
    this.storeCookies(response.headers);
    const payload = (await response.json().catch(() => null)) as ApiEnvelope<{
      csrfToken?: string;
    }> | null;
    this.csrfToken = payload?.data?.csrfToken ?? '';
    return this.csrfToken;
  }

  private storeCookies(headers: Headers): void {
    const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
    const list = withGetSetCookie.getSetCookie?.() ?? [];
    for (const raw of list) {
      const [pair, ...attributes] = raw.split(';');
      const separator = pair.indexOf('=');
      if (separator < 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      const expired = value === '' || attributes.some((attr) => /^\s*max-age=0\s*$/i.test(attr));
      if (expired) {
        this.cookies.delete(name);
        // 会话 cookie 被清理后旧的 csrf token 不再可靠，下次写请求重新获取
        this.csrfToken = '';
      } else this.cookies.set(name, value);
    }
  }
}

/** 快捷构造已绑定测试服务的客户端（尚未登录，需调用 loginAs） */
export function createTestClient(server: Pick<TestServer, 'baseUrl' | 'apiPrefix'>): TestClient {
  return new TestClient(server);
}
