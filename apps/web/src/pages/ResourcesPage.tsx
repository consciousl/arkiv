import { Space, Typography } from 'antd';
import UploadPanel from '../components/upload/UploadPanel';

export default function ResourcesPage() {
  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        资源列表
      </Typography.Title>
      <UploadPanel />
      <Typography.Text type="secondary">资源列表与检索将在后续任务中开放</Typography.Text>
    </Space>
  );
}
