import { Injectable } from '@nestjs/common';
import {
  resolveUploadStrategy,
  type UploadConfigResult,
  type UploadPolicy,
  type UploadStrategyDecision,
} from '@arkiv/shared';
import { AppConfigService } from '../../config/config.service';
import { FileSafetyService } from '../../common/security/file-safety';

/**
 * 上传约束配置下发（T-4.1 / FR-10 / FR-70）：
 * 配置中心是扩展名白名单与上传阈值的唯一来源；前端 accept 与格式说明
 * 与本服务使用同一套 @arkiv/shared 生成函数，改配置 + 重启即前后端同时生效。
 */
@Injectable()
export class UploadConfigService {
  constructor(
    private readonly config: AppConfigService,
    private readonly fileSafety: FileSafetyService,
  ) {}

  /** 当前生效的上传路径判定阈值（T-4.2 / FR-12 / §5.1） */
  get policy(): UploadPolicy {
    const upload = this.config.upload;
    return {
      maxFileSizeBytes: upload.maxFileSizeBytes,
      chunkThresholdBytes: upload.chunkThresholdBytes,
      chunkSizeBytes: upload.chunkSizeBytes,
    };
  }

  /** 服务端统一路径判定：与前端共用 @arkiv/shared 的纯函数 */
  resolveStrategy(size: number): UploadStrategyDecision {
    return resolveUploadStrategy(size, this.policy);
  }

  getConfig(): UploadConfigResult {
    const upload = this.config.upload;
    return {
      allowedExtensions: [...this.fileSafety.allowedExtensions()],
      accept: this.fileSafety.acceptAttribute(),
      allowedExtensionsHint: this.fileSafety.allowedExtensionsHint(),
      maxFileSizeBytes: upload.maxFileSizeBytes,
      chunkThresholdBytes: upload.chunkThresholdBytes,
      chunkSizeBytes: upload.chunkSizeBytes,
      chunkConcurrency: upload.chunkConcurrency,
      chunkRetryTimes: upload.chunkRetryTimes,
    };
  }
}
