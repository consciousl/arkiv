import { Button, Layout, Menu, Space, Typography } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import HealthStatusBadge from '../HealthStatusBadge';

const menuItems = [
  { key: '/resources', label: '资源列表' },
  { key: '/admin/users', label: '账号管理' },
  { key: '/admin/audit-logs', label: '操作日志' },
];

/** 全局 Layout（T-0.5 空壳）；用户名与登出入口待 T-3.4 接入真实会话状态。 */
export default function MainLayout() {
  const location = useLocation();
  const navigate = useNavigate();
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
          <Typography.Text type="secondary">当前用户：待接入（T-3.4）</Typography.Text>
          <Button type="text" disabled>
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
          <Outlet />
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
