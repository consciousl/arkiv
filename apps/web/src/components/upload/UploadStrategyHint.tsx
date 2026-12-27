import { Typography } from 'antd';
import { formatBytes } from '@arkiv/shared';
import { useUploadConfig } from '../../context/UploadConfigContext';

/** T-4.2 / FR-12：按后端下发阈值展示直传/分片分流与单文件上限 */
export default function UploadStrategyHint() {
  const { config } = useUploadConfig();
  if (!config) return null;

  return (
    <Typography.Text type="secondary">
      单文件 ≤ {formatBytes(config.chunkThresholdBytes)} 直传；超过{' '}
      {formatBytes(config.chunkThresholdBytes)} 自动分片（每片 {formatBytes(config.chunkSizeBytes)}
      ，并发 {config.chunkConcurrency}）；单文件上限 {formatBytes(config.maxFileSizeBytes)}。
    </Typography.Text>
  );
}
