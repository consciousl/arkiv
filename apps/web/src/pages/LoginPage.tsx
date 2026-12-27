/**
 * 登录页（T-3.8 / FR-01 / §6.6）
 * 账号密码表单，成功后写入全局会话状态并按 redirect / 改密标记跳转。
 */
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { login } from '../api/auth';
import { ApiError } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { CHANGE_PASSWORD_PATH } from '../components/auth/ChangePasswordNotice';

interface LoginFormValues {
  username: string;
  password: string;
}

export default function LoginPage() {
  const { user, setUser } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const redirectedRef = useRef(false);

  // 已登录用户访问登录页时跳首页；登录提交自身的目标跳转由 submit 负责，避免竞态覆盖
  useEffect(() => {
    if (user && !redirectedRef.current) navigate('/resources', { replace: true });
  }, [user, navigate]);

  const submit = async (values: LoginFormValues) => {
    setSubmitting(true);
    setError('');
    try {
      const result = await login(values);
      redirectedRef.current = true;
      setUser(result.user);
      const redirect = searchParams.get('redirect');
      const target =
        redirect && redirect.startsWith('/') && !redirect.startsWith('//')
          ? redirect
          : result.user.mustChangePassword
            ? CHANGE_PASSWORD_PATH
            : '/resources';
      navigate(target, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 96 }}>
      <Card title="登录 Arkiv 资源管理系统" style={{ width: 400 }}>
        <Typography.Paragraph type="secondary">
          请使用管理员分配的账号登录；登录失败提示不区分账号是否存在。
        </Typography.Paragraph>
        {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
        <Form<LoginFormValues> layout="vertical" onFinish={(values) => void submit(values)}>
          <Form.Item
            label="账号"
            name="username"
            rules={[{ required: true, message: '请输入账号' }]}
          >
            <Input autoComplete="username" placeholder="请输入账号" />
          </Form.Item>
          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password autoComplete="current-password" placeholder="请输入密码" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  );
}
