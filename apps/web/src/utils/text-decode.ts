/**
 * 文本编码兜底与 CSV 解析（T-9.6 / FR-35）
 * - UTF-8（带/不带 BOM）优先，失败时依次尝试 gb18030（覆盖 GBK/GB2312）、big5，
 *   最后以 UTF-8 非严格模式兜底，避免中文文本乱码或解码抛错
 * - CSV 解析支持引号包裹、转义双引号、CRLF/LF，限制行列数防止超大表格卡死浏览器
 */

export function decodeTextBytes(input: Uint8Array): string {
  const bytes =
    input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf
      ? input.subarray(3)
      : input;
  for (const encoding of ['utf-8', 'gb18030', 'big5']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // 尝试下一种编码
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export interface CsvTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export function parseCsv(text: string, maxRows = 200, maxCols = 30): CsvTable {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length && records.length <= maxRows) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) records.push(row);
      row = [];
      field = '';
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += char;
    i += 1;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) records.push(row);
  }
  const truncated = records.length > maxRows;
  const visible = truncated ? records.slice(0, maxRows) : records;
  const columnCount = Math.min(
    maxCols,
    visible.reduce((max, current) => Math.max(max, current.length), 0),
  );
  const padded = visible.map((current) =>
    Array.from({ length: columnCount }, (_, index) => current[index] ?? ''),
  );
  const headers = padded[0] ?? [];
  const rows = padded.slice(1);
  return {
    headers,
    rows,
    totalRows: Math.max(0, records.length - 1),
    truncated,
  };
}
