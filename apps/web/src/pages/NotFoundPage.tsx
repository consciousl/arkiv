import { Button, Result } from 'antd';
import { useNavigate } from 'react-router-dom';

export default function NotFoundPage() {
  const navigate = useNavigate();
  return (
    <Result
      status="404"
      title="页面不存在"
      subTitle="请检查地址，或返回资源列表。"
      extra={
        <Button type="primary" onClick={() => navigate('/resources')}>
          返回资源列表
        </Button>
      }
    />
  );
}
