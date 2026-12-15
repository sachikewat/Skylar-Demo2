import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ClipboardList,
  ListChecks,
  MapPin,
  Package,
  Radio,
  RefreshCw,
  Router,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission, isManagerOrAdmin, isOperatorUser } from '../lib/permissions.js';
import { useApp, type NavPageId } from '../context/AppContext.js';
import { InteractiveBarChart, SmoothAreaChart } from '../components/Charts.js';
import {
  AnalyticsProvenanceBar,
  ConfidenceBadge,
  SeverityBadge,
  StatusLabel,
} from '../components/StatusBadge.js';
import { DemoControlPanel } from '../components/DemoControlPanel.js';
import type {
  AnalyticsProvenanceMeta,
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
  managerKpis?: {
    throughputCompleted: number;
    inFlightAssets: number;
    slaAtRiskCount: number;
    anomalyResolutionRatePct: number | null;
    totalAnomaliesCount: number;
    resolvedAnomaliesCount: number;
    gatewayAvailabilityPct: number | null;
    freshGateways: number;
    totalGateways: number;
  };
  assetsNeedingCheck?: Array<{
    asset_id: string;
    name: string;
    current_zone_name: string;
    zone_confidence: number;
    confidence_category: string;
    uncertainty_reason: string | null;
    anomaly_status: string;
    last_seen_utc: string | null;
  }>;
  analyticsMeta?: {
    overall?: AnalyticsProvenanceMeta;
    dwell?: AnalyticsProvenanceMeta;
    confidenceTrend?: AnalyticsProvenanceMeta;
    movements?: AnalyticsProvenanceMeta;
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
    confidence_category?: string;
    uncertainty_reason?: string | null;
  }>;
  alerts: Array<{
    alert_uid: string;
    alert_type: string;
    severity: string;
    status?: string;
    title: string;
    message: string;
    trigger_condition?: string | null;
    confidence_category?: string | null;
    created_at_utc: string;
  }>;
  openAnomalies?: Array<{
    anomaly_uid: string;
    asset_id: string;
    anomaly_type: string;
    severity: string;
    confidence_category?: string;
    confidence_score?: number;
    uncertainty_note?: string | null;
    explanation?: string;
    detection_ts_utc: string;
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
    user,
    notify,
    triggerRefresh,
    presentation: { charts },
  } = useApp();

  const { data, loading, error, reload } = useModeData<OverviewResponse>(
    dataMode,
    refreshTick,
    (mode) => apiFetch<OverviewResponse>('/api/overview', { modeOverride: mode })
  );

  const [setupExpandedOverride, setSetupExpandedOverride] = useState<boolean | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [chartTab, setChartTab] = useState<'occupancy' | 'dwell'>('occupancy');
  const [zoneScope, setZoneScope] = useState<'All' | 'Receiving' | 'Storage' | 'Dispatch'>('All');
  const [movementTab, setMovementTab] = useState<'table' | 'trend'>('table');
  const [operatorViewOpen, setOperatorViewOpen] = useState<boolean>(() => isOperatorUser(user));
  const [ackingAlertUid, setAckingAlertUid] = useState<string | null>(null);

  const canActionAlerts = hasPermission(user, 'write:anomalies');
  const showManagerKpis = isManagerOrAdmin(user);
  const isOperator = isOperatorUser(user);

  const activeAlertsList = useMemo(
    () => (data?.alerts || []).filter((a) => !a.status || a.status === 'Active'),
    [data?.alerts]
  );

  const handleQuickAcknowledge = async (alertUid: string) => {
    setAckingAlertUid(alertUid);
    try {
      await apiFetch(`/api/alerts/${alertUid}/action`, {
        method: 'POST',
        body: JSON.stringify({ action: 'acknowledge' }),
      });
      notify('success', 'Alert acknowledged');
      triggerRefresh();
      await reload();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Unable to acknowledge alert');
    } finally {
      setAckingAlertUid(null);
    }
  };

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
          onClick={() => void reload()}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Retry
        </button>
      </div>
    );
  }

  const k = data.kpis;
  const matchedContextStatus = contextStatus && contextStatus.data_mode === dataMode ? contextStatus : null;
  const sysStatus = data.systemStatus || matchedContextStatus;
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
  const isFreshInstallation = Boolean(onboarding && !onboarding.all_completed && !hasTelemetry);
  const setupExpanded = setupExpandedOverride !== null ? setupExpandedOverride : isFreshInstallation;

  const totalZoneOccupancy = (data.zoneDistribution || []).reduce((acc, z) => acc + z.count, 0);
  const hasZoneCoverage =
    hasTrackedAssets &&
    hasTelemetry &&
    (totalZoneOccupancy > 0 || (data.dataSufficiency?.assets_in_mapped_zones ?? 0) > 0);
  const hasMovements = data.recentActivity.length > 0;

  const activeAlertsTotal = Math.max(activeAlertsList.length, openAlertsCount);
  const highSeverityCount = activeAlertsList.filter(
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
    gateways: 'gateways',
    zones: 'zones',
    'live-tracking': 'live-tracking',
    assets: 'assets',
    explorer: 'explorer',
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
          : !hasTelemetry
          ? `${k.totalAssets} registered · Awaiting first scan`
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
      highlight:
        onlineGatewaysCount === 0 && totalGatewaysCount > 0
          ? 'danger'
          : unmappedGatewaysCount > 0
          ? 'warn'
          : 'neutral',
    },
    {
      label: 'Open anomalies',
      value: !hasTelemetry || !hasTrackedAssets ? '—' : k.openAnomalies,
      detail:
        !hasTelemetry || !hasTrackedAssets
          ? 'Withheld until telemetry & bound assets exist'
          : k.openAnomalies > 0
          ? `${data.workflowStats.anomalous} asset${data.workflowStats.anomalous === 1 ? '' : 's'} flagged · Review`
          : 'No anomalies in observed routes',
      target: 'anomalies',
      icon: ShieldAlert,
      highlight: hasTelemetry && k.openAnomalies > 0 ? 'danger' : 'neutral',
    },
    {
      label: 'Active alerts',
      value: !hasTelemetry && activeAlertsTotal === 0 ? '—' : activeAlertsTotal,
      detail:
        activeAlertsTotal > 0
          ? highSeverityCount > 0
            ? `${highSeverityCount} high severity · Inspect queue`
            : 'Open operational alerts · View all'
          : !hasTelemetry
          ? 'Awaiting telemetry observations'
          : 'No active alerts',
      target: 'notifications',
      icon: AlertTriangle,
      highlight: highSeverityCount > 0 ? 'danger' : activeAlertsTotal > 0 ? 'warn' : 'neutral',
    },
  ];

  const renderCommissioningSection = () => {
    if (!onboarding) return null;
    return (
      <section
        aria-labelledby="warehouse-setup-heading"
        className={`app-panel overflow-hidden ${isFreshInstallation ? 'ring-1 ring-[#7CC5E3]' : ''}`}
      >
        <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
            <div className="inline-flex items-center gap-2">
              <ListChecks className="w-4 h-4 text-[#0D597C] shrink-0" aria-hidden="true" />
              <h2 id="warehouse-setup-heading" className="text-sm font-semibold text-slate-900">
                {isFreshInstallation ? 'Commissioning checklist — start here' : 'Warehouse setup'}
              </h2>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-600">
              {onboarding.completed_count}/{onboarding.total_steps} complete
            </span>
            <div aria-hidden="true" className="w-20 sm:w-24 h-1.5 bg-[#DCF0F9] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#0D597C] rounded-full transition-all duration-300"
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
                className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg transition-colors text-left leading-snug focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <span>Start Step {nextSetupStep.step}: {nextSetupStep.title.replace(/^\d+\.\s*/, '')}</span>
                <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              aria-expanded={setupExpanded}
              aria-controls="warehouse-setup-steps"
              onClick={() => setSetupExpandedOverride(!setupExpanded)}
              className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-2 text-xs font-medium text-slate-800 bg-[#EBF6FB] hover:text-slate-950 hover:bg-[#DCF0F9] rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
            >
              <span>{setupExpanded ? 'Hide steps' : 'Show steps'}</span>
              {setupExpanded ? <ChevronUp className="w-3.5 h-3.5 shrink-0" /> : <ChevronDown className="w-3.5 h-3.5 shrink-0" />}
            </button>
          </div>
        </div>

        {isFreshInstallation && (
          <div className="px-4 py-2 bg-[#EBF6FB] border-t border-[#B6DFEF] text-xs text-slate-800">
            Telemetry-dependent KPIs, dwell charts, and compliance conclusions are withheld until your first BLE observations are captured.
          </div>
        )}

        {setupExpanded && (
          <div id="warehouse-setup-steps" className="border-t border-[#E1E6EF] divide-y divide-[#F3F0FC]">
            {onboarding.steps.map((st) => {
              const page = stepTargetMap[st.target_page] || 'gateways';
              const isFirstIncomplete = nextSetupStep?.key === st.key;
              return (
                <button
                  key={st.key}
                  type="button"
                  onClick={() => setActivePage(page)}
                  className={`w-full text-left px-4 py-3 min-h-[44px] transition-colors flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C] ${
                    isFirstIncomplete ? 'bg-[#EBF6FB] border-l-4 border-l-[#0D597C]' : 'hover:bg-[#EBF6FB]'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    {st.completed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
                    ) : (
                      <Circle
                        className={`w-4 h-4 shrink-0 mt-0.5 ${isFirstIncomplete ? 'text-[#0D597C]' : 'text-slate-600'}`}
                        aria-hidden="true"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                        <span>
                          Step {st.step}: {st.title.replace(/^\d+\.\s*/, '')}
                        </span>
                        <span className="font-normal text-slate-600">
                          ({st.completed ? 'Done' : isFirstIncomplete ? 'Next step' : 'Pending'})
                        </span>
                      </div>
                      <p className="text-xs text-slate-700 mt-0.5 leading-relaxed">{st.description}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 min-w-0 max-w-full sm:shrink-0 pl-7 sm:pl-0">
                    <span className="text-[11px] font-mono text-slate-600 break-words min-w-0">{st.detail}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 text-[#0D597C] shrink-0" aria-hidden="true" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    );
  };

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
            <span>API refresh failed ({error}). Displaying last confirmed records.</span>
          </span>
          <button
            type="button"
            onClick={() => void reload()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 hover:bg-amber-200 font-semibold text-amber-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      )}

      {/* Primary Page Heading + Primary Action + Source/Freshness Bar */}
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
                    className="inline-flex items-center gap-1 py-0.5 font-medium text-[#0D597C] hover:underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                  >
                    <span>Gateway API: {bleLatestEp?.status || 'Configure'}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setOperatorViewOpen((v) => !v)}
              aria-pressed={operatorViewOpen}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[42px] px-3.5 py-2 text-xs font-semibold rounded-xl border transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                operatorViewOpen
                  ? 'bg-[#EBF6FB] border-[#7CC5E3] text-[#09415B]'
                  : 'bg-white border-[#E1E6EF] text-slate-800 hover:bg-[#F8F9FC]'
              }`}
            >
              <ClipboardList className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{operatorViewOpen ? 'Hide operator queue' : 'Operator tasks'}</span>
            </button>
            <button
              type="button"
              onClick={() => setActivePage('live-tracking')}
              className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 py-2.5 text-sm font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-xl transition-colors whitespace-nowrap shrink-0 shadow-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
            >
              <MapPin className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Open live map</span>
            </button>
          </div>
        </div>

        {sysStatus?.reason && resolvedSystemState !== 'LIVE' && resolvedSystemState !== 'SIMULATED' && (
          <p className="text-xs text-slate-600 leading-relaxed break-words">{sysStatus.reason}</p>
        )}
      </header>

      {/* Retained Demo Simulator Controls in DEMO mode */}
      {dataMode === 'DEMO' && <DemoControlPanel />}

      {/* Fresh Installation: Commissioning Checklist placed ABOVE KPIs and expanded on first incomplete step */}
      {isFreshInstallation && renderCommissioningSection()}

      {/* Mobile-First Operator Task View (default open for Operator role, toggleable for all floor roles) */}
      {(operatorViewOpen || isOperator) && (
        <section
          aria-labelledby="operator-task-queue-heading"
          className="app-panel p-4 sm:p-5 space-y-4 border-l-4 border-l-[#0D597C]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 id="operator-task-queue-heading" className="font-display text-base font-semibold text-slate-900">
                Operator Floor Task Queue
              </h2>
              <p className="text-xs text-slate-600">
                Priority alerts, open route anomalies, and assets needing location verification ({dataMode === 'DEMO' ? 'Simulated' : 'Live'}).
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setActivePage('notifications')}
                className="text-xs font-semibold text-[#0D597C] hover:underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                All alerts →
              </button>
            </div>
          </div>

          {!hasTelemetry && activeAlertsList.length === 0 ? (
            <div className="rounded-xl bg-[#EBF6FB] border border-[#B6DFEF] p-4 text-xs text-slate-800">
              No floor tasks pending yet — awaiting live BLE observations and gateway checks.
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Active Alerts needing acknowledgement */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Active Alerts ({activeAlertsList.length})
                </h3>
                {activeAlertsList.length === 0 ? (
                  <div className="rounded-xl border border-slate-200 p-3 text-xs text-slate-600">
                    No active alerts awaiting acknowledgement.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {activeAlertsList.slice(0, 4).map((al) => (
                      <div
                        key={al.alert_uid}
                        className="rounded-xl border border-[#E1E6EF] bg-white p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <SeverityBadge severity={al.severity} compact />
                            <span className="text-xs font-semibold text-slate-900 truncate">{al.title}</span>
                          </div>
                          <p className="text-xs text-slate-700 line-clamp-2">{al.message}</p>
                        </div>
                        {canActionAlerts && (
                          <button
                            type="button"
                            disabled={ackingAlertUid === al.alert_uid}
                            onClick={() => void handleQuickAcknowledge(al.alert_uid)}
                            className="inline-flex items-center justify-center gap-1 min-h-[38px] px-3 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-60 rounded-lg shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                          >
                            <Check className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{ackingAlertUid === al.alert_uid ? 'Saving...' : 'Acknowledge'}</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Assets Needing Location Check / Flagged */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Assets Needing Verification ({data.assetsNeedingCheck?.length || 0})
                </h3>
                {!data.assetsNeedingCheck || data.assetsNeedingCheck.length === 0 ? (
                  <div className="rounded-xl border border-slate-200 p-3 text-xs text-slate-600">
                    {hasTelemetry
                      ? 'All observed assets currently have normal route status and sufficient confidence.'
                      : 'No observed assets to verify yet.'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {data.assetsNeedingCheck.slice(0, 4).map((asset) => (
                      <div
                        key={asset.asset_id}
                        className="rounded-xl border border-[#E1E6EF] bg-white p-3 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAssetId(asset.asset_id);
                                setActivePage('assets');
                              }}
                              className="text-xs font-mono font-semibold text-[#0D597C] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] rounded"
                            >
                              {asset.asset_id}
                            </button>
                            <span className="text-xs text-slate-700 truncate">{asset.current_zone_name}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ConfidenceBadge
                              category={asset.confidence_category}
                              score={asset.zone_confidence}
                              uncertaintyReason={asset.uncertainty_reason}
                              compact
                            />
                            {asset.anomaly_status !== 'Normal' && (
                              <SeverityBadge
                                severity={asset.anomaly_status === 'Critical' || asset.anomaly_status === 'Anomaly' ? 'High' : 'Medium'}
                                compact
                              />
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActivePage('live-tracking')}
                          className="inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-[#F4F6FA] hover:bg-[#ECEEF4] rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                        >
                          Locate <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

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
                className="app-panel min-w-0 hover:border-[#33A7D2] p-3 sm:p-4 text-left transition-colors flex flex-col justify-between gap-2 group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <div className="flex items-center justify-between gap-2 w-full">
                  <span className="text-xs font-semibold text-slate-800 group-hover:text-[#09415B] sm:text-sm">
                    {metric.label}
                  </span>
                  <span
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-[#EBF6FB] text-[#0D597C] sm:size-8"
                    aria-hidden="true"
                  >
                    <Icon className="size-3.5 sm:size-4" />
                  </span>
                </div>
                <div className={`font-display text-[25px] font-bold tabular-nums leading-none sm:text-[30px] ${valueTone}`}>
                  {metric.value}
                </div>
                <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
                  <span className="min-w-0 break-words leading-snug">{metric.detail}</span>
                  <ArrowUpRight className="w-3.5 h-3.5 text-slate-600 group-hover:text-[#0D597C] shrink-0" aria-hidden="true" />
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Warehouse Manager & Administrator Operations KPIs (surfaced via existing RBAC when telemetry exists) */}
      {showManagerKpis && data.managerKpis && hasTelemetry && (
        <section aria-labelledby="manager-kpis-heading" className="app-panel p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
              <h2 id="manager-kpis-heading" className="font-display text-sm font-semibold text-slate-900">
                Shift &amp; SLA Management KPIs
              </h2>
              <span className="text-xs font-medium text-slate-600">({user?.role_name})</span>
            </div>
            <button
              type="button"
              onClick={() => setActivePage('forecast-performance')}
              className="text-xs font-semibold text-[#0D597C] hover:underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
            >
              Forecast Performance →
            </button>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="rounded-xl border border-[#E1E6EF] bg-[#F8FAFC] p-3">
              <div className="text-slate-600">At Dispatch / In-Flight</div>
              <div className="font-mono text-base font-bold tabular-nums text-slate-900 mt-1">
                {data.managerKpis.throughputCompleted} / {data.managerKpis.inFlightAssets}
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">Observed workflow progress</div>
            </div>
            <div className="rounded-xl border border-[#E1E6EF] bg-[#F8FAFC] p-3">
              <div className="text-slate-600">SLA At-Risk Assets</div>
              <div
                className={`font-mono text-base font-bold tabular-nums mt-1 ${
                  data.managerKpis.slaAtRiskCount > 0 ? 'text-amber-800' : 'text-slate-900'
                }`}
              >
                {data.managerKpis.slaAtRiskCount}
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">High delay risk or SLA warning</div>
            </div>
            <div className="rounded-xl border border-[#E1E6EF] bg-[#F8FAFC] p-3">
              <div className="text-slate-600">Anomaly Resolution Rate</div>
              <div className="font-mono text-base font-bold tabular-nums text-slate-900 mt-1">
                {data.managerKpis.anomalyResolutionRatePct !== null
                  ? `${data.managerKpis.anomalyResolutionRatePct}%`
                  : 'Unavailable'}
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">
                {data.managerKpis.totalAnomaliesCount > 0
                  ? `${data.managerKpis.resolvedAnomaliesCount}/${data.managerKpis.totalAnomaliesCount} closed`
                  : 'No anomalies recorded yet'}
              </div>
            </div>
            <div className="rounded-xl border border-[#E1E6EF] bg-[#F8FAFC] p-3">
              <div className="text-slate-600">Fresh Gateway Coverage</div>
              <div className="font-mono text-base font-bold tabular-nums text-slate-900 mt-1">
                {data.managerKpis.gatewayAvailabilityPct !== null
                  ? `${data.managerKpis.gatewayAvailabilityPct}%`
                  : 'Unavailable'}
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">
                {data.managerKpis.freshGateways}/{data.managerKpis.totalGateways} gateways streaming fresh packets
              </div>
            </div>
          </div>
          <AnalyticsProvenanceBar meta={data.analyticsMeta?.overall} label="Shift KPI basis" />
        </section>
      )}

      {/* Completed / Active Installation: Compact Warehouse Setup Disclosure below KPIs */}
      {!isFreshInstallation && renderCommissioningSection()}

      {/* Zone Occupancy & Workflow Activity */}
      <section aria-labelledby="zone-workflow-heading" className="app-panel overflow-hidden divide-y divide-[#E1E6EF]">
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
                    className="appearance-none text-xs font-semibold text-slate-700 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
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
                    className="appearance-none text-xs font-semibold text-slate-700 bg-white hover:bg-[#F8F9FC] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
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

          <AnalyticsProvenanceBar meta={data.analyticsMeta?.dwell} label="Dwell & occupancy source" />

          {!hasZoneCoverage ? (
            <div className="py-5 px-4 rounded-xl bg-[#EBF6FB] border border-[#E1E6EF] space-y-3">
              <div className="flex items-start gap-3">
                <Radio className="w-5 h-5 text-[#0D597C] shrink-0 mt-0.5" aria-hidden="true" />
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
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] dark:focus-visible:outline-[#4DC0EB]"
                >
                  Map gateways to zones
                </button>
                <button
                  type="button"
                  onClick={() => setActivePage('assets')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-[#B6DFEF] hover:bg-[#EBF6FB] rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
                >
                  Assign assets &amp; beacons
                </button>
                <button
                  type="button"
                  onClick={() => setActivePage('zones')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#0D597C] hover:underline rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] dark:focus-visible:outline-[#4DC0EB]"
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
                    color: z.name === 'Dispatch' ? charts.normal : z.name === 'Storage' ? charts.observed : charts.expected,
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
                    color: d.avgDwellSec > d.expectedDwellSec ? charts.warning : charts.observed,
                  }))}
                  unit="s"
                  primaryLabel="Avg Dwell"
                  secondaryLabel="Expected"
                />
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-[#F3F0FC] text-xs">
                <div>
                  <div className="text-slate-600">Avg dwell</div>
                  <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                    {formatDuration(k.avgDwellSec)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-600">In progress</div>
                  <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                    {data.workflowStats.inProgress}
                  </div>
                </div>
                <div>
                  <div className="text-slate-600">At dispatch</div>
                  <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                    {data.workflowStats.completed}
                  </div>
                </div>
                <div>
                  <div className="text-slate-600">Delayed</div>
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
                    className="appearance-none text-xs font-semibold text-slate-800 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-2.5 pr-7 py-1.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                  >
                    <option value="table">Movements</option>
                    <option value="trend">Confidence trend</option>
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-600 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
                </div>
              )}
              <button
                type="button"
                onClick={() => setActivePage('events')}
                className="text-xs font-medium text-[#0D597C] hover:underline whitespace-nowrap rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                All history →
              </button>
            </div>
          </div>

          <AnalyticsProvenanceBar
            meta={movementTab === 'trend' ? data.analyticsMeta?.confidenceTrend : data.analyticsMeta?.movements}
            label={movementTab === 'trend' ? 'Confidence trend' : 'Movements'}
          />

          {!hasMovements ? (
            <div className="py-6 px-4 rounded-xl bg-[#EBF6FB] border border-[#E1E6EF] flex flex-wrap items-center justify-between gap-3 text-xs">
              <span className="text-slate-700">
                {hasTelemetry && !hasTrackedAssets
                  ? 'No workflow movement events recorded — raw BLE packets cannot be attributed to routes until beacons are bound to assets.'
                  : `No movement observations recorded yet in ${dataMode === 'DEMO' ? 'Demo (Simulated)' : 'Live'} mode.`}
              </span>
              <div className="flex items-center gap-3 shrink-0">
                {!hasTrackedAssets && (
                  <button
                    type="button"
                    onClick={() => setActivePage('beacons')}
                    className="font-semibold text-[#0D597C] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] rounded"
                  >
                    Assign beacons →
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setActivePage('workflows')}
                  className="font-medium text-slate-800 hover:text-[#0D597C] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] rounded"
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
                  <tr className="border-b border-[#E1E6EF] text-slate-700 font-semibold">
                    <th scope="col" className="py-2 pr-3">Time</th>
                    <th scope="col" className="py-2 px-3">Asset</th>
                    <th scope="col" className="py-2 px-3">Zone</th>
                    <th scope="col" className="py-2 px-3">Movement</th>
                    <th scope="col" className="py-2 pl-3 text-right">Confidence</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCEAF2]">
                  {data.recentActivity.slice(0, 6).map((ev) => (
                    <tr key={ev.event_uid} className="hover:bg-[#EBF6FB]">
                      <td className="py-2.5 pr-3 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {formatLocalTime(ev.ts_utc)}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-[#0D597C] whitespace-nowrap">
                        {ev.asset_id ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedAssetId(ev.asset_id);
                              setActivePage('assets');
                            }}
                            className="hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] rounded"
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
                      <td className="py-2.5 pl-3 text-right whitespace-nowrap">
                        <ConfidenceBadge
                          category={ev.confidence_category}
                          score={ev.zone_confidence}
                          uncertaintyReason={ev.uncertainty_reason}
                          compact
                        />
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
      <section aria-labelledby="diagnostics-heading" className="app-panel overflow-hidden">
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 text-xs">
            <button
              type="button"
              id="diagnostics-heading"
              aria-expanded={showDiagnostics}
              aria-controls="secondary-diagnostics-panel"
              onClick={() => setShowDiagnostics((v) => !v)}
              className="inline-flex items-center gap-1.5 font-semibold text-slate-900 hover:text-[#0D597C] rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
            >
              <Activity className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
              <span>Model diagnostics &amp; raw packets</span>
              {showDiagnostics ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
            </button>
            <span aria-hidden="true" className="text-slate-400">·</span>
            <span className="font-mono tabular-nums text-slate-700">
              Route History: {markov ? markov.learning_status.replace('_', ' ') : 'UNINITIALIZED'} (
              {markov ? `${markov.total_transitions}/${markov.min_required_transitions}` : '0/0'})
            </span>
            <span aria-hidden="true" className="text-slate-400">·</span>
            <span className="font-mono tabular-nums text-slate-700">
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
              className="appearance-none text-xs font-medium text-slate-800 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg pl-3 pr-7 py-1.5 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
            >
              <option value="">Quick jump...</option>
              <option value="anomalies">Workflow Analytics</option>
              <option value="forecast-performance">Forecast Performance</option>
              <option value="events">Event History</option>
              <option value="explorer">Raw Telemetry</option>
              <option value="gateway-api">Gateway API</option>
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-slate-600 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
          </div>
        </div>

        {showDiagnostics && (
          <div
            id="secondary-diagnostics-panel"
            className="border-t border-[#E1E6EF] p-4 grid grid-cols-1 lg:grid-cols-3 gap-5 bg-[#EBF6FB]"
          >
            {/* Route History Summary */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">Route History</h3>
                <button
                  type="button"
                  onClick={() => setActivePage('forecast-performance')}
                  className="text-xs font-semibold text-[#0D597C] hover:underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                >
                  Forecast Performance →
                </button>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs pt-1">
                <div>
                  <dt className="text-slate-600">Learning status</dt>
                  <dd className="font-mono font-semibold text-slate-900">
                    {markov ? markov.learning_status.replace('_', ' ') : 'UNINITIALIZED'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-600">Dataset source</dt>
                  <dd className="font-mono font-semibold text-slate-900">
                    {markov?.dataset_source || (dataMode === 'DEMO' ? 'SIMULATED' : 'REAL')}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-600">Transitions learned</dt>
                  <dd className="font-mono tabular-nums font-semibold text-slate-900">
                    {markov ? `${markov.total_transitions}/${markov.min_required_transitions}` : '0'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-600">Active beacons</dt>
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
                  className="text-xs font-semibold text-[#0D597C] hover:underline rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                >
                  Inspect all packets →
                </button>
              </div>
              {!data.recentObservations || data.recentObservations.length === 0 ? (
                <p className="text-xs text-slate-600 py-2">No raw BLE packets received yet.</p>
              ) : (
                <div className="overflow-x-auto bg-white border border-[#E1E6EF] rounded-xl">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[#E1E6EF] text-slate-700 font-semibold">
                        <th scope="col" className="py-2 px-3">Beacon ID</th>
                        <th scope="col" className="py-2 px-3">Gateway</th>
                        <th scope="col" className="py-2 px-3">RSSI</th>
                        <th scope="col" className="py-2 px-3 text-right">Received</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DCEAF2] font-mono tabular-nums">
                      {data.recentObservations.slice(0, 6).map((obs) => (
                        <tr key={obs.id}>
                          <td className="py-1.5 px-3 font-semibold text-[#0D597C] whitespace-nowrap">
                            {obs.beacon_id}
                          </td>
                          <td className="py-1.5 px-3 text-slate-700 whitespace-nowrap">{obs.gateway_id}</td>
                          <td className="py-1.5 px-3 text-slate-900 whitespace-nowrap">{obs.rssi_dbm} dBm</td>
                          <td className="py-1.5 px-3 text-right text-slate-600 whitespace-nowrap">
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
