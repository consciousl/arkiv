import { Empty } from 'antd';
import type { PreviewViewerProps } from './types';

/** 视频预览组件入口（T-9.2 分发；HTML5 + Range 播放在 T-9.5 实现） */
export default function VideoPreview({ info }: PreviewViewerProps) {
  return (
    <div data-preview-type="video" aria-label="视频预览组件">
      <Empty
        description={`视频预览容器已就绪：${info.originalName}（HTML5 播放与拖动将在 T-9.5 实现）`}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    </div>
  );
}
