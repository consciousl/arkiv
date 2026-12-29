/**
 * 子管理员管理页（T-3.8 / FR-05 / §6.6）
 * 列表分页与筛选、创建、停用/启用、重置密码；敏感操作二次确认；
 * 初始密码仅在响应中展示一次；空状态与中文错误提示具体可操作。
 * 服务端仍以 @SuperAdminOnly() 强制鉴权，前端角色判断仅用于交互。
 */
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  type TableColumnsType,
} from 'antd';
import { useCallback, useEffect, useState } from 'react';
import type { AdminUserItem } from '@arkiv/shared';
import {
  createAdminUser,
  deleteAdminUser,
  listAdminUsers,
  resetUserPassword,
  updateUserStatus,
} from '../api/admin-users';
import { ApiError } from '../api/client';
import { useAuth } from '../context/AuthContext';

interface CreateFormValues {
  username: string;
  initialPassword?: string;
}

interface PendingConfirm {
  title: string;
  content: string;
  okText: string;
  danger?: boolean;
  action: () => Promise<void>;
}

interface ForceDeleteTarget {
  record: AdminUserItem;
  resourceCount: number;
  uploadTaskCount: number;
}

function parseDeleteImpact(
  details: unknown,
): { resourceCount: number; uploadTaskCount: number } | null {
  if (!details || typeof details !== 'object') return null;
  const data = details as {
    requiresForce?: unknown;
    resourceCount?: unknown;
    uploadTaskCount?: unknown;
  };
  if (
    data.requiresForce !== true ||
    typeof data.resourceCount !== 'number' ||
    typeof data.uploadTaskCount !== 'number'
  ) {
    return null;
  }
  return { resourceCount: data.resourceCount, uploadTaskCount: data.uploadTaskCount };
}

function formatTime(value: string | null): string {
  if (!value) return '从未登录';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN');
}

export default function AdminUsersPage() {
  const { user } = useAuth();
  const [items, setItems] = useState<AdminUserItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [keyword, setKeyword] = useState('');
  const [status, setStatus] = useState<'ACTIVE' | 'DISABLED' | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createForm] = Form.useForm<CreateFormValues>();
  const [initialPasswordOnce, setInitialPasswordOnce] = useState<{
    username: string;
    password: string;
    action: string;
  } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const [forceTarget, setForceTarget] = useState<ForceDeleteTarget | null>(null);
  const [forcing, setForcing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await listAdminUsers({
        page,
        pageSize,
        keyword: keyword.trim() || undefined,
        status,
      });
      setItems(result.items);
      setTotal(result.total);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '加载账号列表失败，请稍后重试');
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, keyword, status]);

  useEffect(() => {
    if (user?.role === 'SUPER_ADMIN') void load();
  }, [load, user?.role]);

  if (user?.role !== 'SUPER_ADMIN') {
    return <Alert type="warning" showIcon title="无权限访问账号管理：仅超级管理员可管理子管理员" />;
  }

  const handleCreate = async (values: CreateFormValues) => {
    setCreating(true);
    setCreateError('');
    try {
      const result = await createAdminUser({
        username: values.username.trim(),
        ...(values.initialPassword ? { initialPassword: values.initialPassword } : {}),
      });
      setCreateOpen(false);
      createForm.resetFields();
      setInitialPasswordOnce({
        username: result.user.username,
        password: result.initialPassword,
        action: '创建',
      });
      await load();
    } catch (err) {
      // 错误提示展示在新建弹窗内，避免弹窗遮挡页面顶部提示导致用户看不到失败原因
      setCreateError(err instanceof ApiError ? err.message : '创建账号失败，请稍后重试');
    } finally {
      setCreating(false);
    }
  };

  const confirmStatus = (record: AdminUserItem) => {
    const next = record.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
    setPendingConfirm({
      title:
        next === 'DISABLED'
          ? `确认停用账号「${record.username}」？`
          : `确认启用账号「${record.username}」？`,
      content:
        next === 'DISABLED'
          ? '停用后该账号的所有登录会话立即失效且无法登录，已有资源不会被删除。'
          : '启用后该账号可使用原密码登录（如已重置密码则须使用新的初始密码）。',
      okText: next === 'DISABLED' ? '确认停用' : '确认启用',
      action: async () => {
        await updateUserStatus(record.id, next);
        await load();
      },
    });
  };

  const confirmReset = (record: AdminUserItem) => {
    setPendingConfirm({
      title: `确认重置「${record.username}」的密码？`,
      content: '重置后旧密码与所有登录会话立即失效，新初始密码仅显示一次，请妥善转交该用户。',
      okText: '确认重置',
      action: async () => {
        const result = await resetUserPassword(record.id);
        setInitialPasswordOnce({
          username: result.user.username,
          password: result.initialPassword,
          action: '重置密码',
        });
        await load();
      },
    });
  };

  const runConfirmed = async () => {
    if (!pendingConfirm) return;
    setConfirming(true);
    setError('');
    try {
      await pendingConfirm.action();
      setPendingConfirm(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败，请稍后重试');
      setPendingConfirm(null);
    } finally {
      setConfirming(false);
    }
  };

  const confirmDelete = (record: AdminUserItem) => {
    setPendingConfirm({
      title: `确认删除账号「${record.username}」？`,
      content:
        '删除后该账号立即无法登录且不可恢复，历史操作日志仍会保留；如该账号名下有资源或未完成上传任务，会再提示并要求确认是否强制删除。',
      okText: '确认删除',
      danger: true,
      action: async () => {
        try {
          await deleteAdminUser(record.id, false);
          setNotice(`已删除子管理员「${record.username}」`);
          await load();
        } catch (err) {
          const impact =
            err instanceof ApiError && err.status === 409 ? parseDeleteImpact(err.details) : null;
          if (impact) {
            setForceTarget({ record, ...impact });
            return;
          }
          throw err;
        }
      },
    });
  };

  const runForceDelete = async () => {
    if (!forceTarget) return;
    setForcing(true);
    setError('');
    try {
      await deleteAdminUser(forceTarget.record.id, true);
      setNotice(
        `已强制删除子管理员「${forceTarget.record.username}」（清理资源 ${forceTarget.resourceCount} 个、上传任务 ${forceTarget.uploadTaskCount} 个）`,
      );
      setForceTarget(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '删除失败，请稍后重试');
      setForceTarget(null);
    } finally {
      setForcing(false);
    }
  };

  const columns: TableColumnsType<AdminUserItem> = [
    { title: '账号', dataIndex: 'username', key: 'username' },
    {
      title: '角色',
      dataIndex: 'role',
      key: 'role',
      render: (role: AdminUserItem['role']) => (role === 'SUPER_ADMIN' ? '超级管理员' : '子管理员'),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      render: (value: AdminUserItem['status']) => (
        <Tag color={value === 'ACTIVE' ? 'green' : 'red'}>
          {value === 'ACTIVE' ? '启用' : '停用'}
        </Tag>
      ),
    },
    {
      title: '待改密',
      dataIndex: 'mustChangePassword',
      key: 'mustChangePassword',
      render: (value: boolean) => (value ? '是' : '否'),
    },
    {
      title: '最后登录',
      dataIndex: 'lastLoginAt',
      key: 'lastLoginAt',
      render: (value: string | null) => formatTime(value),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      render: (value: string) => formatTime(value),
    },
    {
      title: '操作',
      key: 'actions',
      render: (_, record) => (
        <Space>
          <Button
            size="small"
            disabled={record.id === user?.id}
            onClick={() => confirmStatus(record)}
          >
            {record.status === 'ACTIVE' ? '停用' : '启用'}
          </Button>
          <Button
            size="small"
            type="link"
            disabled={record.id === user?.id}
            onClick={() => confirmReset(record)}
          >
            重置密码
          </Button>
          {record.role === 'SUB_ADMIN' && (
            <Button size="small" type="link" danger onClick={() => confirmDelete(record)}>
              删除
            </Button>
          )}
        </Space>
      ),
    },
  ];

  return (
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        子管理员管理
      </Typography.Title>
      {error && <Alert type="error" showIcon title={error} />}
      {notice && (
        <Alert type="success" showIcon closable onClose={() => setNotice('')} title={notice} />
      )}
      {initialPasswordOnce && (
        <Alert
          type="success"
          showIcon
          closable
          onClose={() => setInitialPasswordOnce(null)}
          title={`账号「${initialPasswordOnce.username}」${initialPasswordOnce.action}成功：初始密码 ${initialPasswordOnce.password}（仅显示一次，请妥善转交）`}
        />
      )}
      <Card>
        <Space wrap style={{ marginBottom: 16 }}>
          <Input.Search
            allowClear
            placeholder="搜索账号"
            style={{ width: 220 }}
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setPage(1);
            }}
            onSearch={() => {
              setPage(1);
              void load();
            }}
          />
          <Select
            allowClear
            placeholder="状态筛选"
            style={{ width: 140 }}
            value={status}
            options={[
              { label: '启用', value: 'ACTIVE' },
              { label: '停用', value: 'DISABLED' },
            ]}
            onChange={(value) => {
              setStatus(value);
              setPage(1);
            }}
          />
          <Button onClick={() => void load()}>刷新</Button>
          <Button
            type="primary"
            onClick={() => {
              setError('');
              setCreateError('');
              setCreateOpen(true);
            }}
          >
            新建子管理员
          </Button>
        </Space>
        <Table<AdminUserItem>
          rowKey="id"
          columns={columns}
          dataSource={items}
          loading={loading}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage);
              setPageSize(nextSize);
            },
          }}
          locale={{ emptyText: '暂无符合条件的账号，可调整筛选条件或新建子管理员' }}
        />
      </Card>

      <Modal
        title="新建子管理员"
        open={createOpen}
        okText="创建"
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void createForm.submit()}
        onCancel={() => {
          setCreateError('');
          setCreateOpen(false);
        }}
      >
        {createError && (
          <Alert type="error" showIcon title={createError} style={{ marginBottom: 12 }} />
        )}
        <Form form={createForm} layout="vertical" onFinish={(values) => void handleCreate(values)}>
          <Form.Item
            label="账号"
            name="username"
            rules={[
              { required: true, message: '请输入子管理员账号' },
              {
                pattern: /^[A-Za-z0-9_.-]{3,64}$/,
                message: '账号须为 3～64 位字母、数字、下划线、点或连字符',
              },
            ]}
          >
            <Input placeholder="3～64 位字母、数字、下划线、点或连字符" />
          </Form.Item>
          <Form.Item
            label="初始密码（可选）"
            name="initialPassword"
            extra="留空由系统生成合规随机密码；如填写须为 8～128 位，且至少包含大写字母、小写字母、数字、特殊字符中的三类，不能包含空白字符或账号名；创建成功后仅显示一次。"
            rules={[
              ({ getFieldValue }) => ({
                validator(_, value: string | undefined) {
                  if (!value) return Promise.resolve();
                  if (value.length < 8 || value.length > 128) {
                    return Promise.reject(new Error('初始密码长度须为 8～128 位'));
                  }
                  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9\s]/].filter((re) =>
                    re.test(value),
                  ).length;
                  if (classes < 3) {
                    return Promise.reject(
                      new Error('初始密码须至少包含大写字母、小写字母、数字、特殊字符中的三类'),
                    );
                  }
                  if (/\s/.test(value)) {
                    return Promise.reject(new Error('初始密码不能包含空白字符'));
                  }
                  const username = String(getFieldValue('username') ?? '').trim();
                  if (
                    username.length >= 3 &&
                    value.toLowerCase().includes(username.toLowerCase())
                  ) {
                    return Promise.reject(new Error('初始密码不能包含账号名'));
                  }
                  return Promise.resolve();
                },
              }),
            ]}
          >
            <Input.Password placeholder="留空自动生成" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={pendingConfirm?.title ?? ''}
        open={pendingConfirm !== null}
        okText={pendingConfirm?.okText ?? '确认'}
        cancelText="取消"
        okButtonProps={{ danger: pendingConfirm?.danger === true }}
        confirmLoading={confirming}
        onOk={() => void runConfirmed()}
        onCancel={() => setPendingConfirm(null)}
      >
        <Typography.Paragraph>{pendingConfirm?.content}</Typography.Paragraph>
      </Modal>

      <Modal
        title={forceTarget ? `强制删除账号「${forceTarget.record.username}」？` : ''}
        open={forceTarget !== null}
        okText="强制删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={forcing}
        onOk={() => void runForceDelete()}
        onCancel={() => setForceTarget(null)}
      >
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title="该账号名下仍有数据，删除需二次确认"
          description={
            forceTarget
              ? `该子管理员名下有 ${forceTarget.resourceCount} 个资源、${forceTarget.uploadTaskCount} 个未完成上传任务。强制删除将永久删除其全部资源及磁盘文件，并清理未完成的上传任务与临时分片，操作不可恢复；与其他账号共享的物理文件仅移除该账号的引用。`
              : ''
          }
        />
        <Typography.Paragraph>
          如只是暂时禁止该账号登录，建议取消后改用「停用」，以保留其资源与上传任务。
        </Typography.Paragraph>
      </Modal>
    </Space>
  );
}
