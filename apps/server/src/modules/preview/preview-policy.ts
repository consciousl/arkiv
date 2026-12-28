import { FileCategory, getFileCategoryByExtension, type PreviewType } from '@arkiv/shared';

const CATEGORY_TO_PREVIEW_TYPE: Partial<Record<FileCategory, PreviewType>> = {
  [FileCategory.PDF]: 'pdf',
  [FileCategory.IMAGE]: 'image',
  [FileCategory.VIDEO]: 'video',
  [FileCategory.TEXT]: 'text',
};

/**
 * 预览类型判定（T-9.1 / T-9.9 / FR-30～FR-36）：仅白名单内的 PDF/图片/视频/文本可预览；
 * Office 格式由 `office-converter.interface.ts` 预留转换接入点，本版统一仅下载。
 */
export function resolvePreviewType(extension: string): PreviewType {
  const ext = extension.trim().toLowerCase();
  // FR-35 文本预览包含 .csv；.xls/.xlsx 仍属于 Office 仅下载
  if (ext === '.csv') return 'text';
  const category = getFileCategoryByExtension(ext);
  if (!category) return 'unsupported';
  return CATEGORY_TO_PREVIEW_TYPE[category] ?? 'unsupported';
}
