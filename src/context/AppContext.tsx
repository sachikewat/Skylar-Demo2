import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { ApiError, apiFetch, getApiMode, getApiToken, setApiMode, setApiToken, setOnUnauthorized } from '../lib/api.js';
import type { DataMode, SimulatorStatus, User } from '../types/index.js';

export type NavPageId =
  | 'overview'
  | 'live-tracking'
  | 'assets'
  | 'workflows'
  | 'zones'
  | 'gateways'
  | 'gateway-api'
  | 'beacons'
  | 'anomalies'
  | 'eta'
  | 'congestion'
  | 'reports'
  | 'events'
  | 'explorer'
  | 'notifications'
  | 'settings';

export interface ToastItem {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  message: string;
}

interface ConfirmDialogState {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  variant?: 'primary' | 'danger';
  onConfirm: () => void;
}

interface AppContextValue {
  theme: 'light' | 'dark';
  setTheme: (t: 'light' | 'dark') => void;
  toggleTheme: () => void;
  dataMode: DataMode;
  requestModeSwitch: (next: DataMode) => void;
  activePage: NavPageId;
  setActivePage: (p: NavPageId) => void;
  selectedAssetId: string | null;
  setSelectedAssetId: (id: string | null) => void;
  user: User | null;
  authLoading: boolean;
  login: (username: string, password: string) => Promise<void>;
  setupAdmin: (params: { username: string; email: string; full_name: string; password: string }) => Promise<void>;
  register: (params: { username: string; email: string; full_name: string; password: string }) => Promise<void>;
  logout: () => void;
  wsConnected: boolean;
  reconnectWs: () => void;
  refreshTick: number;
  triggerRefresh: () => void;
  simulator: SimulatorStatus | null;
  refreshSimulator: () => Promise<void>;
  notify: (type: ToastItem['type'], message: string) => void;
  confirmAction: (opts: Omit<ConfirmDialogState, 'open'>) => void;
  openAlertsCount: number;
  setOpenAlertsCount: (n: number) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('ble_theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [dataMode] = useState<DataMode>('LIVE');
  const [activePage, setActivePage] = useState<NavPageId>('overview');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [simulator, setSimulator] = useState<SimulatorStatus | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [openAlertsCount, setOpenAlertsCount] = useState(0);
  const [confirmState, setConfirmState] = useState<ConfirmDialogState>({
    open: false,
    title: '',
    message: '',
    confirmLabel: 'Confirm',
    onConfirm: () => {},
  });

  const wsRef = useRef<WebSocket | null>(null);

  const setTheme = useCallback((next: 'light' | 'dark') => {
    setThemeState(next);
    localStorage.setItem('ble_theme', next);
    document.documentElement.classList.toggle('dark', next === 'dark');
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setTheme]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const notify = useCallback((type: ToastItem['type'], message: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-4), { id, type, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const confirmAction = useCallback((opts: Omit<ConfirmDialogState, 'open'>) => {
    setConfirmState({ ...opts, open: true });
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  const refreshSimulator = useCallback(async () => {
    setSimulator(null);
  }, []);

  // Register global 401 handler
  useEffect(() => {
    setOnUnauthorized(() => {
      setUser(null);
      setSimulator(null);
      setWsConnected(false);
    });
    return () => setOnUnauthorized(null);
  }, []);

  // Verify stored session token on mount (do not auto-login if unauthenticated)
  useEffect(() => {
    (async () => {
      const existingToken = getApiToken();
      if (!existingToken) {
        setAuthLoading(false);
        return;
      }
      try {
        const res = await apiFetch<{ user: User; token: string }>('/api/auth/session', { retries: 4 });
        setApiToken(res.token);
        setUser(res.user);
      } catch (err) {
        const isAuthRejection = err instanceof ApiError && (err.status === 401 || err.status === 403);
        if (isAuthRejection || !(err instanceof ApiError && err.isNetworkError)) {
          setApiToken(null);
          setUser(null);
        }
      } finally {
        setAuthLoading(false);
      }
    })();
  }, [refreshSimulator]);

  // WebSocket live subscription (only active while signed in)
  const connectWsFnRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!user) {
      try {
        wsRef.current?.close();
      } catch {
        // ignore close errors
      }
      wsRef.current = null;
      setWsConnected(false);
      return;
    }

    let alive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let wsRefreshTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleWsRefresh = () => {
      if (wsRefreshTimer) return;
      wsRefreshTimer = setTimeout(() => {
        wsRefreshTimer = null;
        if (alive) setRefreshTick((t) => t + 1);
      }, 350);
    };

    const connect = () => {
      if (!alive) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        wsRef.current?.close();
      } catch {
        // ignore close errors
      }
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const token = getApiToken();
      if (!token) {
        setWsConnected(false);
        return;
      }
      const wsUrl = `${proto}://${window.location.host}/ws?token=${encodeURIComponent(token)}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (alive) {
          setWsConnected(true);
          scheduleWsRefresh();
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (
            msg.type === 'observation:raw' ||
            msg.type === 'telemetry:updated' ||
            msg.type === 'anomaly:detected' ||
            msg.type === 'alert:created' ||
            msg.type === 'gateway:status'
          ) {
            if (!msg.dataMode || msg.dataMode === 'LIVE') {
              scheduleWsRefresh();
            }
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (alive) {
          setWsConnected(false);
          reconnectTimer = setTimeout(connect, 2500);
        }
      };
    };

    connectWsFnRef.current = connect;
    connect();
    return () => {
      alive = false;
      connectWsFnRef.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRefreshTimer) clearTimeout(wsRefreshTimer);
      wsRef.current?.close();
    };
  }, [user]);

  const reconnectWs = useCallback(() => {
    connectWsFnRef.current?.();
  }, []);

  // Keep open alert count synced
  useEffect(() => {
    if (!user) return;
    apiFetch<{ alerts: Array<{ status: string }> }>('/api/alerts')
      .then((res) => {
        setOpenAlertsCount(res.alerts.filter((a) => a.status === 'Active').length);
      })
      .catch(() => {});
  }, [user, dataMode, refreshTick]);

  const requestModeSwitch = useCallback(
    (_next: DataMode) => {
      setApiMode('LIVE');
      notify('info', 'Application operates strictly on live Gateway API telemetry.');
    },
    [notify]
  );

  const login = async (username: string, password: string) => {
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    refreshSimulator();
    setRefreshTick((t) => t + 1);
    notify('success', `Signed in as ${res.user.full_name} (${res.user.role_name})`);
  };

  const setupAdmin = async (params: { username: string; email: string; full_name: string; password: string }) => {
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    refreshSimulator();
    setRefreshTick((t) => t + 1);
    notify('success', `Administrator "${res.user.username}" created and signed in.`);
  };

  const register = async (params: { username: string; email: string; full_name: string; password: string }) => {
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    refreshSimulator();
    setRefreshTick((t) => t + 1);
    notify('success', `Account "${res.user.username}" created (${res.user.role_name}).`);
  };

  const logout = () => {
    setApiToken(null);
    setUser(null);
    setSimulator(null);
    setOpenAlertsCount(0);
    setActivePage('overview');
    notify('info', 'Signed out of operator session.');
  };

  return (
    <AppContext.Provider
      value={{
        theme,
        setTheme,
        toggleTheme,
        dataMode,
        requestModeSwitch,
        activePage,
        setActivePage,
        selectedAssetId,
        setSelectedAssetId,
        user,
        authLoading,
        login,
        setupAdmin,
        register,
        logout,
        wsConnected,
        reconnectWs,
        refreshTick,
        triggerRefresh,
        simulator,
        refreshSimulator,
        notify,
        confirmAction,
        openAlertsCount,
        setOpenAlertsCount,
      }}
    >
      {children}

      {/* Global Toast Notifications */}
      <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`px-4 py-3 rounded-lg border text-sm font-medium shadow-md bg-white dark:bg-slate-900 flex items-center justify-between gap-3 ${
              t.type === 'error'
                ? 'border-red-300 dark:border-red-800 text-red-800 dark:text-red-300'
                : t.type === 'warning'
                ? 'border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                : t.type === 'success'
                ? 'border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                : 'border-blue-200 dark:border-blue-800 text-slate-800 dark:text-slate-100'
            }`}
          >
            <span>{t.message}</span>
            <button
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
              className="text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              Dismiss
            </button>
          </div>
        ))}
      </div>

      {/* Global Confirmation Dialog */}
      {confirmState.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{confirmState.title}</h3>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{confirmState.message}</p>
            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                onClick={() => setConfirmState((s) => ({ ...s, open: false }))}
                className="px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  const fn = confirmState.onConfirm;
                  setConfirmState((s) => ({ ...s, open: false }));
                  fn();
                }}
                className={`px-4 py-2 text-sm font-medium text-white rounded-lg transition-colors ${
                  confirmState.variant === 'danger'
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {confirmState.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppContext.Provider>
  );
};

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
