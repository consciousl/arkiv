import { Empty } from 'antd';
import type { PreviewViewerProps } from './types';

/** 图片预览组件入口（T-9.2 分发；缩放与图片子集切换在 T-9.4 实现） */
export default function ImagePreview({ info }: PreviewViewerProps) {
  return (
    <div data-preview-type="image" aria-label="图片预览组件">
      <Empty
        description={`图片预览容器已就绪：${info.originalName}（缩放与上一张/下一张将在 T-9.4 实现）`}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    </div>
  );
}
