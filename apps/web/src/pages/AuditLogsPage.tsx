/**
 * 操作日志页面（T-12.4 / FR-62 / §6.6）
 * 仅超管可见：时间范围、操作人、操作类型、结果筛选 + 分页 + 中文操作类型文案；
 * 只读无操作列，空状态与中文错误提示；服务端 @SuperAdminOnly() 仍是最终权限控制。
 */
import {
  Alert,
  Button,
  Card,
  DatePicker,
  Empty,
  Input,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  type TableColumnsType,
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import type { AuditLogItem } from '@arkiv/shared';
import { queryAuditLogs } from '../api/audit';
import { ApiError } from '../api/client';
import { useAuth } from '../context/AuthContext';

const AUDIT_ACTION_LABELS: Record<string, string> = {
  LOGIN_SUCCESS: '登录成功',
  LOGIN_FAIL: '登录失败',
  LOGOUT: '登出',
  CHANGE_PASSWORD: '修改密码',
  USER_CREATE: '创建子管理员',
  USER_STATUS_UPDATE: '停用/启用子管理员',
  USER_PASSWORD_RESET: '重置子管理员密码',
  USER_DELETE: '删除子管理员',
  UPLOAD_COMPLETE: '上传完成',
  DOWNLOAD_SUCCESS: '下载成功',
  DOWNLOAD_FAIL: '下载失败',
  RESOURCE_DELETE: '删除资源',
};

const ACTION_OPTIONS = Object.entries(AUDIT_ACTION_LABELS).map(([value, label]) => ({
  value,
  label,
}));

interface Filters {
  actor: string;
  action?: string;
  result?: 'SUCCESS' | 'FAIL';
  range: [Dayjs | null, Dayjs | null] | null;
}

const EMPTY_FILTERS: Filters = { actor: '', action: undefined, result: undefined, range: null };

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dayjs(date).format('YYYY-MM-DD HH:mm:ss');
}

export default function AuditLogsPage() {
  const { user } = useAuth();
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await queryAuditLogs({
        page,
        pageSize,
        actor: filters.actor.trim() || undefined,
        action: filters.action,
        result: filters.result,
        from: filters.range?.[0]?.toISOString(),
        to: filters.range?.[1]?.toISOString(),
      });
      setItems(result.items);
      setTotal(result.total);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载操作日志失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, filters]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: TableColumnsType<AuditLogItem> = [
    {
      title: '时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 170,
      render: (value: string) => formatTime(value),
    },
    {
      title: '操作类型',
      dataIndex: 'action',
      key: 'action',
      width: 170,
      render: (action: string) => (
        <Tag color={action === 'LOGIN_FAIL' || action === 'DOWNLOAD_FAIL' ? 'red' : 'blue'}>
          {AUDIT_ACTION_LABELS[action] ?? action}
        </Tag>
      ),
    },
    {
      title: '操作人',
      dataIndex: 'actor',
      key: 'actor',
      width: 200,
      ellipsis: true,
      render: (actor: string | null, row) => (
        <Typography.Text title={row.userId ?? actor ?? ''}>{actor ?? '—'}</Typography.Text>
      ),
    },
    {
      title: '资源名',
      dataIndex: 'resourceName',
      key: 'resourceName',
      ellipsis: true,
      render: (name: string | null) => name || '—',
    },
    {
      title: 'IP',
      dataIndex: 'ip',
      key: 'ip',
      width: 130,
      render: (ip: string | null) => ip || '—',
    },
    {
      title: '结果',
      dataIndex: 'result',
      key: 'result',
      width: 90,
      render: (result: 'SUCCESS' | 'FAIL') => (
        <Tag color={result === 'SUCCESS' ? 'green' : 'red'}>
          {result === 'SUCCESS' ? '成功' : '失败'}
        </Tag>
      ),
    },
    {
      title: '详情',
      dataIndex: 'detail',
      key: 'detail',
      ellipsis: true,
      render: (detail: string | null) => (
        <Typography.Text type="secondary" title={detail ?? ''}>
          {detail || '—'}
        </Typography.Text>
      ),
    },
  ];

  if (user && user.role !== 'SUPER_ADMIN') {
    return (
      <Alert
        type="warning"
        showIcon
        title="无权查看操作日志"
        description="仅超级管理员可查看系统操作日志。"
      />
    );
  }

  function applyFilters(next: Filters) {
    setFilters(next);
    setPage(1);
  }

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        操作日志
      </Typography.Title>
      <Card size="small">
        <Space wrap size={8}>
          <DatePicker.RangePicker
            value={filters.range}
            onChange={(range) => applyFilters({ ...filters, range })}
            placeholder={['开始时间', '结束时间']}
            aria-label="时间范围"
          />
          <Input
            allowClear
            style={{ width: 180 }}
            placeholder="操作人"
            aria-label="操作人"
            value={filters.actor}
            onChange={(event) => setFilters((prev) => ({ ...prev, actor: event.target.value }))}
            onPressEnter={() => applyFilters(filters)}
          />
          <Select
            allowClear
            style={{ width: 190 }}
            placeholder="操作类型"
            aria-label="操作类型"
            options={ACTION_OPTIONS}
            value={filters.action}
            onChange={(action) => applyFilters({ ...filters, action })}
          />
          <Select
            allowClear
            style={{ width: 120 }}
            placeholder="结果"
            aria-label="结果"
            options={[
              { value: 'SUCCESS', label: '成功' },
              { value: 'FAIL', label: '失败' },
            ]}
            value={filters.result}
            onChange={(result) => applyFilters({ ...filters, result })}
          />
          <Button type="primary" onClick={() => applyFilters(filters)}>
            查询
          </Button>
          <Button onClick={() => applyFilters(EMPTY_FILTERS)}>重置</Button>
        </Space>
      </Card>
      {error ? (
        <Alert
          type="error"
          showIcon
          title={error}
          action={
            <Button size="small" onClick={() => void load()}>
              重试
            </Button>
          }
        />
      ) : null}
      <Card size="small">
        <Table<AuditLogItem>
          rowKey="id"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={items}
          locale={{
            emptyText: (
              <Empty
                description="暂无操作日志，试试调整筛选条件"
                image={Empty.PRESENTED_IMAGE_SIMPLE}
              />
            ),
          }}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            showTotal: (count) => `共 ${count} 条`,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage);
              setPageSize(nextSize);
            },
          }}
        />
      </Card>
    </Space>
  );
}
