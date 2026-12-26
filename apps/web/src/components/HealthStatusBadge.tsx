import { useEffect, useState } from 'react';
import { Tag, Tooltip } from 'antd';
import type { HealthStatus } from '@arkiv/shared';
import { getHealth } from '../api/client';

type HealthView = { kind: 'loading' } | { kind: 'ok'; status: HealthStatus } | { kind: 'error' };

/** GET /health 联调状态展示（T-0.7 完成标准：前端能请求 /health 并渲染结果） */
export default function HealthStatusBadge() {
  const [view, setView] = useState<HealthView>({ kind: 'loading' });

  useEffect(() => {
    let active = true;
    getHealth()
      .then((status) => {
        if (active) setView({ kind: 'ok', status });
      })
      .catch(() => {
        if (active) setView({ kind: 'error' });
      });
    return () => {
      active = false;
    };
  }, []);

  if (view.kind === 'loading') {
    return <Tag color="processing">后端连接中…</Tag>;
  }
  if (view.kind === 'error') {
    return (
      <Tooltip title="请确认后端服务已启动（npm run dev）及 Vite dev proxy 配置">
        <Tag color="error">后端不可达</Tag>
      </Tooltip>
    );
  }
  if (view.status.db === 'down') {
    return (
      <Tooltip title="应用已启动但本机 MySQL 未连通，请检查 .env 与 MySQL 服务">
        <Tag color="warning">后端正常 · 数据库未连接</Tag>
      </Tooltip>
    );
  }
  return <Tag color="success">后端正常 · 数据库已连接</Tag>;
}
