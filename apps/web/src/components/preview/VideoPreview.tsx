/**
 * 视频预览（T-9.5 / FR-32 / §6.3）：
 * - HTML5 <video> + 鉴权 /content 接口（服务端 Accept-Ranges: bytes），拖动时浏览器按 Range 请求分片
 * - 播放、进度拖动、音量、全屏；仅 .mp4/.webm 承诺可播（FR-33 不承诺 mov/avi）
 */
import { Alert, Button, Slider, Space, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { PreviewViewerProps } from './types';

export default function VideoPreview({ info }: PreviewViewerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [volume, setVolume] = useState(1);
  const [lastVolume, setLastVolume] = useState(1);
  const [loadError, setLoadError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    setLoadError('');
    setRetryKey(0);
  }, [info.contentUrl]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume;
  }, [volume]);

  const toggleMute = (): void => {
    if (volume > 0) {
      setLastVolume(volume);
      setVolume(0);
    } else {
      setVolume(lastVolume > 0 ? lastVolume : 1);
    }
  };

  const toggleFullscreen = (): void => {
    const video = videoRef.current;
    if (!video) return;
    const request =
      video.requestFullscreen ??
      (video as HTMLVideoElement & { webkitRequestFullscreen?: () => Promise<void> })
        .webkitRequestFullscreen;
    if (request) {
      Promise.resolve(request.call(video)).catch(() => setLoadError('全屏模式不可用'));
    }
  };

  const src = retryKey > 0 ? `${info.contentUrl}?retry=${retryKey}` : info.contentUrl;

  return (
    <div data-preview-type="video" aria-label="视频预览组件">
      <Space wrap size={12} style={{ marginBottom: 12, width: '100%' }}>
        <Typography.Text type="secondary">
          仅 .mp4 / .webm 承诺可播；拖动进度按 HTTP Range 分片读取，不整文件加载
        </Typography.Text>
        <Space size={8}>
          <Typography.Text>音量</Typography.Text>
          <Slider
            aria-label="音量"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={setVolume}
            style={{ width: 120 }}
          />
          <Button aria-label="静音" onClick={toggleMute}>
            {volume > 0 ? '静音' : '取消静音'}
          </Button>
          <Button aria-label="全屏" onClick={toggleFullscreen}>
            全屏
          </Button>
        </Space>
      </Space>
      {loadError ? (
        <Alert
          type="error"
          showIcon
          title="视频加载失败"
          description={loadError}
          action={
            <Button
              size="small"
              onClick={() => {
                setLoadError('');
                setRetryKey((value) => value + 1);
              }}
            >
              重试
            </Button>
          }
        />
      ) : (
        <video
          ref={videoRef}
          data-role="video-player"
          aria-label="视频播放器"
          src={src}
          controls
          preload="metadata"
          playsInline
          style={{ width: '100%', maxHeight: '70vh', background: '#000' }}
          onError={() => setLoadError('浏览器无法解码该视频，请下载源文件查看')}
        />
      )}
    </div>
  );
}
