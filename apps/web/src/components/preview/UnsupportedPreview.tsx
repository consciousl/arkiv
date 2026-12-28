/**
 * 不支持预览的格式（T-9.7 / FR-36 / FR-34）：
 * - Office、压缩包等统一落至此分支，显示文件类型图标 +「暂无预览，可下载源文件」
 * - 下载按钮由预览容器共用 `PreviewDownloadButton` 提供，保持同一鉴权链路
 */
import {
  FileExcelOutlined,
  FileOutlined,
  FilePptOutlined,
  FileWordOutlined,
  FileZipOutlined,
} from '@ant-design/icons';
import { Empty, Space, Typography } from 'antd';
import {
  FILE_CATEGORY_LABELS,
  FileCategory,
  formatBytes,
  getFileCategoryByExtension,
} from '@arkiv/shared';
import type { PreviewViewerProps } from './types';

const CATEGORY_ICONS: Partial<Record<FileCategory, typeof FileOutlined>> = {
  [FileCategory.WORD]: FileWordOutlined,
  [FileCategory.EXCEL]: FileExcelOutlined,
  [FileCategory.PPT]: FilePptOutlined,
  [FileCategory.ARCHIVE]: FileZipOutlined,
};

export default function UnsupportedPreview({ info }: PreviewViewerProps) {
  const category = getFileCategoryByExtension(info.extension);
  const Icon = (category ? CATEGORY_ICONS[category] : undefined) ?? FileOutlined;
  const typeLabel = category ? FILE_CATEGORY_LABELS[category] : '文件';

  return (
    <div data-preview-type="unsupported" aria-label="无预览组件">
      <Empty
        image={<Icon style={{ fontSize: 64, color: '#8c8c8c' }} />}
        description={
          <Space orientation="vertical" size={4} align="center">
            <Typography.Text strong>暂无预览，可下载源文件</Typography.Text>
            <Typography.Text type="secondary">
              {typeLabel} · {info.originalName}（{formatBytes(info.size)}）
            </Typography.Text>
          </Space>
        }
      />
    </div>
  );
}
