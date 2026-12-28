import { Injectable } from '@nestjs/common';

/**
 * Office 转换器适配接口（T-9.9 / FR-34 / §9 暂缓）：
 * - 本版仅定义接入点与空实现，不实现转换、不引入常驻重型服务或 Office 依赖
 * - 所有 Office 格式（.doc/.docx/.xls/.xlsx/.ppt/.pptx）统一走「仅下载」分支
 * - 后续若启用在线转换，应实现本接口并通过配置开关注入，仍复用预览鉴权与 /content 链路
 */
export const OFFICE_CONVERTER = Symbol('OFFICE_CONVERTER');

export interface OfficeConvertInput {
  /** 数据库相对路径，禁止直接暴露给前端 */
  relativePath: string;
  extension: string;
  mime: string;
  size: number;
}

export interface OfficeConvertResult {
  /** 本版固定为 false：未启用转换器 */
  available: false;
}

export interface OfficeConverter {
  isEnabled(): boolean;
  convert(input: OfficeConvertInput): Promise<OfficeConvertResult>;
}

/** 空实现（未启用）：不加载任何 Office 转换依赖、不启动子进程 */
@Injectable()
export class NoopOfficeConverter implements OfficeConverter {
  isEnabled(): boolean {
    return false;
  }

  async convert(_input: OfficeConvertInput): Promise<OfficeConvertResult> {
    return { available: false };
  }
}

/** Office 格式仅下载判定（供预览策略与前端提示保持一致） */
export function isOfficeDownloadOnly(extension: string): boolean {
  return ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'].includes(
    extension.trim().toLowerCase(),
  );
}
