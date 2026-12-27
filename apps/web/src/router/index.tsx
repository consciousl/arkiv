import { Navigate, Route, Routes } from 'react-router-dom';
import MainLayout from '../components/layout/MainLayout';
import AdminUsersPage from '../pages/AdminUsersPage';
import AuditLogsPage from '../pages/AuditLogsPage';
import ChangePasswordPage from '../pages/ChangePasswordPage';
import LoginPage from '../pages/LoginPage';
import NotFoundPage from '../pages/NotFoundPage';
import PreviewPage from '../pages/PreviewPage';
import ResourcesPage from '../pages/ResourcesPage';
import RequireAuth from './RequireAuth';

/** 路由骨架（T-0.5 / T-3.4 接入会话守卫）：仅占位页面，具体功能由后续任务号填充。 */
export default function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<MainLayout />}>
          <Route index element={<Navigate to="/resources" replace />} />
          <Route path="resources" element={<ResourcesPage />} />
          <Route path="resources/:id/preview" element={<PreviewPage />} />
          <Route path="change-password" element={<ChangePasswordPage />} />
          <Route path="admin/users" element={<AdminUsersPage />} />
          <Route path="admin/audit-logs" element={<AuditLogsPage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
