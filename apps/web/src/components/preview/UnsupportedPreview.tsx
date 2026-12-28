import { Button, Empty, Space } from 'antd';
import type { PreviewViewerProps } from './types';

/** 不支持预览的格式（T-9.2 分发；T-9.7 完善图标与下载入口） */
export default function UnsupportedPreview({ info }: PreviewViewerProps) {
  return (
    <div data-preview-type="unsupported" aria-label="无预览组件">
      <Empty
        description={`暂无预览，可下载源文件：${info.originalName}`}
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      >
        <Space>
          <Button type="primary" disabled={!info.actions.download}>
            下载源文件
          </Button>
        </Space>
      </Empty>
    </div>
  );
}
