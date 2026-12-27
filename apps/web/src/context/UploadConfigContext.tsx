import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  resolveUploadStrategy,
  type UploadConfigResult,
  type UploadStrategyDecision,
} from '@arkiv/shared';
import { getUploadConfig } from '../api/upload-config';
import { useAuth } from './AuthContext';

export interface UploadConfigContextValue {
  config: UploadConfigResult | null;
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
  /** 与服务端同源的上传路径判定（T-4.2）；配置未就绪时返回 null */
  decide: (size: number) => UploadStrategyDecision | null;
}

const UploadConfigContext = createContext<UploadConfigContextValue | undefined>(undefined);

/** 登录后从服务端拉取上传约束；登出即清空，避免旧配置残留 */
export function UploadConfigProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const authenticated = Boolean(user);
  const [config, setConfig] = useState<UploadConfigResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!authenticated) {
      setConfig(null);
      setLoading(false);
      setError('');
      return;
    }
    setLoading(true);
    try {
      const result = await getUploadConfig();
      setConfig(result);
      setError('');
    } catch (err) {
      setConfig(null);
      setError(err instanceof Error ? err.message : '上传配置加载失败');
    } finally {
      setLoading(false);
    }
  }, [authenticated]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const decide = useCallback(
    (size: number): UploadStrategyDecision | null =>
      config
        ? resolveUploadStrategy(size, {
            maxFileSizeBytes: config.maxFileSizeBytes,
            chunkThresholdBytes: config.chunkThresholdBytes,
            chunkSizeBytes: config.chunkSizeBytes,
          })
        : null,
    [config],
  );

  const value = useMemo<UploadConfigContextValue>(
    () => ({ config, loading, error, refresh, decide }),
    [config, loading, error, refresh, decide],
  );

  return <UploadConfigContext.Provider value={value}>{children}</UploadConfigContext.Provider>;
}

export function useUploadConfig(): UploadConfigContextValue {
  const ctx = useContext(UploadConfigContext);
  if (!ctx) throw new Error('useUploadConfig 必须在 UploadConfigProvider 内使用');
  return ctx;
}
