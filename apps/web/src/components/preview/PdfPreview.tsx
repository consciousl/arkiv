import { Empty } from 'antd';
import type { PreviewViewerProps } from './types';

/** PDF 预览组件入口（T-9.2 分发；pdf.js 按页加载在 T-9.3 实现） */
export default function PdfPreview({ info }: PreviewViewerProps) {
  return (
    <div data-preview-type="pdf" aria-label="PDF 预览组件">
      <Empty
        description={`PDF 预览容器已就绪：${info.originalName}（按页加载将在 T-9.3 实现）`}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    </div>
  );
}
