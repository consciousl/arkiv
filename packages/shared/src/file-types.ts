/**
 * 格式白名单与文件类型枚举（FR-10 / T-4.1 基线）。
 *
 * 这里是**代码级默认白名单**；T-1.1 / T-4.1 落地后由配置文件驱动，
 * 前端 `accept` 与限制提示、服务端扩展名/MIME/文件头校验统一从配置读取。
 */

export enum FileCategory {
  PDF = 'pdf',
  WORD = 'word',
  EXCEL = 'excel',
  PPT = 'ppt',
  IMAGE = 'image',
  VIDEO = 'video',
  ARCHIVE = 'archive',
  TEXT = 'text',
}

export const FILE_CATEGORY_LABELS: Record<FileCategory, string> = {
  [FileCategory.PDF]: 'PDF',
  [FileCategory.WORD]: 'Word',
  [FileCategory.EXCEL]: 'Excel',
  [FileCategory.PPT]: 'PPT',
  [FileCategory.IMAGE]: '图片',
  [FileCategory.VIDEO]: '视频',
  [FileCategory.ARCHIVE]: '压缩包',
  [FileCategory.TEXT]: '文本',
};

/** FR-10 允许的全部扩展名（小写，带点号） */
export const ALLOWED_EXTENSIONS: readonly string[] = [
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.ppt',
  '.pptx',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
  '.mp4',
  '.webm',
  '.zip',
  '.rar',
  '.7z',
  '.txt',
  '.md',
];

/** 常见扩展名 → MIME 映射（服务端三重校验的 MIME 侧参考；最终仍以文件头为准） */
export const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
};

const CATEGORY_EXTENSIONS: Record<FileCategory, readonly string[]> = {
  [FileCategory.PDF]: ['.pdf'],
  [FileCategory.WORD]: ['.doc', '.docx'],
  [FileCategory.EXCEL]: ['.xls', '.xlsx', '.csv'],
  [FileCategory.PPT]: ['.ppt', '.pptx'],
  [FileCategory.IMAGE]: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'],
  [FileCategory.VIDEO]: ['.mp4', '.webm'],
  [FileCategory.ARCHIVE]: ['.zip', '.rar', '.7z'],
  [FileCategory.TEXT]: ['.txt', '.md'],
};

/** 提取小写扩展名（含点号），无扩展名返回空字符串 */
export function extractExtension(fileName: string): string {
  const normalized = fileName.trim().toLowerCase();
  const lastDot = normalized.lastIndexOf('.');
  return lastDot === -1 || lastDot === normalized.length - 1 ? '' : normalized.slice(lastDot);
}

export function isAllowedExtension(extension: string): boolean {
  return ALLOWED_EXTENSIONS.includes(extension.trim().toLowerCase());
}

export function getFileCategoryByExtension(extension: string): FileCategory | undefined {
  const ext = extension.trim().toLowerCase();
  for (const category of Object.values(FileCategory)) {
    if (CATEGORY_EXTENSIONS[category].includes(ext)) return category;
  }
  return undefined;
}

/** 由文件类型分类反查扩展名列表（T-8.3 列表筛选参数化查询用） */
export function getExtensionsByCategory(category: FileCategory): readonly string[] {
  return CATEGORY_EXTENSIONS[category] ?? [];
}

/** 由白名单同源生成 input[type=file] 的 accept 属性 */
export function buildAcceptAttribute(extensions: readonly string[] = ALLOWED_EXTENSIONS): string {
  return extensions.map((ext) => ext.toLowerCase()).join(',');
}

/** 生成给用户的允许格式说明文案（中文） */
export function buildAllowedExtensionsHint(
  extensions: readonly string[] = ALLOWED_EXTENSIONS,
): string {
  return extensions.map((ext) => ext.replace(/^\./, '').toUpperCase()).join(' / ');
}
