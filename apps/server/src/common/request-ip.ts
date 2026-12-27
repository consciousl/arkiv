/** 提取客户端 IP（T-3.2 / FR-61）；本版无反向代理，不信任 X-Forwarded-For */
export function clientIpOf(socket?: { remoteAddress?: string }): string | undefined {
  const raw = socket?.remoteAddress;
  if (!raw) return undefined;
  return raw.replace(/^::ffff:/, '').slice(0, 64) || undefined;
}
