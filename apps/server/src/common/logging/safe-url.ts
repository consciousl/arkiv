/** 日志 URL 脱敏：仅脱敏 query 中的敏感键，保留路径用于定位接口 */
export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url, 'http://localhost');
    for (const key of [...parsed.searchParams.keys()]) {
      if (/pass|token|secret|key|auth/i.test(key)) parsed.searchParams.set(key, 'REDACTED');
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '<invalid-url>';
  }
}
