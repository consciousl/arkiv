import { Alert, Skeleton, Typography } from 'antd';
import { useUploadConfig } from '../../context/UploadConfigContext';

/**
 * T-4.1 / FR-10：由后端配置中心下发的允许格式提示。
 * `accept` 与本文案均基于同一份 allowedExtensions，改配置并重启后同时生效。
 */
export default function UploadFormatHint() {
  const { config, loading, error } = useUploadConfig();

  if (loading) return <Skeleton active paragraph={false} />;
  if (error || !config) {
    return (
      <Alert
        type="warning"
        showIcon
        message="上传格式配置加载失败"
        description={error || '请稍后刷新页面重试'}
      />
    );
  }

  return (
    <Alert
      type="info"
      showIcon
      message={`支持格式：${config.allowedExtensionsHint}`}
      description={
        <Typography.Text type="secondary">
          仅允许上述扩展名；服务端同时校验 MIME 与文件内容头，伪装格式会被拒绝。
        </Typography.Text>
      }
    />
  );
}
