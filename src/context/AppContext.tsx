import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AlertTriangle, Bell, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import { ApiError, apiFetch, formatLocalTime, getApiMode, getApiToken, resolveAppUrl, setApiMode, setApiToken, setOnUnauthorized } from '../lib/api.js';
import {
  getSoundEnabled,
  installAudioUnlockListeners,
  playNotificationSound,
  playWarehouseAlert,
  setSoundEnabled as persistSoundEnabled,
  type NotificationSoundKind,
} from '../lib/sound.js';
import type { AlertItem, DataMode, SimulatorStatus, SystemStatusSummary, User } from '../types/index.js';
import { defaultPresentation, fontThemes, readPresentation, type Presentation } from '../lib/presentation.js';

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
  | 'forecast-performance'
  | 'demo2-intelligence'
  | 'reports'
  | 'events'
  | 'explorer'
  | 'notifications'
  | 'settings';

export type SettingsTab = 'general' | 'presentation' | 'data' | 'ai' | 'users';

export interface ToastOptions {
  title?: string;
  severity?: AlertItem['severity'];
  actionLabel?: string;
  onAction?: () => void;
  silent?: boolean;
  durationMs?: number;
}

export interface ToastItem {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  title?: string;
  message: string;
  severity?: AlertItem['severity'];
  timestamp: string;
  actionLabel?: string;
  onAction?: () => void;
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
  presentation: Presentation;
  setPresentation: (presentation: Presentation) => void;
  dataMode: DataMode;
  requestModeSwitch: (next: DataMode) => void;
  activePage: NavPageId;
  setActivePage: (p: NavPageId) => void;
  settingsTab: SettingsTab;
  setSettingsTab: (t: SettingsTab) => void;
  openSettingsTab: (t: SettingsTab) => void;
  selectedAssetId: string | null;
  setSelectedAssetId: (id: string | null) => void;
  user: User | null;
  authLoading: boolean;
  login: (username: string, password: string, rememberMe?: boolean) => Promise<void>;
  setupAdmin: (params: { username: string; email: string; full_name: string; password: string; rememberMe?: boolean }) => Promise<void>;
  register: (params: { username: string; email: string; full_name: string; password: string; rememberMe?: boolean }) => Promise<void>;
  logout: () => void;
  wsConnected: boolean;
  reconnectWs: () => void;
  refreshTick: number;
  triggerRefresh: () => void;
  simulator: SimulatorStatus | null;
  refreshSimulator: () => Promise<void>;
  systemStatus: SystemStatusSummary | null;
  refreshSystemStatus: () => Promise<void>;
  notify: (type: ToastItem['type'], message: string, options?: ToastOptions) => void;
  soundEnabled: boolean;
  toggleSound: () => void;
  appearance: 'light' | 'dark';
  setAppearance: (mode: 'light' | 'dark') => void;
  toggleAppearance: () => void;
  confirmAction: (opts: Omit<ConfirmDialogState, 'open'>) => void;
  openAlertsCount: number;
  setOpenAlertsCount: (n: number) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

const storeBrowserCredential = async (id: string, password: string, name?: string) => {
  try {
    const win = window as unknown as {
      PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential;
    };
    if (win.PasswordCredential && navigator.credentials?.store) {
      const cred = new win.PasswordCredential({ id, password, name });
      await navigator.credentials.store(cred);
    }
  } catch {
    // Ignore unsupported iframe/browser credential storage errors
  }
};

const applySavedUsernamePreference = (username: string, rememberMe: boolean) => {
  if (rememberMe) {
    localStorage.setItem('ble_saved_username', username);
    localStorage.setItem('ble_remember_me', '1');
  } else {
    localStorage.removeItem('ble_saved_username');
    localStorage.setItem('ble_remember_me', '0');
  }
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [presentation, setPresentation] = useState(defaultPresentation);
  const [dataMode, setDataModeState] = useState<DataMode>(() => getApiMode());
  const [activePage, setActivePage] = useState<NavPageId>('overview');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);

  const openSettingsTab = useCallback((t: SettingsTab) => {
    setSettingsTab(t);
    setActivePage('settings');
  }, []);
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [simulator, setSimulator] = useState<SimulatorStatus | null>(null);
  const [systemStatus, setSystemStatus] = useState<SystemStatusSummary | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(() => getSoundEnabled());
  const [appearance, setAppearanceState] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('ble_appearance') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [openAlertsCount, setOpenAlertsCount] = useState(0);
  const [confirmState, setConfirmState] = useState<ConfirmDialogState>({
    open: false,
    title: '',
    message: '',
    confirmLabel: 'Confirm',
    onConfirm: () => {},
  });

  const wsRef = useRef<WebSocket | null>(null);
  const seenAlertUidsRef = useRef<{ LIVE: Set<string>; DEMO: Set<string> }>({
    LIVE: new Set(),
    DEMO: new Set(),
  });
  const seededModesRef = useRef<{ LIVE: boolean; DEMO: boolean }>({ LIVE: false, DEMO: false });
  const seenAnomalyUidsRef = useRef<Set<string>>(new Set());
  const recentIncidentRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    installAudioUnlockListeners();
  }, []);

  useEffect(() => {
    if (!user) {
      setPresentation(defaultPresentation);
      return;
    }
    const controller = new AbortController();
    apiFetch<{ presentation: Presentation }>('/api/settings/presentation', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setPresentation(readPresentation(result.presentation) ?? defaultPresentation);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [user]);

  useEffect(() => {
    const root = document.documentElement;
    const accent = presentation.accent.toLowerCase();
    const custom = accent !== defaultPresentation.accent;
    root.toggleAttribute('data-custom-theme', custom);
    root.style.setProperty('--workspace-accent', accent);
    const font = fontThemes[presentation.font][1];
    for (const token of ['--font-sans', '--font-display', '--font-mono']) {
      if (font) root.style.setProperty(token, font);
      else root.style.removeProperty(token);
    }
    document.title = presentation.name === defaultPresentation.name && !presentation.subtitle
      ? 'BLE Mobile Asset and Workflow Anomaly Analytics'
      : [presentation.name, presentation.subtitle].filter(Boolean).join(' · ');
    const iconLink = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
    if (iconLink) {
      iconLink.type = 'image/png';
      iconLink.href = presentation.logo || resolveAppUrl('/app-logo.png');
    }
  }, [presentation]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', appearance === 'dark');
    try {
      localStorage.setItem('ble_appearance', appearance);
    } catch {
      // ignore storage errors
    }
  }, [appearance]);

  const setAppearance = useCallback((mode: 'light' | 'dark') => {
    setAppearanceState(mode);
  }, []);

  const toggleAppearance = useCallback(() => {
    setAppearanceState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const notify = useCallback((type: ToastItem['type'], message: string, options?: ToastOptions) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = formatLocalTime(new Date().toISOString());
    const item: ToastItem = {
      id,
      type,
      title: options?.title,
      message,
      severity: options?.severity,
      timestamp,
      actionLabel: options?.actionLabel,
      onAction: options?.onAction,
    };

    setToasts((prev) => [...prev.slice(-4), item]);

    if (!options?.silent) {
      let soundKind: NotificationSoundKind = 'notification';
      if (options?.severity === 'Critical' || options?.severity === 'High') soundKind = 'alert-high';
      else if (options?.severity === 'Medium') soundKind = 'alert-medium';
      else if (options?.severity === 'Low') soundKind = 'alert-low';
      else if (type === 'error') soundKind = 'error';
      else if (type === 'warning') soundKind = 'warning';
      else if (type === 'success') soundKind = 'success';
      if (options?.severity) playWarehouseAlert(soundKind, options.title || 'New warehouse alert');
      else playNotificationSound(soundKind);
    }

    const duration = options?.durationMs ?? (options?.severity || type === 'error' || type === 'warning' ? 8500 : 5000);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, duration);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabledState((prev) => {
      const next = !prev;
      persistSoundEnabled(next);
      if (next) {
        playNotificationSound('notification', { force: true });
      }
      return next;
    });
  }, []);

  const announceIncomingAlert = useCallback(
    (alert: Partial<AlertItem> & { alert_uid: string; title?: string; message?: string; severity?: string }) => {
      const sev = alert.severity ?? 'Medium';
      const toastType: ToastItem['type'] =
        sev === 'Critical' || sev === 'High' ? 'error' : sev === 'Medium' ? 'warning' : 'info';
      notify(toastType, alert.message || 'New warehouse alert triggered.', {
        title: alert.title || 'New Alert',
        severity: sev,
        actionLabel: 'View alert',
        onAction: () => setActivePage('notifications'),
        durationMs: 9000,
      });
    },
    [notify],
  );

  const confirmAction = useCallback((opts: Omit<ConfirmDialogState, 'open'>) => {
    setConfirmState({ ...opts, open: true });
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  const statusSeqRef = useRef(0);
  const simSeqRef = useRef(0);
  const alertsSeqRef = useRef(0);

  const refreshSimulator = useCallback(async (targetMode?: DataMode) => {
    const modeAtCall = targetMode ?? getApiMode();
    const seq = ++simSeqRef.current;
    if (modeAtCall !== 'DEMO') {
      if (seq === simSeqRef.current) setSimulator(null);
      return;
    }
    try {
      const res = await apiFetch<{ simulator: SimulatorStatus | null }>('/api/simulator/status', {
        modeOverride: modeAtCall,
      });
      if (seq !== simSeqRef.current || getApiMode() !== modeAtCall) return;
      setSimulator(res.simulator || null);
    } catch {
      if (seq === simSeqRef.current && getApiMode() === modeAtCall) {
        setSimulator(null);
      }
    }
  }, []);

  const refreshSystemStatus = useCallback(async (targetMode?: DataMode) => {
    if (!getApiToken()) return;
    const modeAtCall = targetMode ?? getApiMode();
    const seq = ++statusSeqRef.current;
    try {
      const res = await apiFetch<SystemStatusSummary>('/api/system/status', {
        modeOverride: modeAtCall,
      });
      if (seq !== statusSeqRef.current || getApiMode() !== modeAtCall || res.data_mode !== modeAtCall) {
        return;
      }
      setSystemStatus(res);
    } catch {
      // Transient fetch errors handled cleanly on next interval
    }
  }, []);

  // Register global 401 handler
  useEffect(() => {
    setOnUnauthorized(() => {
      setUser(null);
      setSimulator(null);
      setSystemStatus(null);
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
        const res = await apiFetch<{ user: User; token: string }>('/api/auth/session', { retries: 1 });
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
    let hasConnectedOnce = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let wsRefreshTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleWsRefresh = () => {
      if (wsRefreshTimer || document.hidden) return;
      wsRefreshTimer = setTimeout(() => {
        wsRefreshTimer = null;
        if (alive && !document.hidden) setRefreshTick((t) => t + 1);
      }, 2000);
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
      const wsUrl = `${proto}://${window.location.host}${resolveAppUrl(`/ws?token=${encodeURIComponent(token)}`)}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (alive) {
          setWsConnected(true);
          if (hasConnectedOnce) {
            scheduleWsRefresh();
          }
          hasConnectedOnce = true;
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          const activeMode = getApiMode();
          if (msg.type === 'simulator:status' && activeMode === 'DEMO') {
            setSimulator(msg.payload as SimulatorStatus);
          }

          const matchesMode = !msg.dataMode || msg.dataMode === activeMode;
          if (matchesMode && msg.type === 'anomaly:detected' && msg.payload) {
            const anom = msg.payload as {
              anomaly_uid?: string;
              asset_id?: string;
              anomaly_type?: string;
              severity?: string;
              explanation?: string;
            };
            const uid = anom.anomaly_uid;
            if (uid && !seenAnomalyUidsRef.current.has(uid)) {
              seenAnomalyUidsRef.current.add(uid);
              if (anom.asset_id && anom.anomaly_type) {
                recentIncidentRef.current.set(`${anom.asset_id}:${anom.anomaly_type}`, Date.now());
              }
              const sev =
                anom.severity === 'High' || anom.severity === 'Medium' || anom.severity === 'Low'
                  ? anom.severity
                  : 'High';
              notify(sev === 'High' ? 'error' : 'warning', anom.explanation || 'Unusual asset movement detected.', {
                title: `${anom.anomaly_type || 'Anomaly'}${anom.asset_id ? `: ${anom.asset_id}` : ''}`,
                severity: sev,
                actionLabel: 'Inspect',
                onAction: () => setActivePage('anomalies'),
                durationMs: 9000,
              });
            }
          }

          if (matchesMode && msg.type === 'alert:created' && msg.payload) {
            const alert = msg.payload as Partial<AlertItem> & { alert_uid?: string; alert_type?: string; asset_id?: string };
            if (alert.alert_uid && !seenAlertUidsRef.current[activeMode].has(alert.alert_uid)) {
              seenAlertUidsRef.current[activeMode].add(alert.alert_uid);
              seededModesRef.current[activeMode] = true;
              const incidentKey = alert.asset_id && alert.alert_type ? `${alert.asset_id}:${alert.alert_type}` : '';
              const lastAnomalyAt = incidentKey ? recentIncidentRef.current.get(incidentKey) : undefined;
              const isDuplicateAnomalyAlert = typeof lastAnomalyAt === 'number' && Date.now() - lastAnomalyAt < 2000;
              if (!isDuplicateAnomalyAlert) {
                announceIncomingAlert({ ...alert, alert_uid: alert.alert_uid });
              }
            }
          }

          if (
            msg.type === 'observation:raw' ||
            msg.type === 'telemetry:updated' ||
            msg.type === 'anomaly:detected' ||
            msg.type === 'alert:created' ||
            msg.type === 'gateway:status' ||
            msg.type === 'simulator:status'
          ) {
            if (matchesMode) {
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

    const refreshWhenVisible = () => {
      if (!document.hidden) setRefreshTick((t) => t + 1);
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    connectWsFnRef.current = connect;
    connect();
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      connectWsFnRef.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRefreshTimer) clearTimeout(wsRefreshTimer);
      wsRef.current?.close();
    };
  }, [user, announceIncomingAlert, notify]);

  const reconnectWs = useCallback(() => {
    connectWsFnRef.current?.();
  }, []);

  const syncAlerts = useCallback(
    async (modeAtCall: DataMode) => {
      const seq = ++alertsSeqRef.current;
      try {
        const res = await apiFetch<{ alerts: AlertItem[] }>('/api/alerts?includeStatus=false', {
          modeOverride: modeAtCall,
        });
        if (seq !== alertsSeqRef.current || getApiMode() !== modeAtCall) return;
        const activeAlerts = res.alerts.filter((a) => a.status === 'Active');
        setOpenAlertsCount(activeAlerts.length);

        const seen = seenAlertUidsRef.current[modeAtCall];
        if (!seededModesRef.current[modeAtCall]) {
          res.alerts.forEach((a) => seen.add(a.alert_uid));
          seededModesRef.current[modeAtCall] = true;
        } else {
          const newlyCreated = activeAlerts.filter((a) => !seen.has(a.alert_uid));
          newlyCreated.forEach((a) => seen.add(a.alert_uid));
          if (newlyCreated.length > 0) {
            // Announce newest alerts cleanly (cap burst at 2 popups)
            newlyCreated.slice(0, 2).forEach((a) => announceIncomingAlert(a));
          }
        }
      } catch {
        // Ignore transient network errors
      }
    },
    [announceIncomingAlert],
  );

  // Keep open alert count, unified device status, and simulator synced
  useEffect(() => {
    if (!user) {
      statusSeqRef.current += 1;
      simSeqRef.current += 1;
      alertsSeqRef.current += 1;
      seenAlertUidsRef.current = { LIVE: new Set(), DEMO: new Set() };
      seededModesRef.current = { LIVE: false, DEMO: false };
      seenAnomalyUidsRef.current.clear();
      recentIncidentRef.current.clear();
      return;
    }
    void syncAlerts(dataMode);
    void refreshSystemStatus(dataMode);
    void refreshSimulator(dataMode);
  }, [user, dataMode, refreshTick, syncAlerts, refreshSystemStatus, refreshSimulator]);

  // Periodic background health, heartbeat freshness, and alert sync every 5s
  useEffect(() => {
    if (!user) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      const activeMode = getApiMode();
      void refreshSystemStatus(activeMode);
      void syncAlerts(activeMode);
    }, 5000);
    return () => clearInterval(timer);
  }, [user, dataMode, refreshSystemStatus, syncAlerts]);

  const requestModeSwitch = useCallback(
    (next: DataMode) => {
      const apply = () => {
        // Invalidate any in-flight responses from the previous mode immediately
        statusSeqRef.current += 1;
        simSeqRef.current += 1;
        alertsSeqRef.current += 1;
        setApiMode(next);
        setSystemStatus(null);
        setOpenAlertsCount(0);
        if (next !== 'DEMO') {
          setSimulator(null);
        }
        setDataModeState(next);
        setRefreshTick((t) => t + 1);
        notify(
          next === 'DEMO' ? 'warning' : 'info',
          next === 'DEMO'
            ? 'Switched to DEMO mode — all telemetry, alerts, and evaluations are SIMULATED DATA.'
            : 'Switched to LIVE mode — monitoring physical BLE gateways and real telemetry.'
        );
      };
      apply();
    },
    [notify]
  );

  const login = useCallback(async (username: string, password: string, rememberMe = true) => {
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, rememberMe }),
    });
    applySavedUsernamePreference(res.user.username, rememberMe);
    if (rememberMe) {
      void storeBrowserCredential(res.user.username, password, res.user.full_name);
    }
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    setRefreshTick((t) => t + 1);
    notify('success', `Signed in as ${res.user.full_name} (${res.user.role_name})`);
  }, [notify]);

  const setupAdmin = useCallback(async (params: { username: string; email: string; full_name: string; password: string; rememberMe?: boolean }) => {
    const rememberMe = params.rememberMe !== false;
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ ...params, rememberMe }),
    });
    applySavedUsernamePreference(res.user.username, rememberMe);
    if (rememberMe) {
      void storeBrowserCredential(res.user.username, params.password, res.user.full_name);
    }
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    setRefreshTick((t) => t + 1);
    notify('success', `Administrator "${res.user.username}" created and signed in.`);
  }, [notify]);

  const register = useCallback(async (params: { username: string; email: string; full_name: string; password: string; rememberMe?: boolean }) => {
    const rememberMe = params.rememberMe !== false;
    const res = await apiFetch<{ user: User; token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ ...params, rememberMe }),
    });
    applySavedUsernamePreference(res.user.username, rememberMe);
    if (rememberMe) {
      void storeBrowserCredential(res.user.username, params.password, res.user.full_name);
    }
    setApiToken(res.token);
    setUser(res.user);
    setActivePage('overview');
    setRefreshTick((t) => t + 1);
    notify('success', `Account "${res.user.username}" created (${res.user.role_name}).`);
  }, [notify]);

  const logout = useCallback(() => {
    setApiToken(null);
    setUser(null);
    setSimulator(null);
    setOpenAlertsCount(0);
    setActivePage('overview');
    notify('info', 'Signed out of operator session.');
  }, [notify]);

  const value = useMemo<AppContextValue>(() => ({
    presentation,
    setPresentation,
    dataMode,
    requestModeSwitch,
    activePage,
    setActivePage,
    settingsTab,
    setSettingsTab,
    openSettingsTab,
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
    systemStatus,
    refreshSystemStatus,
    notify,
    soundEnabled,
    toggleSound,
    appearance,
    setAppearance,
    toggleAppearance,
    confirmAction,
    openAlertsCount,
    setOpenAlertsCount,
  }), [
    presentation, dataMode, requestModeSwitch, activePage, settingsTab, openSettingsTab,
    selectedAssetId, user, authLoading, login, setupAdmin, register,
    logout, wsConnected, reconnectWs, refreshTick, triggerRefresh, simulator,
    refreshSimulator, systemStatus, refreshSystemStatus, notify, soundEnabled, toggleSound,
    appearance, toggleAppearance, confirmAction, openAlertsCount,
  ]);

  return (
    <AppContext.Provider value={value}>
      {children}

      {/* Global Popup Notifications */}
      <div
        aria-live="polite"
        aria-label="Live notifications"
        className="fixed top-20 right-4 sm:right-6 z-50 flex flex-col gap-2.5 w-[calc(100vw-2rem)] max-w-sm pointer-events-none"
      >
        {toasts.map((t) => {
          const isHigh = t.severity === 'Critical' || t.severity === 'High' || t.type === 'error';
          const isWarn = t.severity === 'Medium' || t.type === 'warning';
          const isSuccess = t.type === 'success';
          const accentBar = isHigh
            ? 'bg-red-600'
            : isWarn
            ? 'bg-amber-500'
            : isSuccess
            ? 'bg-emerald-600'
            : 'bg-[#0D597C]';
          const iconWrap = isHigh
            ? 'bg-red-50 text-red-600 border-red-200'
            : isWarn
            ? 'bg-amber-50 text-amber-600 border-amber-200'
            : isSuccess
            ? 'bg-emerald-50 text-emerald-600 border-emerald-200'
            : 'bg-[#EBF6FB] text-[#0D597C] border-[#B6DFEF]';

          return (
            <div
              key={t.id}
              role="status"
              className="pointer-events-auto relative overflow-hidden rounded-2xl border border-[#E1E6EF] bg-white shadow-lg p-3.5 pl-4 flex items-start gap-3 transition-all"
            >
              <span aria-hidden="true" className={`absolute left-0 top-0 bottom-0 w-1 ${accentBar}`} />
              <div className={`w-8 h-8 rounded-xl border flex items-center justify-center shrink-0 mt-0.5 ${iconWrap}`}>
                {isHigh ? (
                  <ShieldAlert className="w-4 h-4" />
                ) : isWarn ? (
                  <AlertTriangle className="w-4 h-4" />
                ) : isSuccess ? (
                  <CheckCircle2 className="w-4 h-4" />
                ) : t.severity ? (
                  <Bell className="w-4 h-4" />
                ) : (
                  <Info className="w-4 h-4" />
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 truncate">
                    {t.title || (isHigh ? 'Alert' : isWarn ? 'Warning' : isSuccess ? 'Confirmed' : 'Notification')}
                  </span>
                  <span className="text-[10px] text-slate-600 whitespace-nowrap shrink-0 tabular-nums">
                    {t.timestamp}
                  </span>
                </div>
                <p className="text-xs text-slate-700 leading-relaxed line-clamp-3">{t.message}</p>
                {(t.actionLabel || t.severity) && (
                  <div className="pt-1 flex items-center justify-between gap-2">
                    {t.severity ? (
                      <span
                        className={`text-[11px] font-semibold ${
                          isHigh ? 'text-red-700' : isWarn ? 'text-amber-800' : 'text-[#0D597C]'
                        }`}
                      >
                        {t.severity} severity
                      </span>
                    ) : (
                      <span />
                    )}
                    {t.actionLabel && t.onAction && (
                      <button
                        type="button"
                        onClick={() => {
                          t.onAction?.();
                          setToasts((prev) => prev.filter((x) => x.id !== t.id));
                        }}
                        className="text-xs font-semibold text-[#0D597C] hover:text-[#09415B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] rounded"
                      >
                        {t.actionLabel} →
                      </button>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                aria-label="Dismiss notification"
                className="p-1 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-[#F4F6FA] shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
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
