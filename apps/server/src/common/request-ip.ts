/**
 * 客户端真实 IP 解析（T-3.2 / T-12.2 / T-17.1 / FR-61 / §8.1）。
 *
 * 默认不信任 `X-Forwarded-For`，仅当 TCP 直连地址（`socket.remoteAddress`）属于显式配置的
 * 受信代理（`server.trustedProxies` / `TRUSTED_PROXY_IPS`）时才解析转发链：
 * 从右向左跳过受信代理，取第一个非受信地址作为客户端 IP。直连客户端伪造 `X-Forwarded-For`
 * 不会生效；空值、畸形值或整条链均为受信代理时降级为直连地址。
 */

import { isIP } from 'node:net';

export interface RequestIpSource {
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
}

const MAX_IP_LENGTH = 64;

/** 规范化 IP：去掉 IPv4-mapped IPv6 前缀、首尾空白并校验合法性；非法返回 undefined */
export function normalizeIp(raw?: string): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.toLowerCase().startsWith('::ffff:')) value = value.slice(7);
  value = value.toLowerCase();
  if (isIP(value) === 0) return undefined;
  return value.slice(0, MAX_IP_LENGTH) || undefined;
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value)) return value.join(',');
    return value;
  }
  return undefined;
}

/**
 * 解析请求的真实客户端 IP。
 * @param request 含 socket.remoteAddress 与 headers 的请求（Express / Node HTTP 均可）
 * @param trustedProxies 受信反向代理 IP 列表；为空表示不信任任何转发头（本地开发默认）
 */
export function resolveClientIp(
  request: RequestIpSource | undefined,
  trustedProxies: readonly string[] = [],
): string | undefined {
  const direct = normalizeIp(request?.socket?.remoteAddress);
  if (!direct) return undefined;

  const trusted = new Set<string>();
  for (const proxy of trustedProxies) {
    const normalized = normalizeIp(proxy);
    if (normalized) trusted.add(normalized);
  }
  if (trusted.size === 0 || !trusted.has(direct)) return direct;

  const rawHeader = readHeader(request?.headers, 'x-forwarded-for');
  if (!rawHeader || !rawHeader.trim()) return direct;

  const parts = rawHeader.split(',').map((item) => item.trim());
  if (parts.length === 0 || parts.some((item) => item === '')) return direct;

  const chain: string[] = [];
  for (const part of parts) {
    const normalized = normalizeIp(part);
    if (!normalized) return direct;
    chain.push(normalized);
  }

  for (let index = chain.length - 1; index >= 0; index -= 1) {
    if (!trusted.has(chain[index])) return chain[index];
  }
  return direct;
}
