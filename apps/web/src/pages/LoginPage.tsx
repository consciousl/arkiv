import { Card, Typography } from 'antd';

export default function LoginPage() {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 120 }}>
      <Card title="登录" style={{ width: 400 }}>
        <Typography.Paragraph>Arkiv 资源管理系统</Typography.Paragraph>
        <Typography.Paragraph type="secondary">登录表单将在 T-3.8 中实现。</Typography.Paragraph>
      </Card>
    </div>
  );
}
