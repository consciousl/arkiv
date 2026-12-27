import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  EXTENSION_MIME_MAP,
  FileCategory,
  buildAcceptAttribute,
  buildAllowedExtensionsHint,
  extractExtension,
  getFileCategoryByExtension,
} from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../errors/app-error';

export type MagicType =
  'pdf' | 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'zip' | 'rar' | '7z' | 'mp4' | 'webm' | 'ole2';

export interface ValidatedUploadMeta {
  originalName: string;
  extension: string;
  category: FileCategory;
  mime: string;
}

const MIME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '.jpg': ['image/jpeg', 'image/jpg', 'image/pjpeg'],
  '.jpeg': ['image/jpeg', 'image/jpg', 'image/pjpeg'],
  '.csv': ['text/csv', 'application/vnd.ms-excel', 'text/plain'],
  '.txt': ['text/plain'],
  '.md': ['text/markdown', 'text/plain', 'text/x-markdown'],
  '.zip': ['application/zip', 'application/x-zip-compressed', 'multipart/x-zip'],
  '.rar': ['application/vnd.rar', 'application/x-rar-compressed'],
  '.7z': ['application/x-7z-compressed', 'application/octet-stream'],
  '.webm': ['video/webm', 'application/octet-stream'],
};

const MAGIC_BY_EXTENSION: Readonly<Record<string, readonly MagicType[]>> = {
  '.pdf': ['pdf'],
  '.png': ['png'],
  '.jpg': ['jpeg'],
  '.jpeg': ['jpeg'],
  '.gif': ['gif'],
  '.webp': ['webp'],
  '.bmp': ['bmp'],
  '.mp4': ['mp4'],
  '.webm': ['webm'],
  '.zip': ['zip'],
  '.docx': ['zip'],
  '.xlsx': ['zip'],
  '.pptx': ['zip'],
  '.rar': ['rar'],
  '.7z': ['7z'],
  '.doc': ['ole2'],
  '.xls': ['ole2'],
  '.ppt': ['ole2'],
  '.txt': [],
  '.md': [],
  '.csv': [],
};

const SIGNATURES: ReadonlyArray<{ type: MagicType; match: (b: Buffer) => boolean }> = [
  { type: 'pdf', match: (b) => b.subarray(0, 5).toString('ascii') === '%PDF-' },
  {
    type: 'png',
    match: (b) =>
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  { type: 'jpeg', match: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'gif', match: (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii')) },
  {
    type: 'webp',
    match: (b) =>
      b.length >= 12 &&
      b.subarray(0, 4).toString('ascii') === 'RIFF' &&
      b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
  { type: 'bmp', match: (b) => b.subarray(0, 2).toString('ascii') === 'BM' },
  {
    type: 'zip',
    match: (b) =>
      b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
      b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06])) ||
      b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x07, 0x08])),
  },
  { type: 'rar', match: (b) => b.subarray(0, 6).toString('ascii').startsWith('Rar!') },
  {
    type: '7z',
    match: (b) => b.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])),
  },
  { type: 'mp4', match: (b) => b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp' },
  {
    type: 'webm',
    match: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
  },
  {
    type: 'ole2',
    match: (b) =>
      b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
  },
];

/** 仅根据文件头字节识别真实文件类型；无法识别返回 null */
export function detectMagicType(firstBytes: Buffer): MagicType | null {
  for (const sig of SIGNATURES) {
    if (sig.match(firstBytes)) return sig.type;
  }
  return null;
}

function isPlausibleText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  if (bytes.subarray(0, 2).toString('ascii') === '#!') return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 文件安全校验工具（T-2.9 / FR-14 / §6.2）：
 * 扩展名白名单 + MIME + 文件头（magic number）三重校验；
 * 内部存储名全部由服务端生成 UUID + 安全扩展名，原始文件名仅存元数据，
 * 同时避免上传目录出现可执行脚本文件（FR-14 禁脚本执行）。
 */
@Injectable()
export class FileSafetyService {
  constructor(private readonly config: AppConfigService) {}

  /** 清洗原始文件名：拒绝路径穿越/分隔符，去控制字符，仅作元数据保存 */
  sanitizeOriginalName(rawName: string): string {
    if (rawName.includes('/') || rawName.includes('\\')) {
      throw AppError.invalidFormat('文件名不合法');
    }
    const cleaned = rawName
      .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      throw AppError.invalidFormat('文件名不合法');
    }
    return cleaned.length > 255 ? cleaned.slice(-255) : cleaned;
  }

  /** 当前生效的扩展名白名单（唯一来源：配置中心，T-4.1 / FR-10） */
  allowedExtensions(): readonly string[] {
    return this.config.upload.allowedExtensions;
  }

  /** 由白名单同源生成 input[type=file] 的 accept 属性 */
  acceptAttribute(): string {
    return buildAcceptAttribute(this.config.upload.allowedExtensions);
  }

  /** 由白名单同源生成面向用户的中文格式说明 */
  allowedExtensionsHint(): string {
    return buildAllowedExtensionsHint(this.config.upload.allowedExtensions);
  }

  /** 非法格式错误提示携带当前允许扩展名与可操作建议（FR-13 / §6.6） */
  unsupportedFormatError(): AppError {
    return AppError.invalidFormat(
      `文件格式不在允许范围内；当前支持：${this.allowedExtensionsHint()}；请将文件另存为上述格式后重试`,
    );
  }

  /** 第一重 + 第二重：扩展名白名单与声明 MIME 校验 */
  validateMeta(rawName: string, claimedMime?: string): ValidatedUploadMeta {
    const originalName = this.sanitizeOriginalName(rawName);
    const extension = extractExtension(originalName);
    if (!extension || !this.config.upload.allowedExtensions.includes(extension)) {
      throw this.unsupportedFormatError();
    }
    const category = getFileCategoryByExtension(extension);
    if (!category) throw this.unsupportedFormatError();

    const mime = (claimedMime ?? '').trim().toLowerCase().split(';')[0];
    const allowedMimes = MIME_ALIASES[extension] ?? [
      EXTENSION_MIME_MAP[extension] ?? 'application/octet-stream',
    ];
    // application/octet-stream 视为「未提供具体 MIME」，由第三重文件头判定兜底
    if (mime && mime !== 'application/octet-stream' && !allowedMimes.includes(mime)) {
      throw AppError.invalidFormat(
        `文件声明类型与扩展名「${extension}」不匹配；请确认真实格式后另存为 ${this.allowedExtensionsHint()} 中的格式再上传`,
      );
    }
    return { originalName, extension, category, mime: allowedMimes[0] };
  }

  /** 伪装类型 / 文件损坏提示：说明扩展名与真实内容不符，并给出可操作步骤 */
  private disguisedFormatError(extension: string): AppError {
    return AppError.invalidFormat(
      `文件内容与扩展名「${extension}」不匹配（可能是伪装格式或文件已损坏）；请按真实格式重新导出或另存为 ${this.allowedExtensionsHint()} 中的格式后再上传`,
    );
  }

  /** 第三重：文件头 magic number 校验（应传入文件前若干字节，如 4KB） */
  validateMagicBytes(extension: string, firstBytes: Buffer): MagicType | 'text' {
    const expected = MAGIC_BY_EXTENSION[extension];
    if (!expected) throw this.unsupportedFormatError();

    const detected = detectMagicType(firstBytes);
    if (expected.length === 0) {
      if (detected !== null || !isPlausibleText(firstBytes)) {
        throw this.disguisedFormatError(extension);
      }
      return 'text';
    }
    if (!detected || !expected.includes(detected)) {
      throw this.disguisedFormatError(extension);
    }
    return detected;
  }

  /** 服务端生成唯一存储名（仅白名单扩展名，杜绝脚本扩展名落盘） */
  generateStoredName(extension: string): string {
    if (!this.config.upload.allowedExtensions.includes(extension)) {
      throw this.unsupportedFormatError();
    }
    return `${randomUUID()}${extension}`;
  }

  /** 写入前兜底：确认存储路径的文件名为服务端生成的 UUID + 白名单扩展名 */
  assertSafeStoredName(storedName: string): void {
    const ext = extractExtension(storedName);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        storedName.slice(0, -ext.length),
      )
    ) {
      throw AppError.badRequest('内部存储名不合法');
    }
    if (!this.config.upload.allowedExtensions.includes(ext)) {
      throw this.unsupportedFormatError();
    }
  }
}
