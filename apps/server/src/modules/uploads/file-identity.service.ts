import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { computeFileKeyWith, type FileIdentityInput } from '@arkiv/shared';

/** 服务端 SHA-256 摘要与 file_key 生成（T-4.4 / §2 文件标识 / FR-18） */
@Injectable()
export class FileIdentityService {
  sha256Hex(input: string): string {
    return createHash('sha256').update(input, 'utf8').digest('hex');
  }

  contentHashOf(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
  }

  computeFileKey(input: FileIdentityInput): string {
    return computeFileKeyWith((text) => this.sha256Hex(text), input);
  }
}
