/**
 * 文本预览（T-9.6 / FR-35 / §6.2 防 XSS）：
 * - 仅通过 Range 读取前 256KB（即使服务端不支持 Range 也流式截断），100MB 文本不卡死浏览器
 * - UTF-8 / BOM / GB18030 / Big5 编码兜底；.md 经 renderMarkdownSafe 消毒；.csv 表格化展示
 */
import { Alert, Button, Spin, Table, Typography, type TableColumnsType } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { formatBytes } from '@arkiv/shared';
import { renderMarkdownSafe } from '../../utils/sanitize';
import { decodeTextBytes, parseCsv } from '../../utils/text-decode';
import type { PreviewViewerProps } from './types';

export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;

export default function TextPreview({ info }: PreviewViewerProps) {
  const [text, setText] = useState('');
  const [bytesRead, setBytesRead] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setText('');
    setBytesRead(0);

    (async () => {
      const response = await fetch(info.contentUrl, {
        credentials: 'include',
        headers: { Range: `bytes=0-${TEXT_PREVIEW_MAX_BYTES - 1}` },
        signal: controller.signal,
      });
      if (!response.ok && response.status !== 206) {
        throw new Error('文本读取失败，请重试或下载源文件');
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        while (total < TEXT_PREVIEW_MAX_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const remaining = TEXT_PREVIEW_MAX_BYTES - total;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength > remaining) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } else {
        const buffer = new Uint8Array(await response.arrayBuffer());
        const slice = buffer.subarray(0, TEXT_PREVIEW_MAX_BYTES);
        chunks.push(slice);
        total = slice.byteLength;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (!cancelled) {
        setText(decodeTextBytes(merged));
        setBytesRead(total);
      }
    })()
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '文本读取失败，请重试');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [info.contentUrl, retryKey]);

  const isMarkdown = info.extension.toLowerCase() === '.md';
  const isCsv = info.extension.toLowerCase() === '.csv';
  const sanitizedHtml = useMemo(
    () => (isMarkdown ? renderMarkdownSafe(text) : ''),
    [isMarkdown, text],
  );
  const csv = useMemo(() => (isCsv ? parseCsv(text) : null), [isCsv, text]);
  const csvColumns: TableColumnsType<Record<string, string>> = useMemo(() => {
    if (!csv) return [];
    return csv.headers.map((header, index) => ({
      title: header || `列 ${index + 1}`,
      dataIndex: `c${index}`,
      key: `c${index}`,
      ellipsis: true,
    }));
  }, [csv]);
  const csvDataSource = useMemo(
    () =>
      csv?.rows.map((row, rowIndex) => {
        const entry: Record<string, string> = { key: String(rowIndex) };
        row.forEach((cell, colIndex) => {
          entry[`c${colIndex}`] = cell;
        });
        return entry;
      }) ?? [],
    [csv],
  );

  const truncated = info.size > bytesRead || Boolean(csv?.truncated);

  return (
    <div data-preview-type="text" aria-label="文本预览组件">
      {loading ? (
        <Spin description="正在加载文本…">
          <div style={{ height: 160 }} />
        </Spin>
      ) : error ? (
        <Alert
          type="error"
          showIcon
          title="文本加载失败"
          description={error}
          action={
            <Button size="small" onClick={() => setRetryKey((value) => value + 1)}>
              重试
            </Button>
          }
        />
      ) : (
        <>
          {truncated ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              title={`仅预览前 ${formatBytes(bytesRead)}（文件共 ${formatBytes(info.size)}）`}
              description="为避免浏览器卡死，大文本按前 256KB 截断；完整内容请下载源文件查看。"
            />
          ) : null}
          {isMarkdown ? (
            <div
              data-role="markdown-html"
              className="arkiv-markdown-preview"
              dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
            />
          ) : isCsv && csv ? (
            <>
              <Table<Record<string, string>>
                size="small"
                rowKey="key"
                columns={csvColumns}
                dataSource={csvDataSource}
                pagination={false}
                scroll={{ x: true }}
              />
              {csv.truncated ? (
                <Typography.Text type="secondary">
                  表格仅展示前 {csv.rows.length} 行（共 {csv.totalRows} 行）
                </Typography.Text>
              ) : null}
            </>
          ) : (
            <pre
              data-role="plain-text"
              style={{
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: '65vh',
                overflow: 'auto',
                margin: 0,
              }}
            >
              {text}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
