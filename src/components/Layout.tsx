import React, { useState } from 'react';
import {
  LayoutDashboard,
  MapPin,
  Package,
  Router,
  ShieldAlert,
  FileBarChart2,
  History,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  WifiOff,
  User as UserIcon,
  LogOut,
  Sun,
  Moon,
  Bell,
} from 'lucide-react';
import { useApp, type NavPageId } from '../context/AppContext.js';

interface NavGroupItem {
  id: NavPageId;
  match: NavPageId[];
  label: string;
  icon: React.FC<{ className?: string }>;
  section?: string;
}

const NAV_ITEMS: NavGroupItem[] = [
  { id: 'overview', match: ['overview'], label: 'Overview', icon: LayoutDashboard, section: 'Monitor' },
  { id: 'live-tracking', match: ['live-tracking'], label: 'Live Tracking', icon: MapPin },
  { id: 'anomalies', match: ['anomalies', 'eta', 'congestion'], label: 'Anomalies & ETA', icon: ShieldAlert },
  { id: 'gateways', match: ['gateways', 'gateway-api'], label: 'Gateways & API', icon: Router, section: 'Floor & Setup' },
  { id: 'assets', match: ['assets', 'beacons', 'zones', 'workflows'], label: 'Assets & Zones', icon: Package },
  { id: 'events', match: ['events', 'explorer', 'notifications'], label: 'History & Alerts', icon: History, section: 'Records & Admin' },
  { id: 'reports', match: ['reports'], label: 'Reports', icon: FileBarChart2 },
  { id: 'settings', match: ['settings'], label: 'Settings', icon: Settings },
];

export const Layout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    theme,
    toggleTheme,
    activePage,
    setActivePage,
    user,
    logout,
    wsConnected,
    reconnectWs,
    openAlertsCount,
  } = useApp();

  const [collapsed, setCollapsed] = useState(false);
  const [showAccountModal, setShowAccountModal] = useState(false);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 h-14 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={() => setCollapsed((c) => !c)}
            className="p-2 rounded-lg text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0 font-bold text-xs">
              BLE
            </div>
            <span className="font-display font-semibold text-sm md:text-base text-slate-900 dark:text-slate-100 truncate">
              BLE Asset Analytics
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* Live Gateway API Indicator */}
          <div
            title="Live Gateway REST API Mode"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 whitespace-nowrap"
          >
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>LIVE API</span>
          </div>

          {!wsConnected && (
            <button
              type="button"
              onClick={reconnectWs}
              title="Live update stream disconnected — click to reconnect"
              className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 whitespace-nowrap"
            >
              <WifiOff className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Reconnect</span>
            </button>
          )}

          {/* Alerts Trigger */}
          <button
            onClick={() => setActivePage('notifications')}
            title="View active alerts"
            className="relative inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap"
          >
            <Bell className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
            <span className="hidden md:inline">Alerts</span>
            {openAlertsCount > 0 && (
              <span className="font-mono tabular-nums text-xs font-semibold text-red-700 dark:text-red-400">
                ({openAlertsCount})
              </span>
            )}
          </button>

          {/* Theme Switcher */}
          <button
            onClick={toggleTheme}
            title={theme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme'}
            className="inline-flex items-center justify-center p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5 text-amber-400" /> : <Moon className="w-3.5 h-3.5 text-slate-600" />}
          </button>

          {/* User Profile & Sign Out */}
          <button
            onClick={() => setShowAccountModal(true)}
            className="inline-flex items-center gap-2 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 whitespace-nowrap"
          >
            <UserIcon className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            <span className="hidden sm:inline">{user ? user.full_name : 'Account'}</span>
          </button>
          <button
            onClick={logout}
            title="Sign out"
            className="inline-flex items-center gap-1.5 p-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-red-50 dark:hover:bg-red-950/40 text-slate-700 dark:text-slate-200 hover:text-red-700 dark:hover:text-red-300 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      <div className="flex-1 flex min-h-0">
        {/* Collapsible Left Sidebar */}
        <aside
          className={`bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 shrink-0 transition-all duration-200 flex flex-col ${
            collapsed ? 'w-16' : 'w-56'
          }`}
        >
          <nav className="flex-1 py-3 px-2.5 space-y-0.5 overflow-y-auto">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = item.match.includes(activePage);
              return (
                <React.Fragment key={item.id}>
                  {!collapsed && item.section && (
                    <div className="px-3 pt-3.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                      {item.section}
                    </div>
                  )}
                  <button
                    onClick={() => setActivePage(item.id)}
                    title={collapsed ? item.label : undefined}
                    className={`w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100/70 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-blue-600 dark:text-blue-400' : 'text-slate-500 dark:text-slate-400'}`} />
                      {!collapsed && <span className="truncate">{item.label}</span>}
                    </span>
                    {!collapsed && item.id === 'events' && openAlertsCount > 0 && (
                      <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded-full bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300">
                        {openAlertsCount}
                      </span>
                    )}
                  </button>
                </React.Fragment>
              );
            })}
          </nav>

          {!collapsed && (
            <div className="p-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
              <div className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-200">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span>Live Gateway API</span>
              </div>
              <div className="mt-0.5 text-[11px]">
                Real-time BLE API telemetry
              </div>
            </div>
          )}
        </aside>

        {/* Main Content Viewport */}
        <main className="flex-1 min-w-0 p-5 md:p-6 overflow-y-auto">
          {children}
        </main>
      </div>

      {/* Active Operator Session Details Modal */}
      {showAccountModal && user && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Active Operator Session</h3>
              <button
                onClick={() => setShowAccountModal(false)}
                className="text-xs text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
              >
                Close
              </button>
            </div>

            <div className="p-3.5 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg text-xs space-y-1.5">
              <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">{user.full_name}</div>
              <div className="text-slate-600 dark:text-slate-300 font-mono">
                @{user.username} · {user.email}
              </div>
              <div className="text-slate-700 dark:text-slate-200">
                Role: <span className="font-semibold text-blue-700 dark:text-blue-400">{user.role_name}</span>
              </div>
              <div className="text-slate-500 dark:text-slate-400 pt-1">
                Permissions: {user.permissions.join(', ')}
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setShowAccountModal(false)}
                className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
              >
                Keep Working
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowAccountModal(false);
                  logout();
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg"
              >
                <LogOut className="w-3.5 h-3.5" /> Sign Out & Switch Account
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
