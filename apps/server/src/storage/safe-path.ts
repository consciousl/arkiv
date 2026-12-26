import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AppError } from '../common/errors/app-error';

/**
 * 相对路径安全解析（T-2.8 / §6.2 防路径穿越 / FR-14）：
 * 只接受相对路径，禁止 `..`、绝对路径、盘符、空字节与反斜杠穿越；
 * 解析后必须严格位于 root 内部，杜绝 `../` 逃逸或符号链接以外的越界拼接。
 */
export function resolveSafePath(root: string, relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw AppError.badRequest('存储路径不能为空');
  }
  if (relativePath.includes('\0')) {
    throw AppError.badRequest('存储路径包含非法字符');
  }
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || isAbsolute(normalized)) {
    throw AppError.badRequest('存储路径必须为相对路径');
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw AppError.badRequest('存储路径不允许包含上级目录');
  }
  const cleanSegments = segments.filter((seg) => seg !== '' && seg !== '.');
  if (cleanSegments.length === 0) {
    throw AppError.badRequest('存储路径不能指向根目录');
  }

  const base = resolve(root);
  const target = resolve(base, ...cleanSegments);
  const rel = relative(base, target);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw AppError.badRequest('存储路径越界');
  }
  return target;
}

/** 生成安全的相对存储路径（仅允许字母数字、点、下划线、连字符与单层目录） */
export function buildRelativePath(directory: string, filename: string): string {
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${directory.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/${safeName}`;
}
