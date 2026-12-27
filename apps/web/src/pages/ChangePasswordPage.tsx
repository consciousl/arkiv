import { Card, Typography } from 'antd';

/** 改密页面占位（T-3.5 提供引导目标；真实改密表单由 T-3.6 实现）。 */
export default function ChangePasswordPage() {
  return (
    <Card title="修改密码" style={{ maxWidth: 520 }}>
      <Typography.Paragraph>修改密码表单将在 T-3.6 中实现。</Typography.Paragraph>
    </Card>
  );
}
