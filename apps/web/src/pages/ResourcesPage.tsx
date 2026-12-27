import { Space, Typography } from 'antd';
import UploadFormatHint from '../components/upload/UploadFormatHint';
import UploadStrategyHint from '../components/upload/UploadStrategyHint';

export default function ResourcesPage() {
  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        资源列表
      </Typography.Title>
      <UploadFormatHint />
      <UploadStrategyHint />
      <Typography.Text type="secondary">上传功能与资源列表将在后续任务中开放</Typography.Text>
    </Space>
  );
}
