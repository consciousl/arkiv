/**
 * 修改自己的密码（T-3.6 / FR-06 / §6.2 敏感操作二次确认）
 * 校验原密码 + 新密码二次输入；敏感操作弹窗二次确认；
 * 成功后 refresh 清 mustChangePassword 标记，改密引导随之消失。
 */
import { Alert, Button, Card, Form, Input, Modal, Space, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { changePassword } from '../api/auth';
import { ApiError } from '../api/client';
import { useAuth } from '../context/AuthContext';

interface ChangePasswordFormValues {
  oldPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export default function ChangePasswordPage() {
  const { refresh, user } = useAuth();
  const navigate = useNavigate();
  const [form] = Form.useForm<ChangePasswordFormValues>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const submit = async () => {
    setSubmitting(true);
    setError('');
    try {
      const values = await form.validateFields();
      await changePassword(values);
      await refresh();
      setConfirmOpen(false);
      setSuccess('密码已修改，其他设备的登录会话已失效。');
      form.resetFields();
    } catch (err) {
      setConfirmOpen(false);
      // 表单校验未通过时字段下方已显示具体中文提示，不再重复覆盖为通用失败文案
      if (err && typeof err === 'object' && 'errorFields' in err) return;
      setError(err instanceof ApiError ? err.message : '修改密码失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card title="修改密码" style={{ maxWidth: 520 }}>
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        {success && <Alert type="success" showIcon title={success} />}
        {error && <Alert type="error" showIcon title={error} />}
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          新密码须为 8～128
          位，且至少包含大写字母、小写字母、数字、特殊字符中的三类；不能包含空白字符或账号名。修改成功后其他设备的登录会话将立即失效。
        </Typography.Paragraph>
        <Form form={form} layout="vertical" onFinish={() => setConfirmOpen(true)}>
          <Form.Item
            label="原密码"
            name="oldPassword"
            rules={[{ required: true, message: '请输入原密码' }]}
          >
            <Input.Password autoComplete="current-password" placeholder="请输入原密码" />
          </Form.Item>
          <Form.Item
            label="新密码"
            name="newPassword"
            extra="8～128 位，且至少包含大写字母、小写字母、数字、特殊字符中的三类；不能包含空白字符或账号名。"
            rules={[
              { required: true, message: '请输入新密码' },
              {
                validator(_, value: string | undefined) {
                  if (!value) return Promise.resolve();
                  if (value.length < 8 || value.length > 128) {
                    return Promise.reject(new Error('新密码长度须为 8～128 位'));
                  }
                  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9\s]/].filter((re) =>
                    re.test(value),
                  ).length;
                  if (classes < 3) {
                    return Promise.reject(
                      new Error('新密码须至少包含大写字母、小写字母、数字、特殊字符中的三类'),
                    );
                  }
                  if (/\s/.test(value)) {
                    return Promise.reject(new Error('新密码不能包含空白字符'));
                  }
                  const username = user?.username ?? '';
                  if (
                    username.length >= 3 &&
                    value.toLowerCase().includes(username.toLowerCase())
                  ) {
                    return Promise.reject(new Error('新密码不能包含账号名'));
                  }
                  return Promise.resolve();
                },
              },
            ]}
          >
            <Input.Password autoComplete="new-password" placeholder="请输入新密码" />
          </Form.Item>
          <Form.Item
            label="确认新密码"
            name="confirmPassword"
            dependencies={['newPassword']}
            rules={[
              { required: true, message: '请再次输入新密码' },
              ({ getFieldValue }) => ({
                validator(_, value: string) {
                  if (!value || getFieldValue('newPassword') === value) return Promise.resolve();
                  return Promise.reject(new Error('两次输入的新密码不一致'));
                },
              }),
            ]}
          >
            <Input.Password autoComplete="new-password" placeholder="请再次输入新密码" />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit" loading={submitting}>
              修改密码
            </Button>
            <Button onClick={() => navigate('/resources')}>返回</Button>
          </Space>
        </Form>
      </Space>
      <Modal
        title="确认修改密码？"
        open={confirmOpen}
        okText="确认修改"
        cancelText="取消"
        confirmLoading={submitting}
        onOk={() => void submit()}
        onCancel={() => setConfirmOpen(false)}
      >
        <Typography.Paragraph>
          修改成功后，当前设备保持登录，其他设备的登录会话将立即失效。
        </Typography.Paragraph>
      </Modal>
    </Card>
  );
}
