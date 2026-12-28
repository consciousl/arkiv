/**
 * 图片预览（T-9.4 / FR-31）：
 * - 仅按需加载当前图片（鉴权 /content），切换时清空旧 src 释放已解码位图，避免内存持续上涨
 * - 支持缩放（25%～400%、适应窗口）与在当前列表/筛选结果的图片子集中上一张/下一张切换
 */
import { Alert, Button, Space, Typography } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ResourceListItem } from '@arkiv/shared';
import type { PreviewViewerProps } from './types';

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const SCALE_STEP = 0.25;

export default function ImagePreview({ info, siblingItems, goTo }: PreviewViewerProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [scale, setScale] = useState(1);
  const [loadError, setLoadError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  const images = useMemo(() => {
    const fromSiblings = siblingItems.filter((item) => item.category === 'image');
    return fromSiblings.some((item) => item.id === info.id)
      ? fromSiblings
      : [{ id: info.id, category: 'image' } as ResourceListItem];
  }, [siblingItems, info.id]);
  const imageIndex = Math.max(
    0,
    images.findIndex((item) => item.id === info.id),
  );

  useEffect(() => {
    setScale(1);
    setLoadError('');
  }, [info.contentUrl]);

  useEffect(() => {
    return () => {
      // 切换/卸载时解除旧图片引用，促使浏览器及时回收解码后的位图
      if (imgRef.current) imgRef.current.removeAttribute('src');
    };
  }, [info.contentUrl]);

  const changeScale = (delta: number): void => {
    setScale((prev) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number((prev + delta).toFixed(2)))));
  };

  const goImage = (delta: number): void => {
    const target = images[imageIndex + delta];
    if (target) goTo(target.id);
  };

  const src = retryKey > 0 ? `${info.contentUrl}?retry=${retryKey}` : info.contentUrl;

  return (
    <div data-preview-type="image" aria-label="图片预览组件">
      <Space wrap size={12} style={{ marginBottom: 12 }}>
        <Button aria-label="上一张" disabled={imageIndex <= 0} onClick={() => goImage(-1)}>
          上一张
        </Button>
        <Typography.Text data-role="image-position">
          第 {imageIndex + 1} / {images.length} 张
        </Typography.Text>
        <Button
          aria-label="下一张"
          disabled={imageIndex >= images.length - 1}
          onClick={() => goImage(1)}
        >
          下一张
        </Button>
        <Space size={4}>
          <Button
            aria-label="缩小"
            disabled={scale <= MIN_SCALE}
            onClick={() => changeScale(-SCALE_STEP)}
          >
            缩小
          </Button>
          <Typography.Text data-role="image-scale">{Math.round(scale * 100)}%</Typography.Text>
          <Button
            aria-label="放大"
            disabled={scale >= MAX_SCALE}
            onClick={() => changeScale(SCALE_STEP)}
          >
            放大
          </Button>
          <Button aria-label="适应窗口" onClick={() => setScale(1)}>
            适应窗口
          </Button>
        </Space>
      </Space>
      {loadError ? (
        <Alert
          type="error"
          showIcon
          title="图片加载失败"
          description={loadError}
          action={
            <Button
              size="small"
              onClick={() => {
                setLoadError('');
                setRetryKey((value) => value + 1);
              }}
            >
              重试
            </Button>
          }
        />
      ) : (
        <div style={{ overflow: 'auto', maxHeight: '70vh', textAlign: 'center' }}>
          <img
            ref={imgRef}
            data-role="image-canvas"
            aria-label="图片预览"
            src={src}
            alt={info.originalName}
            decoding="async"
            onLoad={() => setLoadError('')}
            onError={() => setLoadError('图片读取失败，可重试或下载源文件')}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: 'center top',
              maxWidth: '100%',
            }}
          />
        </div>
      )}
    </div>
  );
}
