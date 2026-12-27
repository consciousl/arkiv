/**
 * 文件标识与内容摘要算法（T-4.4 / T-4.5 / §2 文件标识 / FR-18）
 *
 * 算法固定（前后端一致，可在浏览器用 Web Crypto、服务端用 node:crypto 实现）：
 *   contentHash = lowercase_hex(SHA-256(文件内容))
 *   fileKey     = lowercase_hex(SHA-256(`${normalizeName}|${size}|${lastModified}|${contentHash}`))
 * - normalizeName：原始文件名 trim + toLowerCase（跨大小写文件系统稳定）
 * - lastModified：毫秒时间戳整数；缺失/非法时记 0（表示未知）
 * - 任一字段变化（尤其内容摘要）都会产生不同 fileKey
 */

export const FILE_KEY_ALGORITHM = 'sha256(normalizedName|size|lastModified|contentHash)' as const;

export interface FileIdentityInput {
  name: string;
  size: number;
  lastModified: number;
  contentHash: string;
}

export function normalizeFileNameForIdentity(name: string): string {
  return name.trim().toLowerCase();
}

/** 组装 file_key 的原始输入串；前后端必须使用完全相同的拼接顺序与分隔符 */
export function buildFileKeyInput(input: FileIdentityInput): string {
  const lastModified = Number.isFinite(input.lastModified) ? Math.trunc(input.lastModified) : 0;
  return [
    normalizeFileNameForIdentity(input.name),
    Math.trunc(input.size),
    lastModified,
    input.contentHash.trim().toLowerCase(),
  ].join('|');
}

/** 同步哈希函数版本（服务端 node:crypto） */
export function computeFileKeyWith(
  sha256Hex: (input: string) => string,
  file: FileIdentityInput,
): string {
  return sha256Hex(buildFileKeyInput(file)).toLowerCase();
}

/** 异步哈希函数版本（浏览器 Web Crypto） */
export async function computeFileKeyWithAsync(
  sha256HexAsync: (input: string) => Promise<string>,
  file: FileIdentityInput,
): Promise<string> {
  return (await sha256HexAsync(buildFileKeyInput(file))).toLowerCase();
}
