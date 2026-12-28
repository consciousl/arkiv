import { AppError } from '../errors/app-error';

export interface ByteRange {
  start: number;
  end: number;
}

export type ParsedRange =
  { kind: 'full' } | { kind: 'partial'; range: ByteRange } | { kind: 'unsatisfiable' };

/** 解析单段 HTTP Range（RFC 7233），返回闭区间字节范围 */
export function parseRangeHeader(header: string | undefined, size: number): ParsedRange {
  if (!header) return { kind: 'full' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) throw AppError.badRequest('Range 请求格式不合法');
  const [, startText, endText] = match;
  if (!startText && !endText) throw AppError.badRequest('Range 请求格式不合法');
  if (size <= 0) return { kind: 'unsatisfiable' };

  let start: number;
  let end: number;
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw AppError.badRequest('Range 请求格式不合法');
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw AppError.badRequest('Range 请求格式不合法');
    }
    if (start >= size) return { kind: 'unsatisfiable' };
    if (end < start) throw AppError.badRequest('Range 请求格式不合法');
    end = Math.min(end, size - 1);
  }
  return { kind: 'partial', range: { start, end } };
}

/** 多段 Range 策略：本版仅支持单段（与预览一致），多段请求忽略 Range 返回完整 200 */
export function isMultiRangeHeader(header: string | undefined): boolean {
  return Boolean(header && /^bytes=.*,/i.test(header.trim()));
}

/** If-Range 条件校验：仅当与服务端强 ETag 完全一致时才允许 206，其余返回完整 200 */
export function ifRangeMatches(header: string | undefined, etag: string): boolean {
  if (!header) return true;
  const value = header.trim();
  return value === etag && !value.startsWith('W/');
}
