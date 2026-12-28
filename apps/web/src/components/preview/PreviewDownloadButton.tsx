/**
 * 预览页共用「下载源文件」按钮（T-9.8 / FR-38）：
 * - 所有预览类型统一走此组件与同一鉴权下载链路，权限与列表页一致
 * - URL 由 `resourceDownloadUrl` 集中提供，T-10.1 下载接口落地后仅需切换该处
 */
import { Button } from 'antd';
import type { ResourcePreviewInfo } from '@arkiv/shared';
import { resourceDownloadUrl } from '../../api/preview';

interface PreviewDownloadButtonProps {
  info: ResourcePreviewInfo;
  size?: 'small' | 'middle' | 'large';
  type?: 'primary' | 'default';
}

export default function PreviewDownloadButton({
  info,
  size = 'small',
  type = 'primary',
}: PreviewDownloadButtonProps) {
  if (!info.actions.download) {
    return (
      <Button size={size} type={type} disabled aria-label="下载源文件">
        下载源文件
      </Button>
    );
  }
  return (
    <a href={resourceDownloadUrl(info.id)} download={info.originalName} aria-label="下载源文件">
      <Button size={size} type={type}>
        下载源文件
      </Button>
    </a>
  );
}
