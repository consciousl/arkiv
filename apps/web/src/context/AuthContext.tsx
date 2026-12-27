/**
 * 全局会话状态（T-3.4 / FR-02 / §6.6）
 * - 挂载时以 GET /api/auth/me 向服务端核实会话（不信任本地缓存）
 * - 401 时清空用户态，由 client.ts 统一跳登录页
 * - 登出调用 POST /api/auth/logout 立即撤销服务端会话
 */
import type { AuthUser } from '@arkiv/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { getMe, logout as logoutApi } from '../api/auth';
import { ApiError } from '../api/client';

export interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  loggingOut: boolean;
  setUser: (user: AuthUser | null) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);
  const navigate = useNavigate();

  const setUser = useCallback((next: AuthUser | null) => {
    setLoggingOut(false);
    setUserState(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const result = await getMe();
      setUser(result.user);
    } catch (err) {
      setUserState(null);
      if (!(err instanceof ApiError && err.status === 401)) {
        // 网络/服务异常不抛出，避免整页崩溃；由路由守卫按未登录处理
        console.error('获取当前用户信息失败', err);
      }
    } finally {
      setLoading(false);
    }
  }, [setUser]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await logoutApi();
    } catch (err) {
      // 即使会话已过期或网络异常，仍清除前端状态并跳登录页
      if (!(err instanceof ApiError && err.status === 401)) {
        console.error('登出请求失败', err);
      }
    } finally {
      setUserState(null);
      navigate('/login', { replace: true });
    }
  }, [navigate]);

  const value = useMemo<AuthContextValue>(
    () => ({ user, loading, loggingOut, setUser, refresh, logout }),
    [user, loading, loggingOut, setUser, refresh, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return context;
}
