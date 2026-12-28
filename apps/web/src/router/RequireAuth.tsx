/**
 * 路由守卫（T-3.4 / FR-02）：未登录访问任何受保护路由统一跳登录页
 * 服务端仍对每个 API 做鉴权与归属校验；前端守卫仅用于交互体验。
 */
import { Spin, Typography } from 'antd';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

export default function RequireAuth() {
  const { user, loading, loggingOut } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          justifyContent: 'center',
          alignItems: 'center',
          height: '100vh',
        }}
      >
        <Spin size="large" />
        <Typography.Text type="secondary">正在验证登录状态…</Typography.Text>
      </div>
    );
  }

  if (!user) {
    if (loggingOut) return <Navigate to="/login" replace />;
    const current = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?redirect=${encodeURIComponent(current)}`} replace />;
  }

  return <Outlet />;
}
