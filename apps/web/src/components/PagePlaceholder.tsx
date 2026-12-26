import { Card, Empty, Typography } from 'antd';

interface Props {
  title: string;
  description: string;
  task: string;
}

/** 阶段 0 的中文空壳页：说明该页面由哪个任务号实现，避免空白页无提示（§6.6）。 */
export default function PagePlaceholder({ title, description, task }: Props) {
  return (
    <Card title={title}>
      <Empty description={description} />
      <Typography.Paragraph type="secondary" style={{ textAlign: 'center' }}>
        该页面将在 {task} 中实现。
      </Typography.Paragraph>
    </Card>
  );
}
