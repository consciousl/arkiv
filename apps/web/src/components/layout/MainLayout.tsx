import { Button, Layout, Menu, Space, Tag, Typography } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import ChangePasswordNotice from '../auth/ChangePasswordNotice';
import HealthStatusBadge from '../HealthStatusBadge';

const menuItems = [
  { key: '/resources', label: '资源列表' },
  { key: '/admin/users', label: '账号管理' },
  { key: '/admin/audit-logs', label: '操作日志' },
];

/** 全局 Layout（T-0.5 骨架 / T-3.4 接入真实会话状态与登出入口） */
export default function MainLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const selectedKey =
    menuItems.find((item) => location.pathname.startsWith(item.key))?.key ?? '/resources';

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: '#fff',
        }}
      >
        <Typography.Title level={4} style={{ margin: 0 }}>
          Arkiv 资源管理系统
        </Typography.Title>
        <Space>
          <HealthStatusBadge />
          <Typography.Text>当前用户：{user?.username ?? '—'}</Typography.Text>
          {user && (
            <Tag color={user.role === 'SUPER_ADMIN' ? 'blue' : 'default'}>
              {user.role === 'SUPER_ADMIN' ? '超级管理员' : '子管理员'}
            </Tag>
          )}
          <Button type="text" onClick={() => void logout()}>
            登出
          </Button>
        </Space>
      </Layout.Header>
      <Layout>
        <Layout.Sider theme="light" width={200}>
          <Menu
            mode="inline"
            selectedKeys={[selectedKey]}
            items={menuItems}
            onClick={({ key }) => navigate(key)}
          />
        </Layout.Sider>
        <Layout.Content style={{ padding: 24 }}>
          <ChangePasswordNotice />
          <Outlet />
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
