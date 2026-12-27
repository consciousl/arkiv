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
  const { refresh } = useAuth();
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
      setError(err instanceof ApiError ? err.message : '修改密码失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card title="修改密码" style={{ maxWidth: 520 }}>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {success && <Alert type="success" showIcon message={success} />}
        {error && <Alert type="error" showIcon message={error} />}
        <Typography.Paragraph type="secondary">
          新密码须满足长度与字符组合要求；修改成功后其他设备的登录会话将立即失效。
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
            rules={[{ required: true, message: '请输入新密码' }]}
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
