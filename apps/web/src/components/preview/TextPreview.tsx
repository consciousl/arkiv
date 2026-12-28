import { Empty } from 'antd';
import type { PreviewViewerProps } from './types';

/** 文本预览组件入口（T-9.2 分发；编码/消毒/CSV 表格化在 T-9.6 实现） */
export default function TextPreview({ info }: PreviewViewerProps) {
  return (
    <div data-preview-type="text" aria-label="文本预览组件">
      <Empty
        description={`文本预览容器已就绪：${info.originalName}（编码、Markdown 消毒与 CSV 表格化将在 T-9.6 实现）`}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    </div>
  );
}
