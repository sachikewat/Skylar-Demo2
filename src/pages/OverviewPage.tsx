import React, { useEffect, useState, useCallback } from 'react';
import { ArrowUpRight, AlertTriangle, CheckCircle2, Globe, RefreshCw } from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp, type NavPageId } from '../context/AppContext.js';
import { InteractiveBarChart } from '../components/Charts.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { DataSufficiencyReport, GatewayApiEndpointStatus } from '../types/index.js';

interface OverviewResponse {
  dataMode: string;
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
    created_at_utc: string;
  }>;
  dataSufficiency?: DataSufficiencyReport;
  gatewayApiEndpoints?: GatewayApiEndpointStatus[];
}

export const OverviewPage: React.FC = () => {
  const { dataMode, refreshTick, setActivePage, setSelectedAssetId } = useApp();
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<OverviewResponse>('/api/overview');
      setData(res);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load dashboard overview');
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

  // Auto-recover if initial load failed during a transient server restart
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => {
      load();
    }, 3000);
    return () => clearTimeout(timer);
  }, [error, load]);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-24 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse" />
        ))}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900 rounded-xl p-6 flex flex-wrap items-center justify-between gap-4 text-sm text-red-700 dark:text-red-400">
        <span>{error || 'Unable to load dashboard overview.'}</span>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            load();
          }}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Retry
        </button>
      </div>
    );
  }

  const k = data.kpis;
  const unmappedGateways = data.gateways.filter((g) =>
    g.assigned_zone_ids ? g.assigned_zone_ids.length === 0 : !g.assigned_zone_name
  );
  const bleLatestEp = data.gatewayApiEndpoints?.find((e) => e.endpoint_key === 'ble_latest');

  const kpiCards: Array<{
    label: string;
    value: string | number;
    sub: string;
    target: NavPageId;
    tone?: string;
  }> = [
    {
      label: 'Tracked Assets',
      value: k.totalAssets,
      sub: `${k.activeAssets} active · ${dataMode}`,
      target: 'assets',
    },
    {
      label: 'Floor Zones (R / S / D)',
      value: `${k.inReceiving} / ${k.inStorage} / ${k.inDispatch}`,
      sub: 'Receiving · Storage · Dispatch',
      target: 'live-tracking',
    },
    {
      label: 'Gateways Online',
      value: `${k.activeGateways}/${k.totalGateways}`,
      sub: k.activeGateways > 0 ? 'Receiving packets' : 'No gateways online',
      target: 'gateways',
      tone:
        k.activeGateways === 0
          ? 'text-red-700 dark:text-red-400'
          : k.activeGateways < k.totalGateways
          ? 'text-amber-700 dark:text-amber-400'
          : 'text-emerald-700 dark:text-emerald-400',
    },
    {
      label: 'BLE Tags Seen',
      value: k.latestUniqueDmacCount ?? k.totalBeacons,
      sub: (() => {
        const uniqueCount = k.latestUniqueDmacCount ?? k.totalBeacons;
        const parts: string[] = [];
        if (k.latestRawDmacCount && k.latestRawDmacCount !== uniqueCount) {
          parts.push(`${k.latestRawDmacCount} dmacs`);
        }
        if (k.latestGatewayId) parts.push(k.latestGatewayId);
        if (k.lastPacketAtUtc) parts.push(formatRelativeAge(k.lastPacketAtUtc));
        return parts.length > 0 ? parts.join(' · ') : 'Latest live dmacs';
      })(),
      target: 'beacons',
    },
    {
      label: 'Open Anomalies',
      value: k.openAnomalies,
      sub: k.openAnomalies > 0 ? 'Needs review' : 'Normal workflow',
      target: 'anomalies',
      tone: k.openAnomalies > 0 ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400',
    },
    {
      label: 'Delayed / Avg Dwell',
      value: k.delayedAssets > 0 ? `${k.delayedAssets} delayed` : formatDuration(k.avgDwellSec),
      sub: k.delayedAssets > 0 ? `Avg dwell ${formatDuration(k.avgDwellSec)}` : 'Current zone average',
      target: 'eta',
      tone: k.delayedAssets > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-slate-900 dark:text-slate-100',
    },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Warehouse Overview</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            At-a-glance status for zones, gateways, BLE tags, and workflow alerts ({dataMode} Mode).
          </p>
        </div>
        <button
          onClick={() => setActivePage('live-tracking')}
          className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
        >
          Open Live Floor Map
        </button>
      </div>

      {/* Simple LIVE Mode Status & Quick Setup Guide */}
      {dataMode === 'LIVE' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <Globe className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                Live Gateway API:
              </span>
              <StatusLabel label={bleLatestEp?.status || 'NOT TESTED'} />
              {unmappedGateways.length === 0 && k.totalAssets > 0 ? (
                <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Ready for zone tracking
                </span>
              ) : (
                <span className="text-amber-700 dark:text-amber-300 font-medium">
                  {unmappedGateways.length > 0
                    ? `Step 1: Assign ${unmappedGateways.length} gateway(s) to zones`
                    : 'Step 2: Bind detected BLE tags to warehouse carts/totes'}
                </span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {unmappedGateways.length > 0 && (
              <button
                onClick={() => setActivePage('live-tracking')}
                className="px-3 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
              >
                Assign Gateways →
              </button>
            )}
            <button
              onClick={() => setActivePage('gateway-api')}
              className="px-3 py-1.5 font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
            >
              API Monitor
            </button>
          </div>
        </div>
      )}

      {/* 6 Core KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
        {kpiCards.map((card) => (
          <button
            key={card.label}
            onClick={() => setActivePage(card.target)}
            className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-600 rounded-xl p-4 shadow-xs transition-colors group"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400 truncate">{card.label}</span>
              <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-blue-500 shrink-0" />
            </div>
            <div className={`mt-2 text-xl font-bold font-mono tabular-nums ${card.tone || 'text-slate-900 dark:text-slate-100'}`}>
              {card.value}
            </div>
            <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">{card.sub}</div>
          </button>
        ))}
      </div>

      {/* Charts Row: Occupancy & Dwell Time */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Assets by Zone</h2>
            <button onClick={() => setActivePage('live-tracking')} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              Floor Map →
            </button>
          </div>
          <InteractiveBarChart
            data={data.zoneDistribution.map((z) => ({
              label: z.name,
              value: z.count,
              color: z.name === 'Dispatch' ? '#16a34a' : z.name === 'Storage' ? '#2563eb' : '#0284c7',
            }))}
            primaryLabel="Assets"
          />
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Average Dwell Time vs Target</h2>
            <button onClick={() => setActivePage('eta')} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              ETA Forecasts →
            </button>
          </div>
          <InteractiveBarChart
            data={data.dwellByZone.map((d) => ({
              label: d.zone,
              value: d.avgDwellSec,
              secondaryValue: d.expectedDwellSec,
              color: d.avgDwellSec > d.expectedDwellSec ? '#d97706' : '#2563eb',
            }))}
            unit="s"
            primaryLabel="Avg Dwell"
            secondaryLabel="Expected"
          />
        </div>
      </div>

      {/* Live Packets (when present) */}
      {data.recentObservations && data.recentObservations.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Latest BLE Tag Detections ({dataMode})
            </h2>
            <button onClick={() => setActivePage('explorer')} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              Raw Telemetry →
            </button>
          </div>
          <div className="px-5 py-3 flex flex-wrap gap-2">
            {data.recentObservations.slice(0, 8).map((obs) => (
              <div
                key={obs.id}
                className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs font-mono tabular-nums"
              >
                <span className="font-semibold text-blue-700 dark:text-blue-400">{obs.beacon_id}</span>
                <span className="text-slate-400">→</span>
                <span className="text-slate-700 dark:text-slate-300">{obs.gateway_id}</span>
                <span className="text-slate-900 dark:text-slate-100 font-semibold">{obs.rssi_dbm} dBm</span>
                <span className="text-slate-400 dark:text-slate-500">{formatRelativeAge(obs.ts_utc)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recent Activity + Active Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Recent Asset Movements</h2>
            <button onClick={() => setActivePage('events')} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              All History →
            </button>
          </div>
          {data.recentActivity.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No asset movements recorded yet in {dataMode} mode.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Time</th>
                    <th className="py-2.5 px-3">Asset</th>
                    <th className="py-2.5 px-3">Zone</th>
                    <th className="py-2.5 px-3">Movement</th>
                    <th className="py-2.5 px-4 text-right">Confidence</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.recentActivity.slice(0, 8).map((ev) => (
                    <tr key={ev.event_uid} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatLocalTime(ev.ts_utc)}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-blue-700 dark:text-blue-400">
                        {ev.asset_id ? (
                          <button
                            onClick={() => {
                              setSelectedAssetId(ev.asset_id);
                              setActivePage('assets');
                            }}
                            className="hover:underline"
                          >
                            {ev.asset_id}
                          </button>
                        ) : (
                          ev.beacon_id
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-slate-100">{ev.estimated_zone_name || 'Unmapped'}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{ev.transition_label}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {Math.round(ev.zone_confidence * 100)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden flex flex-col">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Active Alerts</h2>
            <button onClick={() => setActivePage('notifications')} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              View All →
            </button>
          </div>
          <div className="p-4 flex-1 space-y-2.5 overflow-y-auto max-h-[340px]">
            {data.alerts.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No active alerts.
              </div>
            ) : (
              data.alerts.slice(0, 6).map((al) => (
                <div key={al.alert_uid} className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                      <AlertTriangle
                        className={`w-3.5 h-3.5 ${
                          al.severity === 'Critical' || al.severity === 'High' ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'
                        }`}
                      />
                      {al.title}
                    </span>
                    <StatusLabel label={al.severity} />
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{al.message}</p>
                  <div className="text-[11px] font-mono text-slate-400 dark:text-slate-500">
                    {formatRelativeAge(al.created_at_utc)}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
