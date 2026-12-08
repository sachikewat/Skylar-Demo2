import React, { useEffect, useState, useCallback } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  MapPin,
  Package,
  Radio,
  RefreshCw,
  Router,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp, type NavPageId } from '../context/AppContext.js';
import { InteractiveBarChart, SmoothAreaChart } from '../components/Charts.js';
import { StatusLabel } from '../components/StatusBadge.js';
import { DemoControlPanel } from '../components/DemoControlPanel.js';
import type {
  DataSufficiencyReport,
  GatewayApiEndpointStatus,
  MarkovModelSummary,
  OnboardingStatusReport,
  SystemStatusSummary,
} from '../types/index.js';

interface OverviewResponse {
  dataMode: string;
  observationCount?: number;
  systemStatus?: SystemStatusSummary;
  onboarding?: OnboardingStatusReport;
  markovSummary?: MarkovModelSummary;
  kpis: {
    totalAssets: number;
    activeAssets: number;
    inReceiving: number;
    inStorage: number;
    inDispatch: number;
    activeGateways: number;
    offlineGateways?: number;
    totalGateways: number;
    activeBeacons: number;
    totalBeacons: number;
    latestGatewayId?: string | null;
    latestRawDmacCount?: number;
    latestUniqueDmacCount?: number;
    openAnomalies: number;
    delayedAssets: number;
    avgDwellSec: number;
    lastPacketAtUtc?: string | null;
  };
  zoneDistribution: Array<{ name: string; count: number }>;
  dwellByZone: Array<{ zone: string; avgDwellSec: number; expectedDwellSec: number; assetCount: number }>;
  anomaliesByCategory: Array<{ anomaly_type: string; count: number }>;
  workflowStats: { completed: number; inProgress: number; delayed: number; anomalous: number };
  etas: Array<{
    asset_id: string;
    current_zone_name: string;
    predicted_dispatch_sec: number;
    delay_risk: string;
    sla_status: string;
    is_data_insufficient?: number | boolean;
  }>;
  gateways: Array<{
    gateway_id: string;
    name: string;
    status: string;
    obs_per_min: number;
    assigned_zone_name: string | null;
    assigned_zone_ids?: number[];
    assigned_zone_names?: string[];
    last_data_utc?: string | null;
  }>;
  beacons: Array<{ beacon_id: string; battery_level: number | null; status: string; signal_status: string }>;
  recentObservations?: Array<{
    id: number;
    beacon_id: string;
    gateway_id: string;
    ts_utc: string;
    raw_timestamp?: string | null;
    rssi_dbm: number;
    battery: number | null;
    source_endpoint?: string | null;
    is_test_packet?: number;
  }>;
  recentActivity: Array<{
    event_uid: string;
    ts_utc: string;
    asset_id: string;
    beacon_id: string;
    previous_zone_name: string | null;
    estimated_zone_name: string | null;
    transition_label: string;
    zone_confidence: number;
  }>;
  alerts: Array<{
    alert_uid: string;
    alert_type: string;
    severity: string;
    title: string;
    message: string;
    trigger_condition?: string | null;
    confidence_category?: string | null;
    created_at_utc: string;
  }>;
  dataSufficiency?: DataSufficiencyReport;
  gatewayApiEndpoints?: GatewayApiEndpointStatus[];
}

export const OverviewPage: React.FC = () => {
  const {
    dataMode,
    refreshTick,
    setActivePage,
    setSelectedAssetId,
    systemStatus: contextStatus,
    openAlertsCount,
  } = useApp();

  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [setupExpanded, setSetupExpanded] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [chartTab, setChartTab] = useState<'occupancy' | 'dwell'>('occupancy');
  const [zoneScope, setZoneScope] = useState<'All' | 'Receiving' | 'Storage' | 'Dispatch'>('All');
  const [movementTab, setMovementTab] = useState<'table' | 'trend'>('table');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<OverviewResponse>('/api/overview');
      setData(res);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load warehouse dashboard data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    load();
  }, [dataMode, load]);

  useEffect(() => {
    if (refreshTick > 0) load();
  }, [refreshTick, load]);

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => {
      load();
    }, 3000);
    return () => clearTimeout(timer);
  }, [error, load]);

  if (loading && !data) {
    return (
      <div className="space-y-6" aria-busy="true" aria-label="Loading Warehouse Dashboard">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="h-7 w-56 bg-white border border-[#E1E6EF] rounded-lg animate-pulse" />
            <div className="h-4 w-80 max-w-full bg-white border border-[#E1E6EF] rounded-lg animate-pulse" />
          </div>
          <div className="h-10 w-36 bg-white border border-[#E1E6EF] rounded-xl animate-pulse" />
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:gap-4 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-28 bg-white border border-[#E1E6EF] rounded-2xl animate-pulse" />
          ))}
        </div>
        <div className="h-80 bg-white border border-[#E1E6EF] rounded-2xl animate-pulse" />
      </div>
    );
  }

  if (!data) {
    return (
      <div
        role="alert"
        className="bg-white border border-red-200 rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4 text-sm text-red-800"
      >
        <div className="flex items-start gap-3 min-w-0">
          <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div>
            <h1 className="font-display text-base font-semibold text-slate-900">
              Unable to load Warehouse Dashboard
            </h1>
            <p className="text-xs text-red-700 mt-1">
              {error || 'The overview API did not return telemetry data.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            load();
          }}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#EA580C] hover:bg-[#C2410C] rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] focus-visible:ring-offset-2"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const k = data.kpis;
  const sysStatus = data.systemStatus || contextStatus;
  const resolvedSystemState = sysStatus?.system_status || (dataMode === 'DEMO' ? 'SIMULATED' : 'OFFLINE');
  const observationCount = data.observationCount ?? sysStatus?.observation_count ?? 0;
  const hasTelemetry = observationCount > 0;
  const hasTrackedAssets = k.totalAssets > 0;

  const mappedGatewaysCount =
    data.dataSufficiency?.mapped_gateways ??
    data.gateways.filter((g) => Boolean(g.assigned_zone_name || (g.assigned_zone_names && g.assigned_zone_names.length > 0))).length;
  const totalGatewaysCount = sysStatus?.total_gateways ?? k.totalGateways;
  const unmappedGatewaysCount =
    data.dataSufficiency?.unmapped_gateways ?? Math.max(0, totalGatewaysCount - mappedGatewaysCount);
  const boundAssetsCount = data.dataSufficiency?.bound_assets ?? 0;

  const onlineGatewaysCount = sysStatus?.online_gateways ?? k.activeGateways;
  const lastDataTs = sysStatus?.last_data_utc || k.lastPacketAtUtc || null;
  const bleLatestEp = data.gatewayApiEndpoints?.find((e) => e.endpoint_key === 'ble_latest');

  const onboarding = data.onboarding;
  const markov = data.markovSummary;
  const nextSetupStep = onboarding?.steps.find((s) => !s.completed) || null;

  const totalZoneOccupancy = (data.zoneDistribution || []).reduce((acc, z) => acc + z.count, 0);
  const hasZoneCoverage =
    hasTrackedAssets &&
    hasTelemetry &&
    (totalZoneOccupancy > 0 || (data.dataSufficiency?.assets_in_mapped_zones ?? 0) > 0);
  const hasMovements = data.recentActivity.length > 0;

  const activeAlertsTotal = Math.max(data.alerts.length, openAlertsCount);
  const highSeverityCount = data.alerts.filter(
    (al) => al.severity === 'High' || al.severity === 'Critical'
  ).length;

  const scopedZoneDist =
    zoneScope === 'All'
      ? data.zoneDistribution
      : data.zoneDistribution.filter((z) => z.name === zoneScope);
  const scopedDwell =
    zoneScope === 'All'
      ? data.dwellByZone
      : data.dwellByZone.filter((d) => d.zone === zoneScope);

  const stepTargetMap: Record<string, NavPageId> = {
    'gateways': 'gateways',
    'live-tracking': 'live-tracking',
    'assets': 'assets',
    'explorer': 'explorer',
    'gateway-api': 'gateway-api',
  };

  const actionableMetrics: Array<{
    label: string;
    value: string | number;
    detail: string;
    target: NavPageId;
    icon: React.FC<{ className?: string }>;
    highlight?: 'danger' | 'warn' | 'neutral';
  }> = [
    {
      label: 'Tracked assets',
      value: k.totalAssets,
      detail:
        k.totalAssets === 0
          ? '0 assigned to beacons · Assign assets'
          : `${k.activeAssets} active · ${k.inDispatch} in dispatch`,
      target: 'assets',
      icon: Package,
      highlight: k.totalAssets === 0 ? 'warn' : 'neutral',
    },
    {
      label: 'Gateways online',
      value: `${onlineGatewaysCount}/${totalGatewaysCount}`,
      detail:
        totalGatewaysCount === 0
          ? 'No gateways configured · Add gateway'
          : unmappedGatewaysCount > 0
          ? `${unmappedGatewaysCount} missing zone map · Map zones`
          : `${mappedGatewaysCount}/${totalGatewaysCount} mapped to zones`,
      target: 'gateways',
      icon: Router,
      highlight: onlineGatewaysCount === 0 && totalGatewaysCount > 0 ? 'danger' : unmappedGatewaysCount > 0 ? 'warn' : 'neutral',
    },
    {
      label: 'Open anomalies',
      value: k.openAnomalies,
      detail:
        !hasTelemetry || !hasTrackedAssets
          ? 'Tracking coverage incomplete'
          : k.openAnomalies > 0
          ? `${data.workflowStats.anomalous} asset${data.workflowStats.anomalous === 1 ? '' : 's'} flagged · Review`
          : 'No anomalies in observed routes',
      target: 'anomalies',
      icon: ShieldAlert,
      highlight: k.openAnomalies > 0 ? 'danger' : 'neutral',
    },
    {
      label: 'Active alerts',
      value: activeAlertsTotal,
      detail:
        activeAlertsTotal > 0
          ? highSeverityCount > 0
            ? `${highSeverityCount} high severity · Inspect queue`
            : 'Open operational alerts · View all'
          : !hasTelemetry || !hasTrackedAssets
          ? 'No alerts generated yet'
          : 'No active alerts',
      target: 'notifications',
      icon: AlertTriangle,
      highlight: highSeverityCount > 0 ? 'danger' : activeAlertsTotal > 0 ? 'warn' : 'neutral',
    },
  ];

  return (
    <div className="space-y-6 max-w-full">
      {/* Non-blocking API refresh warning if prior data is stale */}
      {error && (
        <div
          role="alert"
          className="bg-white border border-amber-300 rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900"
        >
          <span className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>API refresh failed ({error}). Displaying last received data.</span>
          </span>
          <button
            type="button"
            onClick={load}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 hover:bg-amber-200 font-semibold text-amber-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* Primary Page Heading + Single Primary Action + Source/Freshness Bar */}
      <header className="space-y-2.5 border-b border-[var(--line-soft)] pb-5">
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1.5 min-w-0 flex-1">
            <h1 className="font-display text-2xl leading-tight font-bold text-slate-950 sm:text-[32px]">
              Warehouse Dashboard
            </h1>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-slate-600">
              <StatusLabel label={resolvedSystemState} />
              {dataMode === 'DEMO' && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-950 font-semibold">
                  SIMULATED DATA
                </span>
              )}
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="tabular-nums text-slate-600">
                Last packet: {lastDataTs ? `${formatLocalTime(lastDataTs)} (${formatRelativeAge(lastDataTs)})` : 'None received'}
              </span>
              {dataMode === 'LIVE' && (
                <>
                  <span aria-hidden="true" className="text-slate-300">·</span>
                  <button
                    type="button"
                    onClick={() => setActivePage('gateway-api')}
                    className="inline-flex items-center gap-1 py-0.5 font-medium text-[#EA580C] hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                  >
                    <span>Gateway API: {bleLatestEp?.status || 'Configure'}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActivePage('live-tracking')}
            className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 py-2.5 text-sm font-semibold text-white bg-[#EA580C] hover:bg-[#C2410C] rounded-xl transition-colors whitespace-nowrap shrink-0 shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] focus-visible:ring-offset-2"
          >
            <MapPin className="w-4 h-4 shrink-0" />
            <span>Open live map</span>
          </button>
        </div>

        {sysStatus?.reason && resolvedSystemState !== 'LIVE' && resolvedSystemState !== 'SIMULATED' && (
          <p className="text-xs text-slate-600 leading-relaxed break-words">
            {sysStatus.reason}
          </p>
        )}
      </header>

      {/* Retained Demo Simulator Controls in DEMO mode (collapsed by default) */}
      {dataMode === 'DEMO' && <DemoControlPanel />}

      {/* Compact Row of 4 Actionable Metrics */}
      <section aria-label="Key operational metrics">
        <div className="grid grid-cols-2 gap-2.5 sm:gap-4 xl:grid-cols-4">
          {actionableMetrics.map((metric) => {
            const Icon = metric.icon;
            const valueTone =
              metric.highlight === 'danger'
                ? 'text-red-700'
                : metric.highlight === 'warn'
                ? 'text-amber-800'
                : 'text-slate-900';
            return (
              <button
                key={metric.label}
                type="button"
                onClick={() => setActivePage(metric.target)}
                className="app-panel min-w-0 hover:border-orange-400 p-3 sm:p-4 text-left transition-colors flex flex-col justify-between gap-2 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] focus-visible:ring-offset-2"
              >
                <div className="flex items-center justify-between gap-2 w-full">
                  <span className="text-xs font-semibold text-slate-700 group-hover:text-orange-900 sm:text-sm">
                    {metric.label}
                  </span>
                  <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-orange-50 text-orange-800 sm:size-8" aria-hidden="true"><Icon className="size-3.5 sm:size-4" /></span>
                </div>
                <div className={`font-display text-[25px] font-bold tabular-nums leading-none sm:text-[30px] ${valueTone}`}>
                  {metric.value}
                </div>
                <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
                  <span className="min-w-0 break-words leading-snug">{metric.detail}</span>
                  <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-[#EA580C] shrink-0" aria-hidden="true" />
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Compact Warehouse Setup Disclosure (immediately after metric cards) */}
      {onboarding && (
        <section
          aria-labelledby="warehouse-setup-heading"
          className="app-panel overflow-hidden"
        >
          <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
              <div className="inline-flex items-center gap-2">
                <ListChecks className="w-4 h-4 text-[#EA580C] shrink-0" aria-hidden="true" />
                <h2 id="warehouse-setup-heading" className="text-sm font-semibold text-slate-900">
                  Warehouse setup
                </h2>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-600">
                {onboarding.completed_count}/{onboarding.total_steps} complete
              </span>
              <div
                aria-hidden="true"
                className="w-20 sm:w-24 h-1.5 bg-[#FFEDD5] rounded-full overflow-hidden"
              >
                <div
                  className="h-full bg-[#EA580C] rounded-full transition-all duration-300"
                  style={{
                    width: `${Math.round(
                      (onboarding.completed_count / Math.max(1, onboarding.total_steps)) * 100
                    )}%`,
                  }}
                />
              </div>
              {!nextSetupStep && (
                <span className="text-xs text-emerald-700 font-medium">All commissioning steps complete</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:justify-end">
              {nextSetupStep && (
                <button
                  type="button"
                  onClick={() => setActivePage(stepTargetMap[nextSetupStep.target_page] || 'gateways')}
                  className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-semibold text-[#EA580C] bg-[#FFF1E6] hover:bg-[#FFEDD5] rounded-lg transition-colors text-left leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                >
                  <span>Next: {nextSetupStep.title}</span>
                  <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                aria-expanded={setupExpanded}
                aria-controls="warehouse-setup-steps"
                onClick={() => setSetupExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-medium text-slate-700 bg-[#FFF7ED] hover:text-slate-900 hover:bg-[#FFEDD5] rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
              >
                <span>{setupExpanded ? 'Hide steps' : 'Show steps'}</span>
                {setupExpanded ? <ChevronUp className="w-3.5 h-3.5 shrink-0" /> : <ChevronDown className="w-3.5 h-3.5 shrink-0" />}
              </button>
            </div>
          </div>

          {setupExpanded && (
            <div
              id="warehouse-setup-steps"
              className="border-t border-[#E1E6EF] divide-y divide-[#F3F0FC]"
            >
              {onboarding.steps.map((st) => {
                const page = stepTargetMap[st.target_page] || 'gateways';
                return (
                  <button
                    key={st.key}
                    type="button"
                    onClick={() => setActivePage(page)}
                    className="w-full text-left px-4 py-3 min-h-[44px] hover:bg-[#FFF7ED] transition-colors flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#EA580C]"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      {st.completed ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                      ) : (
                        <Circle className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900">
                          Step {st.step}: {st.title}{' '}
                          <span className="font-normal text-slate-500">
                            ({st.completed ? 'Done' : 'Pending'})
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">{st.description}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 min-w-0 max-w-full sm:shrink-0 pl-7 sm:pl-0">
                      <span className="text-[11px] font-mono text-slate-500 break-words min-w-0">{st.detail}</span>
                      <ArrowUpRight className="w-3.5 h-3.5 text-[#EA580C] shrink-0" aria-hidden="true" />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Zone Occupancy & Workflow Activity */}
      <section
        aria-labelledby="zone-workflow-heading"
        className="app-panel overflow-hidden divide-y divide-[#E1E6EF]"
      >
          {/* Sub-section 1: Zone Occupancy & Dwell */}
          <div className="p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 id="zone-workflow-heading" className="font-display text-base font-semibold text-slate-900">
                  Zone occupancy &amp; dwell
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {hasZoneCoverage
                    ? `${k.totalAssets} tracked asset${k.totalAssets === 1 ? '' : 's'} across mapped zones`
                    : 'Requires mapped gateways and beacon-bound assets'}
                </p>
              </div>

              {hasZoneCoverage && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <select
                      aria-label="Zone chart metric"
                      value={chartTab}
                      onChange={(e) => setChartTab(e.target.value === 'dwell' ? 'dwell' : 'occupancy')}
                      className="appearance-none text-xs font-semibold text-slate-700 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                    >
                      <option value="occupancy">Occupancy</option>
                      <option value="dwell">Dwell vs target</option>
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  </div>
                  <div className="relative">
                    <select
                      aria-label="Filter by zone"
                      value={zoneScope}
                      onChange={(e) => setZoneScope(e.target.value as 'All' | 'Receiving' | 'Storage' | 'Dispatch')}
                      className="appearance-none text-xs font-semibold text-slate-700 bg-white hover:bg-[#F8F9FC] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                    >
                      <option value="All">All zones</option>
                      <option value="Receiving">Receiving</option>
                      <option value="Storage">Storage</option>
                      <option value="Dispatch">Dispatch</option>
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  </div>
                </div>
              )}
            </div>

            {!hasZoneCoverage ? (
              <div className="py-5 px-4 rounded-xl bg-[#FFF7ED] border border-[#E1E6EF] space-y-3">
                <div className="flex items-start gap-3">
                  <Radio className="w-5 h-5 text-[#EA580C] shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-1 min-w-0">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Zone tracking and workflow coverage unavailable
                    </h3>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {hasTelemetry && !hasTrackedAssets
                        ? `${observationCount} raw BLE packet${observationCount === 1 ? ' is' : 's are'} arriving from gateways, but 0 assets are registered or assigned to beacons. Raw BLE packets alone do not establish asset tracking or workflow coverage.`
                        : hasTelemetry && mappedGatewaysCount === 0
                        ? `${observationCount} raw BLE packet${observationCount === 1 ? '' : 's'} received, but ${unmappedGatewaysCount > 0 ? `${unmappedGatewaysCount} gateway(s) are unmapped` : 'no gateways are mapped to zones'}. Map gateways to warehouse zones to measure occupancy.`
                        : hasTrackedAssets && !hasTelemetry
                        ? `${k.totalAssets} asset${k.totalAssets === 1 ? ' is' : 's are'} registered (${boundAssetsCount} bound to beacons), but no BLE telemetry observations have arrived yet.`
                        : 'Connect a BLE gateway, map antennas to zones, and assign beacons to tracked assets to populate zone occupancy.'}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setActivePage('gateways')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#EA580C] hover:bg-[#C2410C] rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                  >
                    Map gateways to zones
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivePage('assets')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-[#FED7AA] hover:bg-[#FFF1E6] rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                  >
                    Assign assets &amp; beacons
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivePage('zones')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#EA580C] hover:underline rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                  >
                    Manage zones
                  </button>
                </div>
              </div>
            ) : (
              <>
                {chartTab === 'occupancy' ? (
                  <InteractiveBarChart
                    height={175}
                    data={scopedZoneDist.map((z) => ({
                      label: z.name,
                      value: z.count,
                      color: z.name === 'Dispatch' ? '#28796e' : z.name === 'Storage' ? '#ea580c' : '#47668a',
                    }))}
                    primaryLabel="Assets"
                  />
                ) : (
                  <InteractiveBarChart
                    height={175}
                    data={scopedDwell.map((d) => ({
                      label: d.zone,
                      value: d.avgDwellSec,
                      secondaryValue: d.expectedDwellSec,
                      color: d.avgDwellSec > d.expectedDwellSec ? '#d97706' : '#EA580C',
                    }))}
                    unit="s"
                    primaryLabel="Avg Dwell"
                    secondaryLabel="Expected"
                  />
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#F3F0FC] text-xs">
                  <div>
                    <div className="text-slate-500">Avg dwell</div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                      {formatDuration(k.avgDwellSec)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">In progress</div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                      {data.workflowStats.inProgress}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">At dispatch</div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                      {data.workflowStats.completed}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Delayed</div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                      {k.delayedAssets}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Sub-section 2: Workflow & Movement Activity */}
          <div className="p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Recent workflow movements
              </h3>
              <div className="flex items-center gap-2">
                {hasMovements && (
                  <div className="relative">
                    <select
                      aria-label="Movement view"
                      value={movementTab}
                      onChange={(e) => setMovementTab(e.target.value === 'trend' ? 'trend' : 'table')}
                      className="appearance-none text-xs font-semibold text-slate-700 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                    >
                      <option value="table">Movements</option>
                      <option value="trend">Confidence trend</option>
                    </select>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-500 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => setActivePage('events')}
                  className="text-xs font-medium text-[#EA580C] hover:underline whitespace-nowrap rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                >
                  All history →
                </button>
              </div>
            </div>

            {!hasMovements ? (
              <div className="py-6 px-4 rounded-xl bg-[#FFF7ED] border border-[#E1E6EF] flex flex-wrap items-center justify-between gap-3 text-xs">
                <span className="text-slate-600">
                  {hasTelemetry && !hasTrackedAssets
                    ? 'No workflow movement events recorded — raw BLE packets cannot be attributed to routes until beacons are bound to assets.'
                    : `No movement observations recorded yet in ${dataMode === 'DEMO' ? 'Demo (Simulated)' : 'Live'} mode.`}
                </span>
                <div className="flex items-center gap-3 shrink-0">
                  {!hasTrackedAssets && (
                    <button
                      type="button"
                      onClick={() => setActivePage('beacons')}
                      className="font-semibold text-[#EA580C] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] rounded"
                    >
                      Assign beacons →
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setActivePage('workflows')}
                    className="font-medium text-slate-700 hover:text-[#EA580C] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] rounded"
                  >
                    View workflows
                  </button>
                </div>
              </div>
            ) : movementTab === 'trend' ? (
              <SmoothAreaChart
                height={190}
                unit="%"
                data={data.recentActivity
                  .slice(0, 14)
                  .reverse()
                  .map((ev) => ({
                    label: `${ev.asset_id || ev.beacon_id} (${ev.estimated_zone_name || 'Zone'})`,
                    value: Math.round(ev.zone_confidence * 100),
                  }))}
              />
            ) : (
              <div className="overflow-x-auto -mx-5 px-5">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#E1E6EF] text-slate-500 font-medium">
                      <th className="py-2 pr-3">Time</th>
                      <th className="py-2 px-3">Asset</th>
                      <th className="py-2 px-3">Zone</th>
                      <th className="py-2 px-3">Movement</th>
                      <th className="py-2 pl-3 text-right">Confidence</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F3E8DD]">
                    {data.recentActivity.slice(0, 6).map((ev) => (
                      <tr key={ev.event_uid} className="hover:bg-[#FFF7ED]">
                        <td className="py-2.5 pr-3 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatLocalTime(ev.ts_utc)}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-semibold text-[#EA580C] whitespace-nowrap">
                          {ev.asset_id ? (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAssetId(ev.asset_id);
                                setActivePage('assets');
                              }}
                              className="hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C] rounded"
                            >
                              {ev.asset_id}
                            </button>
                          ) : (
                            ev.beacon_id
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-medium text-slate-900 whitespace-nowrap">
                          {ev.estimated_zone_name || 'Unmapped'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-700">{ev.transition_label}</td>
                        <td className="py-2.5 pl-3 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                          {Math.round(ev.zone_confidence * 100)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
      </section>

      {/* Secondary Diagnostics & Quick Navigation (Collapsed by Default) */}
      <section
        aria-labelledby="diagnostics-heading"
        className="app-panel overflow-hidden"
      >
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 text-xs">
            <button
              type="button"
              id="diagnostics-heading"
              aria-expanded={showDiagnostics}
              aria-controls="secondary-diagnostics-panel"
              onClick={() => setShowDiagnostics((v) => !v)}
              className="inline-flex items-center gap-1.5 font-semibold text-slate-800 hover:text-[#EA580C] rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
            >
              <Activity className="w-4 h-4 text-[#EA580C]" aria-hidden="true" />
              <span>Model diagnostics &amp; raw packets</span>
              {showDiagnostics ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="font-mono tabular-nums text-slate-600">
              Route History: {markov ? markov.learning_status.replace('_', ' ') : 'UNINITIALIZED'} (
              {markov ? `${markov.total_transitions}/${markov.min_required_transitions}` : '0/0'})
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="font-mono tabular-nums text-slate-600">
              {observationCount} raw packet{observationCount === 1 ? '' : 's'}
            </span>
          </div>

          <div className="relative">
            <select
              aria-label="Open analytics or telemetry view"
              value=""
              onChange={(e) => {
                const target = e.target.value as NavPageId;
                if (target) setActivePage(target);
              }}
              className="appearance-none text-xs font-medium text-slate-700 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-3 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
            >
              <option value="">Quick jump...</option>
              <option value="anomalies">Workflow Analytics</option>
              <option value="events">Event History</option>
              <option value="explorer">Raw Telemetry</option>
              <option value="gateway-api">Gateway API</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
          </div>
        </div>

        {showDiagnostics && (
          <div
            id="secondary-diagnostics-panel"
            className="border-t border-[#E1E6EF] p-4 grid grid-cols-1 lg:grid-cols-3 gap-5 bg-[#FFF7ED]"
          >
            {/* Markov Diagnostics Summary */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">Route History</h3>
                <button
                  type="button"
                  onClick={() => setActivePage('anomalies')}
                  className="text-xs font-semibold text-[#EA580C] hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                >
                  Open Workflow Analytics →
                </button>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs pt-1">
                <div>
                  <dt className="text-slate-500">Learning status</dt>
                  <dd className="font-mono font-semibold text-slate-900">
                    {markov ? markov.learning_status.replace('_', ' ') : 'UNINITIALIZED'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Dataset source</dt>
                  <dd className="font-mono font-semibold text-slate-900">
                    {markov?.dataset_source || (dataMode === 'DEMO' ? 'SIMULATED' : 'REAL')}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Transitions learned</dt>
                  <dd className="font-mono tabular-nums font-semibold text-slate-900">
                    {markov ? `${markov.total_transitions}/${markov.min_required_transitions}` : '0'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Active beacons</dt>
                  <dd className="font-mono tabular-nums font-semibold text-slate-900">
                    {k.activeBeacons}/{k.totalBeacons}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Latest Raw BLE Tag Detections */}
            <div className="lg:col-span-2 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Latest raw BLE tag detections ({dataMode === 'DEMO' ? 'SIMULATED' : 'LIVE'})
                </h3>
                <button
                  type="button"
                  onClick={() => setActivePage('explorer')}
                  className="text-xs font-semibold text-[#EA580C] hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                >
                  Inspect all packets →
                </button>
              </div>
              {!data.recentObservations || data.recentObservations.length === 0 ? (
                <p className="text-xs text-slate-500 py-2">No raw BLE packets received yet.</p>
              ) : (
                <div className="overflow-x-auto bg-white border border-[#E1E6EF] rounded-xl">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[#E1E6EF] text-slate-500 font-medium">
                        <th className="py-2 px-3">Beacon ID</th>
                        <th className="py-2 px-3">Gateway</th>
                        <th className="py-2 px-3">RSSI</th>
                        <th className="py-2 px-3 text-right">Received</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F3E8DD] font-mono tabular-nums">
                      {data.recentObservations.slice(0, 6).map((obs) => (
                        <tr key={obs.id}>
                          <td className="py-1.5 px-3 font-semibold text-[#EA580C] whitespace-nowrap">
                            {obs.beacon_id}
                          </td>
                          <td className="py-1.5 px-3 text-slate-700 whitespace-nowrap">{obs.gateway_id}</td>
                          <td className="py-1.5 px-3 text-slate-900 whitespace-nowrap">{obs.rssi_dbm} dBm</td>
                          <td className="py-1.5 px-3 text-right text-slate-500 whitespace-nowrap">
                            {formatRelativeAge(obs.ts_utc)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
