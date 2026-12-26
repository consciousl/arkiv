import { Injectable, PipeTransform } from '@nestjs/common';

/**
 * 全局管道挂载点（T-0.6）。
 * T-2.6 将在此接入参数校验与请求体大小/频率限制；分片上传仍走流式解析，不受整包限制影响。
 */
@Injectable()
export class AppValidationPipe implements PipeTransform {
  transform(value: unknown): unknown {
    return value;
  }
}
