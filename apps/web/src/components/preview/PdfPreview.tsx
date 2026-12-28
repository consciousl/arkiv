/**
 * PDF 预览（T-9.3 / FR-30 / §6.3）：
 * - pdf.js 通过鉴权 /content 接口按 Range 分块读取（disableAutoFetch + rangeChunkSize），
 *   不整文件下载到前端；仅渲染当前页，首屏只取第一页所需字节
 * - 支持翻页、跳页、缩放；切换资源或卸载时销毁文档与渲染任务
 */
import { Alert, Button, InputNumber, Space, Spin, Typography } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

import type { PreviewViewerProps } from './types';

// 浏览器端使用 Vite 打包的 worker URL；Node/SSR 环境交由 pdf.js 自动加载 fake worker
if (typeof Worker !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
}

const RANGE_CHUNK_SIZE = 64 * 1024;
const MIN_SCALE = 0.5;
const MAX_SCALE = 2.5;
const SCALE_STEP = 0.25;

export default function PdfPreview({ info }: PreviewViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1);
  const [jumpTo, setJumpTo] = useState(1);
  const [loadingDoc, setLoadingDoc] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadingDoc(true);
    setError('');
    setDoc(null);
    setPage(1);
    setJumpTo(1);
    setNumPages(0);

    const baseUrl = globalThis.document?.baseURI || globalThis.location?.href;
    const contentUrl = baseUrl ? new URL(info.contentUrl, baseUrl).toString() : info.contentUrl;
    const loadingTask = pdfjsLib.getDocument({
      url: contentUrl,
      withCredentials: true,
      disableAutoFetch: true,
      // 关闭整文件流式下载，强制 pdf.js 先探测 Accept-Ranges 后改用 Range 分块加载
      disableStream: true,
      rangeChunkSize: RANGE_CHUNK_SIZE,
      useSystemFonts: true,
    });

    loadingTask.promise
      .then((loaded) => {
        if (cancelled) {
          void loaded.destroy().catch(() => undefined);
          return;
        }
        docRef.current = loaded;
        setDoc(loaded);
        setNumPages(loaded.numPages);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'PDF 加载失败，请重试');
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      void loadingTask.destroy().catch(() => undefined);
      const current = docRef.current;
      docRef.current = null;
      if (current) void current.destroy().catch(() => undefined);
    };
  }, [info.contentUrl, retryKey]);

  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!canvas) return;

    setRendering(true);
    doc
      .getPage(page)
      .then((pdfPage) => {
        if (cancelled) return;
        const viewport = pdfPage.getViewport({ scale });
        const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('浏览器不支持 Canvas 2D 渲染');
        const renderTask = pdfPage.render({
          canvasContext: context,
          canvas,
          viewport: viewport.clone({ scale: scale * ratio }),
        });
        renderTaskRef.current = renderTask;
        return renderTask.promise;
      })
      .catch((err: unknown) => {
        if (!cancelled && err instanceof Error && err.name !== 'RenderingCancelledException') {
          setError(err.message);
        }
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
    };
  }, [doc, page, scale]);

  const changePage = useCallback(
    (next: number) => {
      if (numPages <= 0) return;
      const bounded = Math.min(Math.max(1, next), numPages);
      setPage(bounded);
      setJumpTo(bounded);
    },
    [numPages],
  );

  const changeScale = useCallback((delta: number) => {
    setScale((prev) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number((prev + delta).toFixed(2)))));
  }, []);

  return (
    <div data-preview-type="pdf" aria-label="PDF 预览组件">
      <Space wrap size={12} style={{ marginBottom: 12 }}>
        <Button aria-label="上一页" disabled={page <= 1} onClick={() => changePage(page - 1)}>
          上一页
        </Button>
        <Typography.Text data-role="pdf-page-info">
          第 {page} / {numPages || '—'} 页
        </Typography.Text>
        <Button
          aria-label="下一页"
          disabled={numPages === 0 || page >= numPages}
          onClick={() => changePage(page + 1)}
        >
          下一页
        </Button>
        <Space size={4}>
          <InputNumber
            aria-label="跳转页码"
            min={1}
            max={numPages || 1}
            value={jumpTo}
            onChange={(value) => setJumpTo(Number(value ?? 1))}
            style={{ width: 76 }}
          />
          <Button aria-label="跳页" onClick={() => changePage(jumpTo)} disabled={numPages === 0}>
            跳转
          </Button>
        </Space>
        <Space size={4}>
          <Button
            aria-label="缩小"
            onClick={() => changeScale(-SCALE_STEP)}
            disabled={scale <= MIN_SCALE}
          >
            缩小
          </Button>
          <Typography.Text data-role="pdf-scale">{Math.round(scale * 100)}%</Typography.Text>
          <Button
            aria-label="放大"
            onClick={() => changeScale(SCALE_STEP)}
            disabled={scale >= MAX_SCALE}
          >
            放大
          </Button>
        </Space>
      </Space>
      {error ? (
        <Alert
          type="error"
          showIcon
          title="PDF 预览失败"
          description={error}
          action={
            <Button size="small" onClick={() => setRetryKey((value) => value + 1)}>
              重试
            </Button>
          }
        />
      ) : loadingDoc ? (
        <Spin description="正在加载 PDF…">
          <div style={{ height: 240 }} />
        </Spin>
      ) : (
        <div style={{ overflow: 'auto', textAlign: 'center' }}>
          <canvas ref={canvasRef} data-role="pdf-canvas" aria-label="PDF 页面画布" />
          {rendering ? <Typography.Text type="secondary">正在渲染页面…</Typography.Text> : null}
        </div>
      )}
    </div>
  );
}
