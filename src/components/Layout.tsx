import React, { useEffect, useRef, useState } from 'react';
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
  LogOut,
  Bell,
  AlertTriangle,
  ChevronDown,
  Menu,
  Search,
  X,
  Sun,
  Moon,
  CheckCircle2,
  XCircle,
  FlaskConical,
  Clock,
} from 'lucide-react';
import { useApp, type NavPageId } from '../context/AppContext.js';
import { formatLocalTime, resolveAppUrl } from '../lib/api.js';

interface NavGroupItem {
  id: NavPageId;
  match: NavPageId[];
  label: string;
  icon: React.FC<{ className?: string }>;
  section?: string;
}

const NAV_ITEMS: NavGroupItem[] = [
  { id: 'overview', match: ['overview'], label: 'Dashboard', icon: LayoutDashboard, section: 'Workspace' },
  { id: 'live-tracking', match: ['live-tracking'], label: 'Live Tracking', icon: MapPin },
  {
    id: 'anomalies',
    match: ['anomalies', 'eta', 'congestion', 'forecast-performance', 'demo2-intelligence'],
    label: 'Anomalies & AI',
    icon: ShieldAlert,
  },
  { id: 'gateways', match: ['gateways', 'gateway-api'], label: 'Gateways & API', icon: Router, section: 'Floor & Setup' },
  { id: 'assets', match: ['assets', 'beacons', 'zones', 'workflows'], label: 'Assets & Zones', icon: Package },
  { id: 'events', match: ['events', 'explorer', 'notifications'], label: 'History & Alerts', icon: History, section: 'Records & Admin' },
  { id: 'reports', match: ['reports'], label: 'Reports', icon: FileBarChart2 },
  { id: 'settings', match: ['settings'], label: 'Settings', icon: Settings },
];

interface SearchPageEntry {
  id: NavPageId;
  label: string;
  section: string;
  keywords: string;
}

const SEARCH_PAGES: SearchPageEntry[] = [
  { id: 'overview', label: 'Warehouse Dashboard', section: 'Workspace', keywords: 'overview summary kpis home' },
  { id: 'live-tracking', label: 'Live Tracking', section: 'Workspace', keywords: 'map floorplan rssi signal assets' },
  { id: 'anomalies', label: 'Anomalies', section: 'Anomalies & AI', keywords: 'alerts outliers route deviations detection methodology markov anomaly score' },
  { id: 'eta', label: 'Dispatch ETA', section: 'Anomalies & AI', keywords: 'sla predictions delivery time' },
  { id: 'congestion', label: 'Congestion', section: 'Anomalies & AI', keywords: 'bottlenecks traffic dwell zones' },
  { id: 'demo2-intelligence', label: 'Asset Intelligence', section: 'Anomalies & AI', keywords: 'cart motion speed route assignment ETA bottleneck' },
  { id: 'forecast-performance', label: 'Forecast Performance', section: 'Anomalies & AI', keywords: 'validation calibration accuracy drift reliability model card' },
  { id: 'gateways', label: 'Gateways', section: 'Floor & Setup', keywords: 'antennas receivers ble hardware detection thresholds heartbeat timeout signal rssi' },
  { id: 'gateway-api', label: 'Gateway API', section: 'Floor & Setup', keywords: 'endpoints webhook ingest packets' },
  { id: 'assets', label: 'Assets', section: 'Floor & Setup', keywords: 'carts pallets equipment inventory' },
  { id: 'beacons', label: 'BLE Beacons', section: 'Floor & Setup', keywords: 'tags mac battery sensors' },
  { id: 'zones', label: 'Zones', section: 'Floor & Setup', keywords: 'receiving storage dispatch areas' },
  { id: 'workflows', label: 'Workflows', section: 'Floor & Setup', keywords: 'routes rules dwell thresholds' },
  { id: 'events', label: 'Event History', section: 'Records & Admin', keywords: 'movements transitions log' },
  { id: 'explorer', label: 'Data Explorer', section: 'Records & Admin', keywords: 'raw telemetry packets rssi imu' },
  { id: 'notifications', label: 'Active Alerts', section: 'Records & Admin', keywords: 'warnings offline queue critical battery low battery notifications' },
  { id: 'reports', label: 'Reports', section: 'Records & Admin', keywords: 'export csv pdf analytics report charts graphs' },
  { id: 'settings', label: 'Settings', section: 'Records & Admin', keywords: 'account preferences simulator config' },
];

export const Layout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    dataMode,
    requestModeSwitch,
    activePage,
    setActivePage,
    user,
    logout,
    wsConnected,
    reconnectWs,
    openAlertsCount,
    systemStatus,
    appearance,
    toggleAppearance,
    presentation,
  } = useApp();

  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchHighlightIdx, setSearchHighlightIdx] = useState(0);
  const searchRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const mobileMenu = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === 'Escape') {
        if (searchOpen) setSearchOpen(false);
        if (accountMenuOpen) setAccountMenuOpen(false);
        if (mobileNavOpen) {
          setMobileNavOpen(false);
          mobileMenu.current?.focus();
        }
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (searchOpen && searchRef.current && !searchRef.current.contains(event.target as Node)) {
        setSearchOpen(false);
      }
      if (accountMenuOpen && accountMenuRef.current && !accountMenuRef.current.contains(event.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [mobileNavOpen, accountMenuOpen, searchOpen]);

  useEffect(() => {
    if (mobileNavOpen) drawerClose.current?.focus();
  }, [mobileNavOpen]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredPages = trimmedQuery
    ? SEARCH_PAGES.filter(
        (p) =>
          p.label.toLowerCase().includes(trimmedQuery) ||
          p.section.toLowerCase().includes(trimmedQuery) ||
          p.keywords.toLowerCase().includes(trimmedQuery),
      )
    : SEARCH_PAGES.slice(0, 6);

  const activeSystemStatus = systemStatus && systemStatus.data_mode === dataMode ? systemStatus : null;
  const badgeStatus = dataMode === 'DEMO' ? 'SIMULATED' : activeSystemStatus?.system_status ?? 'Checking';
  const badgeStyle =
    badgeStatus === 'LIVE'
      ? {
          wrap: 'bg-emerald-50 border-emerald-300 text-emerald-800',
          Icon: CheckCircle2,
        }
      : badgeStatus === 'DEGRADED'
      ? {
          wrap: 'bg-amber-50 border-amber-300 text-amber-900',
          Icon: AlertTriangle,
        }
      : badgeStatus === 'SIMULATED'
      ? {
          wrap: 'bg-[#EBF6FB] border-[#B6DFEF] text-[#09415B]',
          Icon: FlaskConical,
        }
      : badgeStatus === 'OFFLINE'
      ? { wrap: 'bg-red-50 border-red-300 text-red-800', Icon: XCircle }
      : { wrap: 'bg-slate-50 border-slate-300 text-slate-700', Icon: Clock };
  const BadgeIcon = badgeStyle.Icon;

  const lastDataLabel = activeSystemStatus?.last_data_utc
    ? `Last data: ${formatLocalTime(activeSystemStatus.last_data_utc)}`
    : activeSystemStatus
    ? 'Last data: None received'
    : 'Checking gateway freshness...';

  const initials = (user?.full_name || user?.username || 'OP')
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const currentSection = SEARCH_PAGES.find((item) => item.id === activePage);

  const navigateTo = (id: NavPageId) => {
    setActivePage(id);
    setMobileNavOpen(false);
  };

  const renderNavContent = (isCompact: boolean) => (
    <>
      <div className="flex flex-col min-h-0 flex-1">
        {/* Brand Header */}
        <div
          className={`h-16 flex items-center border-b border-[var(--line-soft)] ${
            isCompact ? 'px-2 justify-center' : 'px-4 justify-between gap-2'
          }`}
        >
          <button
            type="button"
            onClick={() => navigateTo('overview')}
            aria-label={`${presentation.name} home`}
            title={[presentation.company, presentation.name].filter(Boolean).join(' · ')}
            className="flex items-center gap-2.5 min-w-0 text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
          >
            <img
              src={presentation.logo || resolveAppUrl('/app-logo.png')}
              alt={presentation.company || presentation.name || 'WMS'}
              className="w-9 h-9 object-contain shrink-0 drop-shadow-xs"
            />
            {!isCompact && (
              <span className="min-w-0">
                <span className="block font-display font-bold text-base text-slate-900 truncate">{presentation.name}</span>
                {(presentation.subtitle || presentation.company) && (
                  <span className="block text-xs text-slate-600 truncate">{presentation.subtitle || presentation.company}</span>
                )}
              </span>
            )}
          </button>
          {!isCompact && (
            <button
              type="button"
              ref={mobileNavOpen ? drawerClose : undefined}
              onClick={() => {
                if (mobileNavOpen) {
                  setMobileNavOpen(false);
                  mobileMenu.current?.focus();
                } else setCollapsed(true);
              }}
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-[#F4F6FA] transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
              aria-label={mobileNavOpen ? 'Close navigation menu' : 'Collapse sidebar'}
              title={mobileNavOpen ? 'Close menu' : 'Collapse sidebar'}
            >
              {mobileNavOpen ? <X className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
          )}
        </div>

        {/* Navigation Links */}
        <nav aria-label="Main navigation" className="flex-1 py-3 px-3 space-y-1 overflow-y-auto">
          {isCompact && (
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              className="w-full flex items-center justify-center py-2 mb-1 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-[#F4F6FA] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
              aria-label="Expand sidebar"
              title="Expand sidebar"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = item.match.includes(activePage);
            return (
              <React.Fragment key={item.id}>
                {!isCompact && item.section && (
                  <div className="px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wide text-slate-600">
                    {item.section}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={isCompact ? item.label : undefined}
                  title={isCompact ? item.label : undefined}
                  className={`w-full flex items-center justify-between gap-2.5 px-3.5 py-2 rounded-lg text-sm transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                    isActive
                      ? 'bg-[#EBF6FB] text-[#09415B] font-semibold ring-1 ring-inset ring-[#B6DFEF]'
                      : 'text-slate-700 font-medium hover:text-slate-900 hover:bg-[#F4F6FA]'
                  }`}
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-[#0D597C]' : 'text-slate-600'}`} />
                    {!isCompact && <span className="truncate">{item.label}</span>}
                  </span>
                  {!isCompact && item.id === 'events' && openAlertsCount > 0 && (
                    <span className="rounded-full bg-red-700 px-1.5 py-0.5 text-[10px] font-mono font-bold text-white">
                      {openAlertsCount}
                    </span>
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-[var(--line-soft)] p-3">
        {!isCompact && user && <p className="mb-1 px-3 pt-1.5 text-xs font-medium text-slate-600">{user.role_name}</p>}
        <button
          type="button"
          onClick={logout}
          aria-label="Sign out"
          title="Sign out"
          className="w-full flex items-center justify-center sm:justify-start gap-2.5 px-3.5 py-2.5 rounded-xl text-sm font-medium text-slate-700 hover:text-slate-900 hover:bg-[#F4F6FA] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <LogOut className="w-4 h-4 shrink-0" />
          {!isCompact && <span>Sign out</span>}
        </button>
      </div>
    </>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[var(--canvas-lavender)] text-slate-900 relative overflow-x-clip">
      <a href="#warehouse-content" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:font-semibold focus:text-[#0A4662]">Skip to main content</a>
      {/* Persistent Watermark when SIMULATED / DEMO mode is active */}
      {(dataMode === 'DEMO' || badgeStatus === 'SIMULATED') && (
        <>
          <div className="demo-banner bg-amber-300 border-b border-amber-400 text-slate-950 px-4 py-1.5 text-xs font-bold tracking-wide flex flex-wrap items-center justify-between gap-2 z-40">
            <div className="flex items-center gap-2 min-w-0">
              <FlaskConical className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate sm:whitespace-normal">
                SIMULATED DATA — Demo simulator active. Metrics and alerts shown here do not reflect live hardware.
              </span>
            </div>
            <button
              type="button"
              onClick={() => requestModeSwitch('LIVE')}
              className="demo-banner-btn px-2.5 py-1 rounded-lg bg-white text-slate-900 border border-amber-600/40 text-[11px] font-semibold hover:bg-amber-50 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-950"
            >
              Switch to LIVE Mode
            </button>
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none fixed inset-0 z-10 flex items-center justify-center overflow-hidden select-none opacity-[0.04]"
          >
            <span className="-rotate-24 text-6xl md:text-8xl font-black tracking-[0.2em] uppercase text-amber-700 whitespace-nowrap">
              SIMULATED DATA
            </span>
          </div>
        </>
      )}

      <div className="flex-1 flex min-h-0 relative z-20 min-w-0">
        {/* Desktop Sidebar */}
        <aside
          className={`sticky top-0 hidden h-dvh max-h-dvh self-start md:flex bg-[var(--navigation-surface)] text-slate-900 border-r border-[var(--line-soft)] shrink-0 motion-safe:transition-[width] duration-200 flex-col justify-between ${
            collapsed ? 'w-20' : 'w-[220px]'
          }`}
        >
          {renderNavContent(collapsed)}
        </aside>

        {/* Mobile Drawer Sidebar */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 md:hidden flex">
            <div
              className="fixed inset-0 bg-slate-900/40"
              aria-hidden="true"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside id="mobile-navigation" className="relative w-64 max-w-[82vw] bg-[var(--navigation-surface)] text-slate-900 border-r border-[var(--line-soft)] flex flex-col justify-between z-10 h-full shadow-xl">
              {renderNavContent(false)}
            </aside>
          </div>
        )}

        {/* Right Main Column */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Top Bar */}
          <header className="sticky top-0 z-30 min-h-16 bg-white border-b border-[var(--line-soft)] px-3 sm:px-5 lg:px-7 py-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                ref={mobileMenu}
                type="button"
                aria-expanded={mobileNavOpen}
                aria-controls={mobileNavOpen ? 'mobile-navigation' : undefined}
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation menu"
                className="md:hidden inline-flex items-center justify-center w-9 h-9 rounded-xl border border-[#E1E6EF] bg-white text-slate-700 hover:bg-[#F6F7FB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
              >
                <Menu className="w-4 h-4" />
              </button>
              <div ref={searchRef} className="relative flex-1 sm:flex-initial w-full max-w-[280px] sm:w-64 md:w-72">
                <Search
                  className="w-3.5 h-3.5 text-slate-600 pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  role="searchbox"
                  value={searchQuery}
                  onFocus={() => setSearchOpen(true)}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSearchHighlightIdx(0);
                    setSearchOpen(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown' && filteredPages.length > 0) {
                      e.preventDefault();
                      setSearchOpen(true);
                      setSearchHighlightIdx((idx) => (idx + 1) % filteredPages.length);
                    } else if (e.key === 'ArrowUp' && filteredPages.length > 0) {
                      e.preventDefault();
                      setSearchOpen(true);
                      setSearchHighlightIdx((idx) => (idx - 1 + filteredPages.length) % filteredPages.length);
                    } else if (e.key === 'Enter' && filteredPages.length > 0) {
                      e.preventDefault();
                      const chosen = filteredPages[Math.min(searchHighlightIdx, filteredPages.length - 1)] ?? filteredPages[0];
                      navigateTo(chosen.id);
                      setSearchQuery('');
                      setSearchOpen(false);
                    }
                  }}
                  placeholder="Find a workspace page… (Ctrl+K)"
                  aria-label="Search workspace"
                  className="w-full pl-8 pr-14 py-1.5 text-xs text-slate-900 placeholder:text-slate-600 bg-[#F4F6FA] border border-[#E1E6EF] rounded-xl focus:bg-white focus:border-[#0D597C] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] transition-colors"
                />
                {!searchQuery && (
                  <kbd className="pointer-events-none hidden sm:inline-flex items-center rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-500 absolute right-2 top-1/2 -translate-y-1/2">
                    Ctrl+K
                  </kbd>
                )}
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setSearchOpen(true);
                    }}
                    aria-label="Clear search"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-600 hover:text-slate-900 p-0.5 rounded focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#0D597C]"
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                )}

                {searchOpen && (
                  <div
                    role="listbox"
                    aria-label="Search results"
                    className="absolute left-0 right-0 mt-1.5 rounded-xl border border-[#E1E6EF] bg-white shadow-lg py-1.5 z-50 max-h-72 overflow-y-auto"
                  >
                    {filteredPages.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-slate-600">No matching views found.</div>
                    ) : (
                      filteredPages.map((item, idx) => (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={activePage === item.id || idx === searchHighlightIdx}
                          onMouseEnter={() => setSearchHighlightIdx(idx)}
                          onClick={() => {
                            navigateTo(item.id);
                            setSearchQuery('');
                            setSearchOpen(false);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C] ${
                            activePage === item.id || idx === searchHighlightIdx
                              ? 'bg-[#EBF6FB] text-[#09415B] font-semibold'
                              : 'text-slate-800 hover:bg-[#F4F6FA] hover:text-slate-950'
                          }`}
                        >
                          <span className="truncate">{item.label}</span>
                          <span className="text-[11px] text-slate-600 shrink-0">{item.section}</span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2 min-w-0">
              {/* Unified Device Status Indicator (icon + explicit text, never color-only) */}
              <button
                type="button"
                onClick={() => setActivePage('gateways')}
                title={`${activeSystemStatus?.reason || 'Checking telemetry status'} · ${lastDataLabel}`}
                aria-label={`System telemetry status: ${badgeStatus}. ${activeSystemStatus?.reason || ''}`}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-xl border whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${badgeStyle.wrap}`}
              >
                <BadgeIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{badgeStatus}</span>
              </button>

              {/* LIVE / DEMO Dropdown */}
              <div className="relative">
                <select
                  aria-label="Telemetry data mode"
                  value={dataMode}
                  onChange={(e) => requestModeSwitch(e.target.value === 'DEMO' ? 'DEMO' : 'LIVE')}
                  className={`appearance-none pl-3 pr-7 py-1.5 text-xs font-semibold rounded-xl border transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                    dataMode === 'DEMO'
                      ? 'bg-[#EBF6FB] text-[#09415B] border-[#B6DFEF]'
                      : 'bg-white border-[#E1E6EF] text-slate-800 hover:bg-[#F6F7FB]'
                  }`}
                >
                  <option value="LIVE">Live mode</option>
                  <option value="DEMO">Demo mode</option>
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-slate-600 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
              </div>

              {/* Opt-in Persistent Light / Dark Appearance Toggle */}
              <button
                type="button"
                onClick={toggleAppearance}
                aria-pressed={appearance === 'dark'}
                aria-label={appearance === 'dark' ? 'Switch to light appearance' : 'Switch to dark appearance'}
                title={appearance === 'dark' ? 'Switch to light appearance' : 'Switch to dark appearance'}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-xl border border-[#E1E6EF] bg-white hover:bg-[#F6F7FB] text-slate-800 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                {appearance === 'dark' ? (
                  <Sun className="w-3.5 h-3.5 shrink-0 text-amber-600" aria-hidden="true" />
                ) : (
                  <Moon className="w-3.5 h-3.5 shrink-0 text-slate-700" aria-hidden="true" />
                )}
                <span className="hidden lg:inline">{appearance === 'dark' ? 'Light' : 'Dark'}</span>
              </button>

              {!wsConnected && (
                <button
                  type="button"
                  onClick={reconnectWs}
                  aria-label="Reconnect live update stream"
                  title="Live update stream disconnected — click to reconnect"
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-xl border bg-red-50 border-red-300 text-red-800 hover:bg-red-100 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                >
                  <WifiOff className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Reconnect</span>
                </button>
              )}

              {/* Alerts Bell */}
              <button
                type="button"
                onClick={() => setActivePage('notifications')}
                aria-label={`View active alerts (${openAlertsCount} open)`}
                title="View active alerts"
                className="relative inline-flex items-center justify-center w-9 h-9 rounded-xl border border-[#E1E6EF] bg-white hover:bg-[#F6F7FB] text-slate-800 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <Bell className="w-4 h-4" aria-hidden="true" />
                {openAlertsCount > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-red-700 text-white text-[10px] font-mono font-bold flex items-center justify-center">
                    {openAlertsCount}
                  </span>
                )}
              </button>

              {/* Operator Menu Dropdown */}
              <div className="relative" ref={accountMenuRef}>
                <button
                  type="button"
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setAccountMenuOpen((o) => !o)}
                  aria-label={`Account menu for ${user?.full_name || 'Operator'}`}
                  title={user ? `${user.full_name} (${user.role_name})` : 'Account'}
                  className="w-9 h-9 rounded-full bg-[#EBF6FB] text-[#09415B] text-xs font-bold flex items-center justify-center ring-1 ring-[#B6DFEF] hover:ring-[#0D597C] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] transition-all shrink-0"
                >
                  {initials}
                </button>

                {accountMenuOpen && user && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-2 w-56 rounded-xl border border-[#E1E6EF] bg-white shadow-lg py-1.5 z-50 text-xs"
                  >
                    <div className="px-3 py-2 border-b border-[#F1F4F9]">
                      <div className="font-semibold text-slate-900 truncate">{user.full_name}</div>
                      <div className="text-slate-600 truncate">{user.role_name} · @{user.username}</div>
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        setShowAccountModal(true);
                      }}
                      className="w-full text-left px-3 py-2 text-slate-800 hover:bg-[#F4F6FA] hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C]"
                    >
                      Session details
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        navigateTo('settings');
                      }}
                      className="w-full text-left px-3 py-2 text-slate-800 hover:bg-[#F4F6FA] hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C]"
                    >
                      Settings
                    </button>
                    <div className="my-1 border-t border-[#F1F4F9]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        logout();
                      }}
                      className="w-full text-left px-3 py-2 text-red-700 hover:bg-red-50 font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C]"
                    >
                      Sign out
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          {/* Main Content Viewport */}
          <main id="warehouse-content" tabIndex={-1} className="mx-auto w-full max-w-[1540px] flex-1 min-w-0 space-y-5 px-3 py-5 sm:px-5 lg:px-7 lg:py-7">
            {activePage !== 'overview' && currentSection && (
              <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <button type="button" onClick={() => navigateTo('overview')} className="font-medium hover:underline focus-visible:outline-2 focus-visible:outline-[#0D597C]">Dashboard</button>
                <span aria-hidden="true">/</span>
                <span aria-current="page" className="font-semibold text-slate-900 dark:text-slate-100">{currentSection.label}</span>
              </nav>
            )}
            {activePage !== 'overview' && dataMode === 'LIVE' && (badgeStatus === 'OFFLINE' || badgeStatus === 'DEGRADED') && systemStatus && (
              <div
                className={`rounded-2xl border px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-2 bg-white shadow-xs ${
                  badgeStatus === 'OFFLINE'
                    ? 'border-red-200 text-red-800'
                    : 'border-amber-200 text-amber-800'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>
                    <strong>Telemetry {badgeStatus}:</strong> {systemStatus.reason} ({lastDataLabel})
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setActivePage('gateways')}
                  className="underline font-semibold hover:opacity-80 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C] rounded"
                >
                  Check Gateways &amp; Antennas
                </button>
              </div>
            )}

            {children}
          </main>
        </div>
      </div>

      {/* Active Operator Session Details Modal */}
      {showAccountModal && user && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-[#E1E6EF] rounded-2xl shadow-lg max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">Active Operator Session</h3>
              <button
                onClick={() => setShowAccountModal(false)}
                className="text-xs text-slate-500 hover:text-slate-900"
              >
                Close
              </button>
            </div>

            <div className="p-3.5 bg-[#F4F6FA] border border-[#E1E6EF] rounded-xl text-xs space-y-1.5">
              <div className="font-semibold text-sm text-slate-900">{user.full_name}</div>
              <div className="text-slate-600 font-mono">
                @{user.username} · {user.email}
              </div>
              <div className="text-slate-700">
                Role: <span className="font-semibold text-[#0D597C]">{user.role_name}</span>
              </div>
              <div className="text-slate-500 pt-1">
                Permissions: {user.permissions.join(', ')}
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setShowAccountModal(false)}
                className="px-4 py-2 text-xs font-medium bg-[#F4F6FA] text-slate-700 hover:bg-[#E1E6EF] rounded-xl"
              >
                Keep Working
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowAccountModal(false);
                  logout();
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-xl"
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
