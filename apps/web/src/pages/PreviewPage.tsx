/**
 * 在线预览容器（T-9.2 / FR-36 / §4.4）：
 * - 基于服务端 previewType 分发到 PDF / 图片 / 视频 / 文本 / 无预览组件
 * - 支持在当前列表/筛选结果中上一项/下一项导航（直接打开链接时回退到列表首页构建兄弟集）
 * - 元信息来自鉴权预览接口，所有文件内容一律经鉴权流式接口按需读取
 */
import { Alert, Button, Card, Space, Spin, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { formatBytes, type ResourceListItem, type ResourcePreviewInfo } from '@arkiv/shared';
import { ApiError } from '../api/client';
import { getPreviewInfo } from '../api/preview';
import { listResources } from '../api/resources';
import { resolvePreviewViewer } from '../components/preview';
import PreviewDownloadButton from '../components/preview/PreviewDownloadButton';

interface PreviewLocationState {
  siblingIds?: unknown;
  siblingItems?: unknown;
}

const FALLBACK_SIBLING_PAGE_SIZE = 100;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isResourceItems(value: unknown): value is ResourceListItem[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'object' && item !== null && 'id' in item)
  );
}

export default function PreviewPage() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [info, setInfo] = useState<ResourcePreviewInfo | null>(null);
  const [siblingItems, setSiblingItems] = useState<ResourceListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const state = (location.state as PreviewLocationState | null) ?? null;
      const fromState = isResourceItems(state?.siblingItems)
        ? state.siblingItems
        : isStringArray(state?.siblingIds)
          ? state.siblingIds.map((itemId) => ({ id: itemId }) as ResourceListItem)
          : null;
      const [previewInfo, siblings] = await Promise.all([
        getPreviewInfo(id),
        fromState && fromState.some((item) => item.id === id)
          ? Promise.resolve(fromState)
          : listResources({ page: 1, pageSize: FALLBACK_SIBLING_PAGE_SIZE }).then((result) =>
              result.items.some((item) => item.id === id)
                ? result.items
                : ([{ id }] as ResourceListItem[]),
            ),
      ]);
      setInfo(previewInfo);
      setSiblingItems(siblings);
    } catch (err) {
      setInfo(null);
      setError(err instanceof ApiError ? err.message : '预览加载失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [id, location.state]);

  useEffect(() => {
    void load();
  }, [load, retryKey]);

  const siblingIds = siblingItems.map((item) => item.id);
  const index = Math.max(0, siblingIds.indexOf(id));
  const goTo = (targetId: string): void => {
    navigate(`/resources/${encodeURIComponent(targetId)}/preview`, {
      state: { siblingIds, siblingItems },
    });
  };
  const goSibling = (delta: number): void => {
    const next = siblingIds[index + delta];
    if (next) goTo(next);
  };

  const Viewer = info ? resolvePreviewViewer(info.previewType) : null;

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Card size="small">
        <Space wrap size={12} style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={8}>
            <Button onClick={() => navigate('/resources')}>返回列表</Button>
            <Button aria-label="上一项" disabled={index <= 0} onClick={() => goSibling(-1)}>
              上一项
            </Button>
            <Button
              aria-label="下一项"
              disabled={index >= siblingIds.length - 1}
              onClick={() => goSibling(1)}
            >
              下一项
            </Button>
            <Typography.Text type="secondary" data-role="preview-position">
              {siblingIds.length > 0 ? `${index + 1} / ${siblingIds.length}` : '0 / 0'}
            </Typography.Text>
            {info ? <PreviewDownloadButton info={info} /> : null}
          </Space>
          {info ? (
            <Space wrap size={8}>
              <Typography.Text strong title={info.originalName}>
                {info.originalName}
              </Typography.Text>
              <Tag>{info.extension || '文件'}</Tag>
              <Typography.Text type="secondary">{formatBytes(info.size)}</Typography.Text>
              <Typography.Text type="secondary">{info.uploaderName}</Typography.Text>
              <Typography.Text type="secondary">
                {dayjs(info.createdAt).format('YYYY-MM-DD HH:mm:ss')}
              </Typography.Text>
            </Space>
          ) : null}
        </Space>
      </Card>
      {loading ? (
        <Card size="small">
          <Spin description="正在加载预览信息…">
            <div style={{ height: 120 }} />
          </Spin>
        </Card>
      ) : error ? (
        <Alert
          type="error"
          showIcon
          title="预览加载失败"
          description={error}
          action={
            <Button size="small" onClick={() => setRetryKey((value) => value + 1)}>
              重试
            </Button>
          }
        />
      ) : Viewer && info ? (
        <Card size="small" title="在线预览">
          <Viewer
            info={info}
            siblingIds={siblingIds}
            siblingItems={siblingItems}
            index={index}
            goTo={goTo}
            goSibling={goSibling}
          />
        </Card>
      ) : null}
    </Space>
  );
}
