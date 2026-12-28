/**
 * 资源列表页（T-8.6 / FR-20 / §6.6）：
 * AntD Table 类型图标、大小、时间、上传者、备注、操作列（预览/下载/删除），
 * 支持关键字搜索、类型/上传者/时间筛选、三字段排序、分页器、中文空状态与失败重试。
 * 服务端分页/筛选/搜索/排序由 T-8.1～T-8.5 提供；操作列按服务端返回的 actions 计算显隐/禁用。
 */
import {
  Alert,
  Button,
  Card,
  DatePicker,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
  type TableColumnsType,
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FILE_CATEGORY_LABELS,
  FileCategory,
  formatBytes,
  type DirectUploadResult,
  type ResourceListItem,
  type ResourceListQuery,
  type ResourceSortBy,
  type ResourceSortOrder,
  type ResourceUploaderItem,
} from '@arkiv/shared';
import { listResourceUploaders, listResources } from '../api/resources';
import { batchDeleteResources, deleteResource } from '../api/resources-delete';
import { resourceDownloadUrl } from '../api/preview';
import { ApiError } from '../api/client';
import UploadPanel from '../components/upload/UploadPanel';

const CATEGORY_COLORS: Record<string, string> = {
  [FileCategory.PDF]: 'red',
  [FileCategory.WORD]: 'blue',
  [FileCategory.EXCEL]: 'green',
  [FileCategory.PPT]: 'orange',
  [FileCategory.IMAGE]: 'purple',
  [FileCategory.VIDEO]: 'cyan',
  [FileCategory.ARCHIVE]: 'gold',
  [FileCategory.TEXT]: 'default',
  OTHER: 'default',
};

const CATEGORY_OPTIONS = [
  ...Object.values(FileCategory).map((value) => ({
    value,
    label: FILE_CATEGORY_LABELS[value],
  })),
  { value: 'OTHER', label: '其他' },
];

interface FilterState {
  keyword: string;
  category: FileCategory | 'OTHER' | undefined;
  uploaderId: string | undefined;
  range: [Dayjs, Dayjs] | null;
  sortBy: ResourceSortBy;
  order: ResourceSortOrder;
}

const DEFAULT_FILTERS: FilterState = {
  keyword: '',
  category: undefined,
  uploaderId: undefined,
  range: null,
  sortBy: 'createdAt',
  order: 'desc',
};

function buildQuery(
  filters: FilterState,
  page: number,
  pageSize: number,
  cursor?: string,
): ResourceListQuery {
  return {
    page: cursor ? undefined : page,
    pageSize,
    cursor,
    keyword: filters.keyword.trim() || undefined,
    category: filters.category,
    uploaderId: filters.uploaderId,
    from: filters.range?.[0]?.toISOString(),
    to: filters.range?.[1]?.toISOString(),
    sortBy: filters.sortBy,
    order: filters.order,
  };
}

function sortOrderOf(
  sortBy: ResourceSortBy,
  order: ResourceSortOrder,
  field: ResourceSortBy,
): 'ascend' | 'descend' | null {
  return sortBy === field ? (order === 'asc' ? 'ascend' : 'descend') : null;
}

export default function ResourcesPage() {
  const navigate = useNavigate();
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const [keywordInput, setKeywordInput] = useState('');
  const [uploaders, setUploaders] = useState<ResourceUploaderItem[]>([]);
  const [uploadersError, setUploadersError] = useState('');
  const [items, setItems] = useState<ResourceListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryState, setRetryState] = useState<{
    page: number;
    pageSize: number;
    filters: FilterState;
    cursors: Record<number, string | null>;
  } | null>(null);
  // 已获取的游标缓存：page 1 为 null，page N 为 page N-1 返回的 nextCursor
  const [cursorByPage, setCursorByPage] = useState<Record<number, string | null>>({ 1: null });
  // 跨页保留选择：按 id 缓存已选行，用于计算批量操作权限
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([]);
  const [selectedRowsMap, setSelectedRowsMap] = useState<Record<string, ResourceListItem>>({});
  const [recent, setRecent] = useState<DirectUploadResult[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'single'; item: ResourceListItem } | { kind: 'batch'; items: ResourceListItem[] } | null
  >(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(
    async (
      targetPage: number,
      nextPageSize: number,
      nextFilters: FilterState,
      cursorMap: Record<number, string | null> = cursorByPage,
    ) => {
      setLoading(true);
      setError('');
      setRetryState({
        page: targetPage,
        pageSize: nextPageSize,
        filters: nextFilters,
        cursors: cursorMap,
      });
      try {
        const knownCursor = cursorMap[targetPage];
        const cursor = targetPage === 1 ? undefined : (knownCursor ?? undefined);
        const result = await listResources(
          buildQuery(nextFilters, targetPage, nextPageSize, cursor),
        );
        setItems(result.items);
        setTotal(result.total);
        setPage(targetPage);
        setPageSize(nextPageSize);
        setCursorByPage((prev) => ({
          ...prev,
          [targetPage]: cursor ?? null,
          [targetPage + 1]: result.nextCursor,
        }));
      } catch (err) {
        setError(err instanceof ApiError ? err.message : '加载资源列表失败，请重试');
      } finally {
        setLoading(false);
      }
    },
    [cursorByPage],
  );

  useEffect(() => {
    void load(1, pageSize, DEFAULT_FILTERS, { 1: null });
    void listResourceUploaders()
      .then((list) => {
        setUploaders(list);
        setUploadersError('');
      })
      .catch((err: unknown) => {
        setUploaders([]);
        setUploadersError(
          err instanceof ApiError
            ? `上传者列表加载失败：${err.message}`
            : '上传者列表加载失败，请刷新页面重试',
        );
      });
    // 仅在首次挂载时加载首页与上传者下拉
  }, []);

  function clearSelection(): void {
    setSelectedRowKeys([]);
    setSelectedRowsMap({});
  }

  function applyFilters(patch: Partial<FilterState>): void {
    const next = { ...filters, ...patch };
    const cursors: Record<number, string | null> = { 1: null };
    setFilters(next);
    setCursorByPage(cursors);
    clearSelection();
    void load(1, pageSize, next, cursors);
  }

  function resetFilters(): void {
    setKeywordInput('');
    setFilters(DEFAULT_FILTERS);
    clearSelection();
    const cursors: Record<number, string | null> = { 1: null };
    setCursorByPage(cursors);
    void load(1, pageSize, DEFAULT_FILTERS, cursors);
  }

  function handleUploaded(result: DirectUploadResult): void {
    setRecent((prev) => [result, ...prev.filter((item) => item.id !== result.id)].slice(0, 20));
    const cursors: Record<number, string | null> = { 1: null };
    setCursorByPage(cursors);
    void load(1, pageSize, filters, cursors);
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      if (deleteTarget.kind === 'single') {
        const result = await deleteResource(deleteTarget.item.id);
        void message.success(
          result.fileDeleted
            ? `已删除「${result.originalName}」`
            : `已删除「${result.originalName}」（仅移除引用，共享文件保留）`,
        );
      } else {
        const result = await batchDeleteResources(deleteTarget.items.map((item) => item.id));
        const reasons = result.items
          .filter((item) => item.status !== 'deleted')
          .map((item) => item.message);
        if (result.failed === 0) {
          void message.success(`已删除 ${result.succeeded} 项资源`);
        } else if (result.succeeded === 0) {
          void message.error(`删除失败 ${result.failed} 项：${reasons.slice(0, 3).join('；')}`);
        } else {
          void message.warning(
            `成功 ${result.succeeded} 项，失败 ${result.failed} 项：${reasons.slice(0, 5).join('；')}`,
          );
        }
      }
      setDeleteTarget(null);
      clearSelection();
      const cursors: Record<number, string | null> = { 1: null };
      setCursorByPage(cursors);
      void load(1, pageSize, filters, cursors);
    } catch (err) {
      void message.error(err instanceof ApiError ? err.message : '删除失败，请稍后重试');
    } finally {
      setDeleting(false);
    }
  }

  const selectedItems = selectedRowKeys
    .map((id) => selectedRowsMap[id])
    .filter((item): item is ResourceListItem => Boolean(item));
  const deletableCount = selectedItems.filter((item) => item.actions.delete).length;
  const canBatchDelete = selectedItems.length > 0 && deletableCount === selectedItems.length;

  const columns: TableColumnsType<ResourceListItem> = [
    {
      title: '文件名',
      dataIndex: 'originalName',
      key: 'originalName',
      ellipsis: true,
      sorter: true,
      sortOrder: sortOrderOf(filters.sortBy, filters.order, 'originalName'),
      render: (name: string, row) => (
        <Space size={8}>
          <Tag color={CATEGORY_COLORS[row.category] ?? 'default'} style={{ marginInlineEnd: 0 }}>
            {row.category === 'OTHER'
              ? '文件'
              : (FILE_CATEGORY_LABELS[row.category as FileCategory] ?? row.extension)}
          </Tag>
          <Typography.Text strong title={name}>
            {name}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 110,
      sorter: true,
      sortOrder: sortOrderOf(filters.sortBy, filters.order, 'size'),
      render: (size: number) => formatBytes(size),
    },
    {
      title: '上传者',
      dataIndex: 'uploaderName',
      key: 'uploaderName',
      width: 150,
      ellipsis: true,
    },
    {
      title: '上传时间',
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 180,
      sorter: true,
      sortOrder: sortOrderOf(filters.sortBy, filters.order, 'createdAt'),
      render: (value: string) => dayjs(value).format('YYYY-MM-DD HH:mm:ss'),
    },
    {
      title: '备注',
      dataIndex: 'remark',
      key: 'remark',
      ellipsis: true,
      render: (remark: string) => remark || <Typography.Text type="secondary">—</Typography.Text>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 180,
      render: (_, row) => (
        <Space size={4}>
          <Button
            type="link"
            size="small"
            disabled={!row.actions.preview}
            onClick={() =>
              navigate(`/resources/${encodeURIComponent(row.id)}/preview`, {
                state: { siblingIds: items.map((item) => item.id), siblingItems: items },
              })
            }
          >
            预览
          </Button>
          {row.actions.download ? (
            <a
              href={resourceDownloadUrl(row.id)}
              download={row.originalName}
              aria-label="下载源文件"
            >
              <Button type="link" size="small">
                下载
              </Button>
            </a>
          ) : (
            <Button type="link" size="small" disabled>
              下载
            </Button>
          )}
          {row.actions.delete ? (
            <Button
              type="link"
              size="small"
              danger
              onClick={() => setDeleteTarget({ kind: 'single', item: row })}
            >
              删除
            </Button>
          ) : null}
        </Space>
      ),
    },
  ];

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Typography.Title level={4} style={{ margin: 0 }}>
        资源列表
      </Typography.Title>
      <UploadPanel onUploaded={handleUploaded} />
      <Card size="small">
        <Space wrap size={8} style={{ width: '100%' }}>
          <Input.Search
            aria-label="搜索文件名或备注"
            placeholder="搜索文件名或备注"
            allowClear
            style={{ width: 260 }}
            value={keywordInput}
            onChange={(event) => setKeywordInput(event.target.value)}
            onSearch={(value) => applyFilters({ keyword: value })}
          />
          <Select
            aria-label="文件类型"
            placeholder="全部类型"
            allowClear
            style={{ width: 140 }}
            options={CATEGORY_OPTIONS}
            value={filters.category}
            onChange={(value) => applyFilters({ category: value })}
          />
          <Select
            aria-label="上传者"
            placeholder="全部上传者"
            allowClear
            style={{ width: 180 }}
            options={uploaders.map((item) => ({ value: item.id, label: item.username }))}
            value={filters.uploaderId}
            onChange={(value) => applyFilters({ uploaderId: value })}
            notFoundContent={uploadersError || '暂无上传者'}
          />
          <DatePicker.RangePicker
            showTime
            placeholder={['开始时间', '结束时间']}
            value={filters.range}
            onChange={(value) =>
              applyFilters({
                range: value && value[0] && value[1] ? [value[0], value[1]] : null,
              })
            }
          />
          <Button onClick={resetFilters}>重置筛选</Button>
        </Space>
      </Card>
      {error ? (
        <Alert
          type="error"
          showIcon
          title="资源列表加载失败"
          description={error}
          action={
            <Button
              size="small"
              onClick={() =>
                retryState &&
                void load(
                  retryState.page,
                  retryState.pageSize,
                  retryState.filters,
                  retryState.cursors,
                )
              }
            >
              重试
            </Button>
          }
        />
      ) : null}
      {selectedRowKeys.length > 0 ? (
        <Alert
          type="info"
          showIcon
          title={`已选择 ${selectedRowKeys.length} 项`}
          description={
            canBatchDelete
              ? '所选资源均可删除（删除不可恢复，需二次确认）'
              : `其中 ${deletableCount} 项可删除；仅超级管理员或资源上传者可删除`
          }
          action={
            <Space>
              <Button size="small" onClick={clearSelection}>
                清空选择
              </Button>
              <Button
                size="small"
                danger
                disabled={!canBatchDelete}
                onClick={() => setDeleteTarget({ kind: 'batch', items: selectedItems })}
              >
                批量删除
              </Button>
            </Space>
          }
        />
      ) : null}
      <Table<ResourceListItem>
        rowKey="id"
        size="small"
        loading={loading}
        columns={columns}
        dataSource={items}
        rowSelection={{
          type: 'checkbox',
          selectedRowKeys,
          preserveSelectedRowKeys: true,
          getCheckboxProps: (row) => ({ disabled: !row.actions.delete }),
          onChange: (keys, rows) => {
            const ids = keys.map(String);
            setSelectedRowKeys(ids);
            setSelectedRowsMap((prev) => {
              const next = { ...prev };
              for (const row of rows) next[row.id] = row;
              for (const id of ids) {
                if (!next[id]) {
                  const visible = items.find((item) => item.id === id);
                  if (visible) next[id] = visible;
                }
              }
              for (const id of Object.keys(next)) {
                if (!ids.includes(id)) delete next[id];
              }
              return next;
            });
          },
        }}
        locale={{
          emptyText: (
            <Empty
              description="暂无资源，试试调整筛选条件或上传文件"
              image={Empty.PRESENTED_IMAGE_SIMPLE}
            />
          ),
        }}
        onChange={(pagination, _filters, sorter) => {
          const active = Array.isArray(sorter) ? sorter[0] : sorter;
          if (active && active.order) {
            const field = active.field as ResourceSortBy;
            const order: ResourceSortOrder = active.order === 'ascend' ? 'asc' : 'desc';
            // 翻页/改每页条数时 AntD 也会带上当前 sorter，仅在排序真正变化时重置到第 1 页
            if (field === filters.sortBy && order === filters.order) {
              const targetPage = pagination.current ?? 1;
              const targetSize = pagination.pageSize ?? pageSize;
              const cursors =
                targetSize === pageSize
                  ? cursorByPage
                  : ({ 1: null } as Record<number, string | null>);
              if (targetSize !== pageSize) {
                setCursorByPage(cursors);
                clearSelection();
              }
              void load(targetPage, targetSize, filters, cursors);
              return;
            }
            const next: FilterState = { ...filters, sortBy: field, order };
            const cursors: Record<number, string | null> = { 1: null };
            setFilters(next);
            setCursorByPage(cursors);
            clearSelection();
            void load(1, pageSize, next, cursors);
            return;
          }
          const targetPage = pagination.current ?? 1;
          const targetSize = pagination.pageSize ?? pageSize;
          const cursors =
            targetSize === pageSize ? cursorByPage : ({ 1: null } as Record<number, string | null>);
          if (targetSize !== pageSize) {
            setCursorByPage(cursors);
            clearSelection();
          }
          void load(targetPage, targetSize, filters, cursors);
        }}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          pageSizeOptions: [10, 20, 50, 100],
          showTotal: (count) => `共 ${count} 条`,
        }}
      />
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
      <Modal
        open={deleteTarget !== null}
        title="确认删除"
        okText="确认删除"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: deleting }}
        cancelButtonProps={{ disabled: deleting }}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onOk={() => void confirmDelete()}
        destroyOnHidden
      >
        {deleteTarget?.kind === 'single' ? (
          <Typography.Paragraph>
            确定删除「{deleteTarget.item.originalName}」吗？
            <Typography.Text type="danger">删除后不可恢复。</Typography.Text>
          </Typography.Paragraph>
        ) : (
          <Typography.Paragraph>
            确定删除选中的 {deleteTarget?.items.length ?? 0} 项资源吗？
            <Typography.Text type="danger">删除后不可恢复。</Typography.Text>
            {deleteTarget && deleteTarget.items.length > 0 ? (
              <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
                {deleteTarget.items
                  .slice(0, 5)
                  .map((item) => item.originalName)
                  .join('、')}
                {deleteTarget.items.length > 5 ? ` 等 ${deleteTarget.items.length} 项` : ''}
              </Typography.Paragraph>
            ) : null}
          </Typography.Paragraph>
        )}
      </Modal>
    </Space>
  );
}
