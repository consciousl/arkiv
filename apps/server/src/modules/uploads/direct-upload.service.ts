import { createHash, randomUUID } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { ErrorCode, formatBytes } from '@arkiv/shared';
import Busboy from 'busboy';
import type { Request } from 'express';
import { AppConfigService } from '../../config/config.service';
import { AppError } from '../../common/errors/app-error';
import { AppLoggerService } from '../../common/logging/app-logger.service';
import { FileSafetyService } from '../../common/security/file-safety';
import { STORAGE_ADAPTER, type StorageAdapter } from '../../storage/storage.interface';
import { UploadConfigService } from './upload-config.service';

export interface DirectUploadPayload {
  originalName: string;
  extension: string;
  mime: string;
  size: number;
  sha256: string;
  storedName: string;
  /** 仅数据库与服务端内部使用，绝不返回给客户端 */
  relativePath: string;
  remark: string;
  lastModified: number;
}

/**
 * 小文件直传（T-4.3 / FR-14 / §5.4 流式解析约束）：
 * - busboy 流式解析 multipart，不把整个请求体读入内存
 * - 边收边算 SHA-256 摘要、边写存储根下的 .part 临时文件
 * - 接收完成后再做扩展名/MIME/文件头三重校验，通过后原子 rename 为 UUID + 白名单扩展名
 * - 校验失败或请求中断时删除 .part，最终存储路径绝不出现半截文件
 */
@Injectable()
export class DirectUploadService {
  constructor(
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly config: AppConfigService,
    private readonly fileSafety: FileSafetyService,
    private readonly uploadConfig: UploadConfigService,
    private readonly logger: AppLoggerService,
  ) {}

  async handle(request: Request, userId: string): Promise<DirectUploadPayload> {
    const contentType = request.headers['content-type'] ?? '';
    if (!/^multipart\/form-data\b/i.test(contentType)) {
      throw AppError.badRequest('请使用 multipart/form-data 格式上传文件');
    }

    let busboyInstance: ReturnType<typeof Busboy>;
    try {
      busboyInstance = Busboy({
        headers: request.headers,
        // 默认 latin1 会把 UTF-8 中文文件名解成乱码，统一按 UTF-8 解码（FR-15）
        defParamCharset: 'utf8',
        limits: { files: 1, fields: 10, fieldSize: 4096 },
      });
    } catch {
      throw AppError.badRequest('multipart 请求头不合法');
    }

    const maxFileSizeBytes = this.config.upload.maxFileSizeBytes;
    const tooLargeMessage = this.uploadConfig.resolveStrategy(maxFileSizeBytes + 1).message;
    const partRelative = `direct/${randomUUID()}.part`;
    const hash = createHash('sha256');
    const state: {
      fileInfo: { filename: string; mimeType: string } | null;
      remark: string;
      lastModified: number;
      bytesReceived: number;
      fileSeen: boolean;
    } = { fileInfo: null, remark: '', lastModified: 0, bytesReceived: 0, fileSeen: false };

    await this.storage.ensureDir('direct');

    let pipelineDone: Promise<void> | null = null;
    // 三重校验通过后 .part 会原子重命名为最终存储名；若之后异常须删除最终文件而非已不存在的 .part
    let renamedTo: string | null = null;
    // 必须等 busboy finish（全部字段解析完毕）且写入管线结束，
    // 否则 remark 字段排在 file 之后时可能尚未解析就返回。
    const fieldsDone = new Promise<void>((resolve, reject) => {
      busboyInstance.on('field', (name, value) => {
        if (name === 'remark') state.remark = value.slice(0, 500);
        if (name === 'lastModified') {
          const parsed = Number(value);
          state.lastModified = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
        }
      });
      busboyInstance.on('file', (fieldName, fileStream, info) => {
        if (fieldName !== 'file' || state.fileSeen) {
          fileStream.resume();
          return;
        }
        state.fileSeen = true;
        const filename = info.filename ?? '';
        const mimeType = info.mimeType ?? '';
        if (!filename) {
          fileStream.resume();
          reject(AppError.badRequest('文件名不合法'));
          return;
        }
        state.fileInfo = { filename, mimeType };
        const counter = new Transform({
          transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback): void {
            state.bytesReceived += chunk.length;
            if (state.bytesReceived > maxFileSizeBytes) {
              cb(new AppError(ErrorCode.FILE_TOO_LARGE, tooLargeMessage));
              return;
            }
            hash.update(chunk);
            cb(null, chunk);
          },
        });
        pipelineDone = this.storage
          .writeStream(partRelative, { flags: 'wx' })
          .then((writable) => pipeline(fileStream, counter, writable), reject);
      });
      busboyInstance.on('filesLimit', () => reject(AppError.badRequest('一次只能上传一个文件')));
      busboyInstance.on('fieldsLimit', () => reject(AppError.badRequest('表单字段过多')));
      busboyInstance.on('fieldSizeLimit', () => reject(AppError.badRequest('备注长度超出限制')));
      busboyInstance.on('error', reject);
      busboyInstance.on('finish', () => {
        if (!state.fileSeen) reject(AppError.badRequest('缺少文件字段 file'));
        else resolve();
      });
      request.on('aborted', () => reject(new AppError(ErrorCode.BAD_REQUEST, '上传中断，请重试')));
      request.on('error', reject);
      request.pipe(busboyInstance);
    });

    try {
      await fieldsDone;
      if (!pipelineDone) throw AppError.badRequest('缺少文件字段 file');
      await pipelineDone;
      if (!state.fileInfo) throw AppError.badRequest('缺少文件字段 file');

      // 与共享策略同源校验总大小与路径（直传接口只接受 direct 范围）
      const decision = this.uploadConfig.resolveStrategy(state.bytesReceived);
      if (decision.strategy === 'rejected') {
        throw new AppError(
          decision.reason === 'FILE_TOO_LARGE' ? ErrorCode.FILE_TOO_LARGE : ErrorCode.BAD_REQUEST,
          decision.message,
        );
      }
      if (decision.strategy === 'chunked') {
        throw AppError.badRequest(
          `文件大小超过 ${formatBytes(decision.policy.chunkThresholdBytes)}，请走分片上传`,
        );
      }

      const info = await this.storage.stat(partRelative);
      if (info.size === 0) throw AppError.badRequest('文件内容为空，无法上传');

      const meta = this.fileSafety.validateMeta(state.fileInfo.filename, state.fileInfo.mimeType);
      const firstBytes = await this.readHead(partRelative, Math.min(4096, info.size));
      this.fileSafety.validateMagicBytes(meta.extension, firstBytes);
      const storedName = this.fileSafety.generateStoredName(meta.extension);
      await this.storage.rename(partRelative, storedName);
      renamedTo = storedName;

      const sha256 = hash.digest('hex');
      this.logger.info(
        {
          userId,
          originalName: meta.originalName,
          extension: meta.extension,
          size: state.bytesReceived,
          sha256,
        },
        'direct upload stored',
      );
      return {
        originalName: meta.originalName,
        extension: meta.extension,
        mime: meta.mime,
        size: state.bytesReceived,
        sha256,
        storedName,
        relativePath: storedName,
        remark: state.remark,
        lastModified: state.lastModified,
      };
    } catch (err) {
      const orphan = renamedTo ?? partRelative;
      try {
        await this.storage.delete(orphan);
      } catch (cleanupErr) {
        this.logger.error(
          {
            event: 'upload.cleanup_failed',
            userId,
            relativePath: orphan,
            reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          },
          'upload.cleanup_failed',
        );
      }
      this.logger.warn(
        {
          userId,
          reason: err instanceof AppError ? err.exposeMessage : 'direct upload stream error',
        },
        'direct upload rejected',
      );
      throw err;
    }
  }

  private async readHead(relativePath: string, maxBytes: number): Promise<Buffer> {
    const stream = await this.storage.readStream(relativePath, { start: 0, end: maxBytes - 1 });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
}
