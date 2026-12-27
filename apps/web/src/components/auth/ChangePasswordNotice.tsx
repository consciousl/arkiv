/**
 * 初始密码改密引导（T-3.5 / FR-04 / §10 🔶 默认取舍）
 * - 当 user.mustChangePassword 为 true 时持续可见
 * - 按本版默认取舍：不强制阻断其他操作，仅提示并引导至改密页
 */
import { Alert, Button, Space } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';

export const CHANGE_PASSWORD_PATH = '/change-password';

export default function ChangePasswordNotice() {
  const { user } = useAuth();
  const navigate = useNavigate();

  if (!user?.mustChangePassword) return null;

  return (
    <Alert
      type="warning"
      showIcon
      banner
      message={
        <Space wrap>
          <span>当前账号仍在使用初始密码，请尽快修改密码以保障账号安全。</span>
          <Button size="small" type="primary" onClick={() => navigate(CHANGE_PASSWORD_PATH)}>
            立即修改
          </Button>
        </Space>
      }
    />
  );
}
