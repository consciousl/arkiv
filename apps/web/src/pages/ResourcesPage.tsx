/**
 * 资源页（T-4.6 / T-4.8 / FR-15 / FR-60）：
 * 上传面板 + 本次会话最近上传列表；每次上传完成自动刷新列表并展示备注。
 * 服务端分页/筛选/搜索资源列表由阶段 8（T-8.1～T-8.8）接入。
 */
import { useState } from 'react';
import { Card, Empty, Space, Table, Tag, Typography } from 'antd';
import { formatBytes, type DirectUploadResult } from '@arkiv/shared';
import UploadPanel from '../components/upload/UploadPanel';

export default function ResourcesPage() {
  const [recent, setRecent] = useState<DirectUploadResult[]>([]);

  function handleUploaded(result: DirectUploadResult): void {
    setRecent((prev) => [result, ...prev.filter((item) => item.id !== result.id)].slice(0, 20));
  }

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        资源列表
      </Typography.Title>
      <UploadPanel onUploaded={handleUploaded} />
      <Card title={`最近上传（${recent.length}）`} size="small">
        <Table<DirectUploadResult>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={recent}
          locale={{
            emptyText: (
              <Empty description="本次会话暂无上传记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            ),
          }}
          columns={[
            { title: '文件名', dataIndex: 'originalName', ellipsis: true },
            {
              title: '大小',
              dataIndex: 'size',
              width: 110,
              render: (size: number) => formatBytes(size),
            },
            {
              title: '备注',
              dataIndex: 'remark',
              ellipsis: true,
              render: (remark: string) =>
                remark || <Typography.Text type="secondary">—</Typography.Text>,
            },
            {
              title: '上传时间',
              dataIndex: 'createdAt',
              width: 180,
              render: (value: string) => new Date(value).toLocaleString('zh-CN'),
            },
            {
              title: '状态',
              dataIndex: 'instantUpload',
              width: 100,
              render: (instant: boolean) =>
                instant ? <Tag color="blue">秒传</Tag> : <Tag color="success">已上传</Tag>,
            },
          ]}
        />
      </Card>
      <Typography.Text type="secondary">完整资源检索与分页将在后续任务中开放</Typography.Text>
    </Space>
  );
}
