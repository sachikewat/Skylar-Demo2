import React, { lazy, Suspense, useEffect, useState, useCallback } from 'react';
import { Router, Package, X, Plus, RefreshCw, Radio, Globe, Code2, AlertTriangle } from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, StatusLabel } from '../components/StatusBadge.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import type {
  Asset,
  Beacon,
  Gateway,
  GatewayApiEndpointStatus,
  GatewayProtocol,
  LiveObservedTag,
  SystemStatusSummary,
  Zone,
} from '../types/index.js';

const Warehouse3DView = lazy(() => import('../components/Warehouse3DView.js').then((m) => ({ default: m.Warehouse3DView })));

interface AssetDetailPayload {
  asset: Asset & { expected_sequence?: string[] };
  movements: Array<{ id: number; from_zone_name: string | null; to_zone_name: string | null; transition_ts_utc: string; dwell_in_prev_sec: number; is_expected: number }>;
  anomalies: Array<{ anomaly_uid: string; anomaly_type: string; anomaly_score: number; severity: string; explanation: string; detection_ts_utc: string }>;
  eta: { predicted_dispatch_sec: number; interval_low_sec: number; interval_high_sec: number; delay_risk: string; sla_status: string; reason: string; is_data_insufficient?: boolean } | null;
  recentRssi: Array<{ gateway_id: string; ts_utc: string; rssi_dbm: number; accel_x: number | null; accel_y: number | null; accel_z: number | null }>;
}

const signalColors = ['#0D597C', '#0369a1', '#047857', '#b45309', '#be185d'];
const signalTime = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function SignalHistory({ samples, simulated }: {
  samples: AssetDetailPayload['recentRssi'];
  simulated: boolean;
}) {
  const readings = (samples ?? [])
    .map(sample => ({ ...sample, time: Date.parse(sample.ts_utc) }))
    .filter(sample => Number.isFinite(sample.time) && Number.isFinite(sample.rssi_dbm))
    .sort((first, second) => first.time - second.time);
  const byGateway = new Map<string, typeof readings>();
  for (const reading of readings) {
    const series = byGateway.get(reading.gateway_id) ?? [];
    series.push(reading);
    byGateway.set(reading.gateway_id, series);
  }
  const gateways = [...byGateway].sort(([first], [second]) => first.localeCompare(second));
  const start = readings[0]?.time ?? 0;
  const end = readings[readings.length - 1]?.time ?? start;
  const lower = Math.floor(Math.min(...readings.map(sample => sample.rssi_dbm)) / 10) * 10;
  const upper = Math.max(lower + 10, Math.ceil(Math.max(...readings.map(sample => sample.rssi_dbm)) / 10) * 10);
  const x = (time: number) => start === end ? 175 : 52 + (time - start) / (end - start) * 246;
  const y = (rssi: number) => 106 - (rssi - lower) / (upper - lower) * 89;

  return (
    <section aria-label="BLE signal history" className="min-w-0 rounded-lg border border-slate-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h4 className="text-sm font-semibold text-slate-900">BLE signal history</h4>
        {simulated && <span className="text-xs font-semibold text-[#0D597C]">Simulated data</span>}
      </div>
      {readings.length === 0 ? (
        <p className="mt-2 text-xs text-slate-600">No signal readings for this asset yet.</p>
      ) : (
        <>
          <p className="mt-1 text-xs text-slate-600">Signal strength (dBm) over local time · {readings.length} readings</p>
          <svg viewBox="0 0 320 135" className="mt-2 block w-full max-w-lg" role="img" aria-label="Recent BLE signal strength by gateway over time">
            {[upper, (lower + upper) / 2, lower].map(tick => (
              <g key={tick}>
                <line x1="52" x2="298" y1={y(tick)} y2={y(tick)} stroke="#cbd5e1" />
                <text x="44" y={y(tick) + 4} textAnchor="end" fill="#475569" fontSize="11">{tick}</text>
              </g>
            ))}
            {(start === end ? [start] : [start, end]).map((time, index) => (
              <text key={time} x={x(time)} y="126" textAnchor={start === end ? 'middle' : index === 0 ? 'start' : 'end'} fill="#475569" fontSize="11">
                {signalTime.format(time)}
              </text>
            ))}
            {gateways.map(([gateway, series], index) => (
              <g key={gateway} fill={signalColors[index % signalColors.length]}>
                {series.map((reading, readingIndex) => (
                  <circle key={readingIndex} cx={x(reading.time)} cy={y(reading.rssi_dbm)} r={3.2} stroke="white" strokeWidth="0.7">
                    <title>{gateway} · {signalTime.format(reading.time)} · {reading.rssi_dbm} dBm</title>
                  </circle>
                ))}
              </g>
            ))}
          </svg>
          <ul aria-label="Reporting gateways" className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700">
            {gateways.map(([gateway], index) => (
              <li key={gateway} className="flex items-center gap-1.5">
                <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: signalColors[index % signalColors.length] }} />
                <span className="break-all">{gateway}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const segmentedButton =
  'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#0D597C] aria-pressed:bg-white aria-pressed:text-slate-950 aria-pressed:shadow-xs text-slate-600 hover:text-slate-950';

const assetListButton =
  'inline-flex min-h-11 items-center gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-left text-xs font-semibold text-slate-900 transition-colors hover:border-[#7CC5E3] hover:bg-[#EBF6FB]/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] aria-pressed:border-[#33A7D2] aria-pressed:bg-[#EBF6FB]';

function WarehouseView({ zones, gateways, assets, dataMode, selectedAssetId, onSelect, onOpenZoneModal }: {
  zones: Zone[];
  gateways: Gateway[];
  assets: Asset[];
  dataMode: 'LIVE' | 'DEMO';
  selectedAssetId: string | null;
  onSelect: (id: string) => void;
  onOpenZoneModal?: (zone: Zone) => void;
}) {
  const [focusedZoneId, setFocusedZoneId] = useState<'ALL' | number>('ALL');
  const ordered = [...zones].sort((first, second) => first.layout_x - second.layout_x || first.layout_y - second.layout_y || first.id - second.id);
  const sortedAssets = [...assets].sort((first, second) => first.asset_id.localeCompare(second.asset_id));
  const zoneIds = new Set(ordered.map((z) => z.id));
  const visibleAssets = sortedAssets.filter((asset) => asset.current_zone_id != null && zoneIds.has(asset.current_zone_id));
  const unlocatedAssets = sortedAssets.filter((asset) => asset.current_zone_id == null || !zoneIds.has(asset.current_zone_id));

  const gatewayIdsFor = (gateway: Gateway) => gateway.assigned_zone_ids?.length ? gateway.assigned_zone_ids : [gateway.assigned_zone_id];
  const gatewaysForZone = (zoneId: number) => gateways.filter((g) => gatewayIdsFor(g).includes(zoneId));

  if (!ordered.length) {
    return <p className="rounded-xl bg-[#EBF6FB] p-5 text-sm text-slate-700">Add a warehouse zone to display the live 3D view.</p>;
  }

  const coveredZoneCount = ordered.filter((z) => gatewaysForZone(z.id).some((g) => String(g.status).toUpperCase() === 'ONLINE')).length;

  return (
    <section aria-label="Interactive warehouse map" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="Zone view">
          <button
            type="button"
            aria-pressed={focusedZoneId === 'ALL'}
            onClick={() => setFocusedZoneId('ALL')}
            className={segmentedButton}
          >
            All zones
          </button>
          {ordered.map((zone) => (
            <button
              key={zone.id}
              type="button"
              aria-pressed={focusedZoneId === zone.id}
              onClick={() => setFocusedZoneId(zone.id)}
              className={segmentedButton}
            >
              {zone.name}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-600 tabular-nums">
          <span className="font-medium text-slate-700">
            {coveredZoneCount}/{ordered.length} zones online
          </span>
          <span aria-hidden="true">·</span>
          <span className={dataMode === 'DEMO' ? 'font-semibold text-[#0D597C]' : 'font-semibold text-emerald-700'}>
            {dataMode === 'DEMO' ? 'Simulated telemetry' : 'Live BLE feed'}
          </span>
        </div>
      </div>

      <Suspense fallback={<div className="h-52 rounded-xl bg-[#EBF6FB] motion-safe:animate-pulse" aria-label="Loading warehouse map" />}>
        <Warehouse3DView
          zones={ordered}
          gateways={gateways}
          assets={sortedAssets}
          dataMode={dataMode}
          selectedAssetId={selectedAssetId}
          focusedZoneId={focusedZoneId}
          onSelectAsset={onSelect}
          onSelectZone={setFocusedZoneId}
          onOpenZoneModal={onOpenZoneModal}
        />
      </Suspense>

      {/* Footer Legend & Unconfirmed Assets */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2 text-xs text-slate-600">
        {unlocatedAssets.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-slate-700">Awaiting zone fix:</span>
            {unlocatedAssets.map((a) => (
              <button
                key={a.asset_id}
                type="button"
                onClick={() => onSelect(a.asset_id)}
                className={`rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                  a.asset_id === selectedAssetId
                    ? 'border-[#0D597C] bg-[#0D597C] text-white'
                    : 'border-slate-200 bg-white text-slate-800 hover:border-[#7CC5E3]'
                }`}
              >
                {a.name}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" /> Gateway online
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" /> Offline
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[#0D597C]" aria-hidden="true" /> Active cart
            </span>
          </div>
        )}
        <span className="font-mono text-[11px] tabular-nums text-slate-500">
          {visibleAssets.length} positioned · {unlocatedAssets.length} unconfirmed
        </span>
      </div>

      {/* Floor Asset Quick-Select Cards */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label="Assets on the warehouse floor">
        {sortedAssets.map((asset, index) => {
          const zoneName = ordered.find((z) => z.id === asset.current_zone_id)?.name ?? 'Zone unconfirmed';
          const stale = !asset.last_seen_utc || Date.now() - Date.parse(asset.last_seen_utc) > 30_000;
          return (
            <button
              type="button"
              key={asset.asset_id}
              onClick={() => onSelect(asset.asset_id)}
              aria-pressed={asset.asset_id === selectedAssetId}
              className={assetListButton}
            >
              <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#DCF0F9] font-mono text-xs font-bold text-[#0A4662]" aria-hidden="true">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold text-slate-900">{asset.name}</span>
                <span className="block truncate font-normal text-slate-600 tabular-nums">
                  {stale && zoneName !== 'Zone unconfirmed' ? 'Last known: ' : ''}{zoneName} · {asset.last_seen_utc ? formatRelativeAge(asset.last_seen_utc) : 'Awaiting signal'}
                </span>
              </span>
              {asset.last_rssi != null && (
                <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-slate-500">
                  {asset.last_rssi} dBm
                </span>
              )}
            </button>
          );
        })}
        {sortedAssets.length === 0 && <p className="text-sm text-slate-600">No assets match the current filters.</p>}
      </div>
    </section>
  );
}

export const LiveTrackingPage: React.FC = () => {
  const { dataMode, refreshTick, setActivePage, notify, systemStatus: contextStatus, user } = useApp();
  const canManageAssets = hasPermission(user, 'write:assets');
  const canManageGateways = hasPermission(user, 'write:gateways');
  const [refreshingApi, setRefreshingApi] = useState(false);
  const [tagSearch, setTagSearch] = useState('');
  const [mapView, setMapView] = useState<'3d' | 'zones'>('3d');
  const [rawTagModal, setRawTagModal] = useState<LiveObservedTag | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [assetDetail, setAssetDetail] = useState<{ mode: typeof dataMode; payload: AssetDetailPayload } | null>(null);
  const selectedAsset = assetDetail?.mode === dataMode && assetDetail.payload.asset.asset_id === selectedAssetId
    ? assetDetail.payload
    : null;

  const [filterAssetId, setFilterAssetId] = useState('');
  const [filterZone, setFilterZone] = useState('ALL');
  const [alertsOnly, setAlertsOnly] = useState(false);

  // Zone gateway assignment / creation modal
  const [zoneModalTarget, setZoneModalTarget] = useState<Zone | null>(null);
  const [newGwId, setNewGwId] = useState('');
  const [newGwName, setNewGwName] = useState('');
  const [newGwProtocol, setNewGwProtocol] = useState<GatewayProtocol>('HTTP_REST');
  const [newGwIp, setNewGwIp] = useState('gao-http-push');
  const [newGwMqttBroker, setNewGwMqttBroker] = useState('mqtt://broker.hivemq.com:1883');
  const [newGwMqttTopic, setNewGwMqttTopic] = useState('gateway/+/up');
  const [savingZoneGw, setSavingZoneGw] = useState(false);

  // Quick Asset registration modal
  const [showAssetModal, setShowAssetModal] = useState(false);
  const [assetIdInput, setAssetIdInput] = useState('');
  const [assetNameInput, setAssetNameInput] = useState('');
  const [assetTypeInput, setAssetTypeInput] = useState('Material Cart');
  const [assetBeaconInput, setAssetBeaconInput] = useState('');
  const [savingAsset, setSavingAsset] = useState(false);

  const fetchFloor = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const [zRes, gRes, aRes, bRes, sRes, stRes] = await Promise.all([
      apiFetch<{ zones: Zone[] }>('/api/zones', { modeOverride: mode }),
      apiFetch<{ gateways: Gateway[] }>('/api/gateways', { modeOverride: mode }),
      apiFetch<{ assets: Asset[] }>('/api/assets', { modeOverride: mode }),
      apiFetch<{ beacons: Beacon[] }>('/api/beacons', { modeOverride: mode }),
      apiFetch<{
        tags: LiveObservedTag[];
        endpoints: GatewayApiEndpointStatus[];
      }>('/api/live-tracking/stream?limit=300', { modeOverride: mode }),
      apiFetch<SystemStatusSummary>('/api/system/status', { modeOverride: mode }),
    ]);
    return {
      zones: Array.isArray(zRes?.zones) ? zRes.zones : [],
      gateways: Array.isArray(gRes?.gateways) ? gRes.gateways : [],
      assets: Array.isArray(aRes?.assets) ? aRes.assets : [],
      beacons: Array.isArray(bRes?.beacons) ? bRes.beacons : [],
      liveTags: Array.isArray(sRes?.tags) ? sRes.tags : [],
      apiEndpoints: Array.isArray(sRes?.endpoints) ? sRes.endpoints : [],
      localSystemStatus: stRes && typeof stRes === 'object' ? stRes : null,
    };
  }, []);

  const {
    data: floorData,
    loading,
    refreshing,
    error: floorError,
    reload: loadFloor,
  } = useModeData(fetchFloor, {
    dataMode,
    refreshTick,
  });

  const zones = floorData?.zones ?? [];
  const gateways = floorData?.gateways ?? [];
  const assets = floorData?.assets ?? [];
  const beacons = floorData?.beacons ?? [];
  const liveTags = floorData?.liveTags ?? [];
  const apiEndpoints = floorData?.apiEndpoints ?? [];
  const localSystemStatus = floorData?.localSystemStatus ?? null;

  useEffect(() => {
    setSelectedAssetId(null);
    setAssetDetail(null);
    setFilterZone('ALL');
  }, [dataMode]);

  const handleRefreshLiveApi = async () => {
    setRefreshingApi(true);
    try {
      await apiFetch('/api/gateway-api/refresh', {
        method: 'POST',
        body: JSON.stringify({ includeHistory: false }),
      });
      await loadFloor();
      notify('success', 'Synced latest BLE telemetry.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to refresh Gateway API');
    } finally {
      setRefreshingApi(false);
    }
  };

  useEffect(() => {
    if (!selectedAssetId) return;
    let cancelled = false;
    apiFetch<AssetDetailPayload>(`/api/assets/${encodeURIComponent(selectedAssetId)}`)
      .then(payload => {
        if (!cancelled) setAssetDetail({ mode: dataMode, payload });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [dataMode, refreshTick, selectedAssetId]);

  const safeZones = Array.isArray(zones) ? zones : [];
  const safeGateways = Array.isArray(gateways) ? gateways : [];
  const safeAssets = Array.isArray(assets) ? assets : [];
  const safeBeacons = Array.isArray(beacons) ? beacons : [];

  const filteredAssets = safeAssets.filter((a) => {
    if (filterAssetId && !`${a.asset_id} ${a.name}`.toLowerCase().includes(filterAssetId.toLowerCase())) return false;
    if (filterZone !== 'ALL' && a.current_zone_name !== filterZone) return false;
    if (alertsOnly && a.anomaly_status !== 'Anomaly' && a.anomaly_status !== 'Critical' && a.anomaly_status !== 'Warning') return false;
    return true;
  });

  const unassignedBeacons = safeBeacons.filter((b) => !b.assigned_asset_id);

  const openZoneGatewayModal = (zone: Zone) => {
    const slug = zone.name.toUpperCase().replace(/[^A-Z0-9]+/g, '-');
    setZoneModalTarget(zone);
    setNewGwId(`GW-GAO-${slug}`);
    setNewGwName(`GAO BLE Gateway — ${zone.name}`);
    setNewGwProtocol('HTTP_REST');
    setNewGwIp('gao-http-push');
    setNewGwMqttBroker('mqtt://broker.hivemq.com:1883');
    setNewGwMqttTopic('gateway/+/up');
  };

  const getGatewayZoneIds = (gw: Gateway) =>
    gw.assigned_zone_ids && gw.assigned_zone_ids.length > 0
      ? gw.assigned_zone_ids
      : gw.assigned_zone_id
      ? [gw.assigned_zone_id]
      : [];

  const assignExistingGatewayToZone = async (gatewayId: string, zone: Zone) => {
    setSavingZoneGw(true);
    try {
      await apiFetch(`/api/gateways/${encodeURIComponent(gatewayId)}`, {
        method: 'PUT',
        body: JSON.stringify({ add_zone_id: zone.id }),
      });
      notify('success', `Assigned ${gatewayId} to ${zone.name}.`);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to assign gateway');
    } finally {
      setSavingZoneGw(false);
    }
  };

  const removeGatewayFromZone = async (gatewayId: string, zone: Zone) => {
    setSavingZoneGw(true);
    try {
      await apiFetch(`/api/gateways/${encodeURIComponent(gatewayId)}`, {
        method: 'PUT',
        body: JSON.stringify({ remove_zone_id: zone.id }),
      });
      notify('success', `Removed ${gatewayId} from ${zone.name}.`);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to remove gateway from zone');
    } finally {
      setSavingZoneGw(false);
    }
  };

  const assignGatewayToAllZones = async (gatewayId: string) => {
    if (zones.length === 0) return;
    setSavingZoneGw(true);
    try {
      await apiFetch(`/api/gateways/${encodeURIComponent(gatewayId)}`, {
        method: 'PUT',
        body: JSON.stringify({ assigned_zone_ids: zones.map((z) => z.id) }),
      });
      notify('success', `Connected ${gatewayId} to all ${zones.length} zones.`);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to connect gateway to all zones');
    } finally {
      setSavingZoneGw(false);
    }
  };

  const createGatewayForZone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!zoneModalTarget) return;
    setSavingZoneGw(true);
    try {
      await apiFetch('/api/gateways', {
        method: 'POST',
        body: JSON.stringify({
          gateway_id: newGwId.trim(),
          name: newGwName.trim(),
          location: `${zoneModalTarget.zone_code} (${zoneModalTarget.name})`,
          ip_address: newGwProtocol === 'MQTT' ? 'broker.hivemq.com' : newGwIp.trim() || 'gao-http-push',
          protocol: newGwProtocol,
          port: newGwProtocol === 'MQTT' ? 1883 : 443,
          mqtt_broker: newGwProtocol === 'MQTT' ? newGwMqttBroker.trim() : null,
          mqtt_topic: newGwProtocol === 'MQTT' ? newGwMqttTopic.trim() : null,
          assigned_zone_id: zoneModalTarget.id,
          auto_reconnect: true,
        }),
      });
      notify('success', `Registered ${newGwId.trim()} in ${zoneModalTarget.name}.`);
      setZoneModalTarget(null);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to create gateway');
    } finally {
      setSavingZoneGw(false);
    }
  };

  const reconnectGatewayQuick = async (gatewayId: string) => {
    try {
      const res = await apiFetch<{ status: string; message: string }>(
        `/api/gateways/${encodeURIComponent(gatewayId)}/reconnect`,
        { method: 'POST' }
      );
      notify(res.status.toUpperCase() === 'ONLINE' ? 'success' : 'info', res.message);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Reconnect failed');
    }
  };

  const openQuickAssetModal = (prefillBeaconId?: string) => {
    const nextIdx = String(assets.length + 1).padStart(2, '0');
    setAssetIdInput(`AST-LIVE-${nextIdx}`);
    setAssetNameInput(`Warehouse Cart ${nextIdx}`);
    setAssetTypeInput('Material Cart');
    setAssetBeaconInput(prefillBeaconId || unassignedBeacons[0]?.beacon_id || '');
    setShowAssetModal(true);
  };

  const handleQuickCreateAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingAsset(true);
    try {
      await apiFetch('/api/assets', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: assetIdInput.trim(),
          name: assetNameInput.trim(),
          asset_type: assetTypeInput,
          beacon_id: assetBeaconInput.trim() || null,
        }),
      });
      notify('success', `Registered asset ${assetIdInput.trim()}.`);
      setShowAssetModal(false);
      loadFloor();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to register asset');
    } finally {
      setSavingAsset(false);
    }
  };

  const inputCls =
    'text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">Live Tracking</h1>
          <p className="text-sm text-slate-500">
            Select a cart to see its zone and signal history.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {dataMode === 'LIVE' && canManageAssets && (
            <button
              onClick={() => openQuickAssetModal()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg"
            >
              <Plus className="w-3.5 h-3.5" /> Add Asset
            </button>
          )}
        </div>
      </div>

      {floorError && (
        <PageErrorBanner
          title={floorData ? 'Unable to refresh live tracking floor' : `Could not load live tracking in ${dataMode} mode`}
          message={floorError}
          onRetry={loadFloor}
          retrying={refreshing}
          blocking={!floorData}
        />
      )}

      {/* Unified LIVE Status & Quick Setup Bar */}
      {(() => {
        const matchedContextStatus = contextStatus && contextStatus.data_mode === dataMode ? contextStatus : null;
        const effStatus = localSystemStatus || matchedContextStatus;
        const bleLatestEp = apiEndpoints.find((e) => e.endpoint_key === 'ble_latest');
        const bleLatestStatus = bleLatestEp?.status || 'NOT TESTED';
        const onlineGwCount = effStatus?.online_gateways ?? gateways.filter((g) => String(g.status).toUpperCase() === 'ONLINE').length;
        const unmappedGateways = gateways.filter((g) => getGatewayZoneIds(g).length === 0);
        const latestDataTs = effStatus?.last_data_utc || liveTags[0]?.timestamp || null;
        return (
          <div className="app-panel px-3 py-3 space-y-2 text-xs sm:px-4">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-slate-700">
              <span className="font-semibold tabular-nums">{onlineGwCount}/{effStatus?.total_gateways ?? gateways.length} gateways online</span>
              <span className="tabular-nums text-slate-600">Last packet: {latestDataTs ? formatLocalTime(latestDataTs) : 'None received'}</span>
              {dataMode === 'DEMO' && <StatusLabel label="SIMULATED" />}
            </div>
            {dataMode === 'LIVE' && canManageGateways && (
              <details className="border-t border-slate-100 pt-2">
                <summary className="cursor-pointer font-semibold text-[#09415B]">Gateway tools{unmappedGateways.length > 0 ? ' · ' + unmappedGateways.length + ' unmapped' : ''}</summary>
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap items-center gap-2"><span>Gateway API</span><StatusLabel label={bleLatestStatus} /></div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={refreshingApi}
                    onClick={handleRefreshLiveApi}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${refreshingApi ? 'animate-spin' : ''}`} />
                    {refreshingApi ? 'Syncing...' : 'Sync Now'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivePage('gateway-api')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg"
                  >
                    <Globe className="w-3.5 h-3.5" /> API Monitor
                  </button>
                </div>

            {dataMode === 'LIVE' && bleLatestEp?.last_error && (
              <div className="text-red-700">API Error: {bleLatestEp.last_error}</div>
            )}

            {/* 1-Click Inline Gateway-to-Zone Mapping */}
            {dataMode === 'LIVE' && unmappedGateways.length > 0 && zones.length > 0 && (
              <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-amber-700">
                  <AlertTriangle className="w-3.5 h-3.5" /> Assign unmapped gateway to a zone:
                </span>
                {unmappedGateways.map((gw) => (
                  <div key={gw.gateway_id} className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1">
                    <span className="font-mono font-semibold text-slate-800">{gw.gateway_id}</span>
                    <select
                      defaultValue=""
                      disabled={savingZoneGw}
                      onChange={(e) => {
                        const target = zones.find((z) => String(z.id) === e.target.value);
                        if (target) assignExistingGatewayToZone(gw.gateway_id, target);
                      }}
                      className="text-xs bg-white border border-slate-200 rounded px-1.5 py-0.5 text-slate-800"
                    >
                      <option value="" disabled>
                        Select zone...
                      </option>
                      {zones.map((z) => (
                        <option key={z.id} value={z.id}>
                          {z.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={savingZoneGw}
                      onClick={() => assignGatewayToAllZones(gw.gateway_id)}
                      className="px-2 py-0.5 text-[11px] font-medium bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-50 text-white rounded"
                    >
                      All Zones
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Quick-Bind BLE Tags when unlinked */}
            {dataMode === 'LIVE' && unassignedBeacons.length > 0 && (
              <details className="border-t border-slate-100 pt-2">
                <summary className="cursor-pointer text-xs font-semibold text-[#09415B]">Unbound tags ({unassignedBeacons.length})</summary>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                {unassignedBeacons.slice(0, 5).map((b) => (
                  <button
                    key={b.beacon_id}
                    onClick={() => openQuickAssetModal(b.beacon_id)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-50 border border-blue-200 text-blue-800 font-mono hover:bg-blue-100"
                  >
                    <Radio className="w-3 h-3" />
                    <span>{b.beacon_id}</span>
                    <span className="text-[10px] opacity-75">+ Bind</span>
                  </button>
                ))}
                </div>
              </details>
            )}
                </div>
              </details>
            )}
          </div>
        );
      })()}

      {/* Main Floor Map + Slide-over Inspector */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-start">
        <div className={`${selectedAsset ? 'xl:col-span-2' : 'xl:col-span-3'} app-panel min-w-0 p-3 sm:p-5`}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-950">Warehouse floor</h2>
              <p className="text-xs text-slate-600">Showing {filteredAssets.length} of {assets.length} assets</p>
            </div>
            <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label="Warehouse view">
              <button type="button" aria-pressed={mapView === '3d'} className={segmentedButton} onClick={() => setMapView('3d')}>3D View</button>
              <button type="button" aria-pressed={mapView === 'zones'} className={segmentedButton} onClick={() => setMapView('zones')}>Zone list</button>
              {selectedAsset && <a href="#live-asset-inspector" className={segmentedButton + ' xl:hidden'}>Asset details ↓</a>}
            </div>
          </div>

          <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2">
        <input
          type="text"
          placeholder="Search assets"
          value={filterAssetId}
          onChange={(e) => setFilterAssetId(e.target.value)}
          className={`${inputCls} min-h-10 min-w-0 basis-40 flex-1`} aria-label="Search assets"
        />
        <select value={filterZone} onChange={(e) => setFilterZone(e.target.value)} className={`${inputCls} min-h-10`} aria-label="Filter by zone">
          <option value="ALL">All Zones</option>
          {zones.map((z) => (
            <option key={z.id} value={z.name}>
              {z.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setAlertsOnly((v) => !v)}
          aria-pressed={alertsOnly}
          className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
            alertsOnly
              ? 'bg-red-50 border-red-300 text-red-700'
              : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          {alertsOnly ? 'Alerts only' : 'Alerts only'}
        </button>
      </div>

          {loading && !floorData ? (
            <div className="h-52 rounded-xl bg-[#EBF6FB] motion-safe:animate-pulse" aria-label="Loading warehouse map" />
          ) : floorError && !floorData ? null : mapView === '3d' ? (
            <WarehouseView key={dataMode} zones={safeZones} gateways={safeGateways} assets={filteredAssets}
              dataMode={dataMode} selectedAssetId={selectedAssetId} onSelect={setSelectedAssetId} onOpenZoneModal={canManageGateways ? openZoneGatewayModal : undefined} />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 min-h-[380px]">
              {zones.map((zone) => {
                const zoneGateways = gateways.filter((g) => getGatewayZoneIds(g).includes(zone.id));
                const zoneAssets = filteredAssets.filter((a) => a.current_zone_id === zone.id);
                return (
                  <div
                    key={zone.id}
                    className="border border-slate-200 rounded-xl bg-slate-50/70 p-4 flex flex-col justify-between min-h-[360px]"
                  >
                    <div>
                      <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 gap-2">
                        <div>
                          <div className="text-xs font-mono text-slate-500">{zone.zone_code}</div>
                          <div className="text-base font-bold text-slate-900">{zone.name}</div>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => openZoneGatewayModal(zone)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 rounded-md"
                            title={`Manage gateways in ${zone.name}`}
                          >
                            <Plus className="w-3 h-3" /> Gateways
                          </button>
                          <div className="text-right">
                            <div className="text-lg font-mono font-bold tabular-nums text-[#0D597C]">{zoneAssets.length}</div>
                            <div className="text-[11px] text-slate-500">Assets</div>
                          </div>
                        </div>
                      </div>

                      <div className="mt-3 space-y-1.5">
                        {zoneGateways.length === 0 ? (
                          <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2">
                            <span>No BLE gateway assigned to {zone.name}</span>
                            <button
                              type="button"
                              onClick={() => openZoneGatewayModal(zone)}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded shrink-0"
                            >
                              <Plus className="w-3 h-3" /> Assign
                            </button>
                          </div>
                        ) : (
                          zoneGateways.map((gw) => {
                            const isOnline = String(gw.status).toUpperCase() === 'ONLINE';
                            return (
                              <div
                                key={gw.gateway_id}
                                className="bg-white border border-slate-200 rounded-lg px-2.5 py-2 text-xs space-y-1"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="inline-flex items-center gap-1.5 font-mono text-slate-800 truncate">
                                    <Router className="w-3.5 h-3.5 text-[#0D597C] shrink-0" />
                                    {gw.gateway_id}
                                  </span>
                                  <StatusLabel label={gw.status} />
                                </div>
                                {!isOnline && (
                                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
                                    <span className="truncate" title={gw.connection_error || 'Awaiting physical packet or heartbeat'}>
                                      {gw.connection_error
                                        ? gw.connection_error
                                        : gw.protocol === 'HTTP_REST' && !gw.http_endpoint
                                        ? `Push to /api/live/gao/ingest/${gw.gateway_id}`
                                        : 'Awaiting gateway verification'}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        type="button"
                                        onClick={() => reconnectGatewayQuick(gw.gateway_id)}
                                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium border border-slate-200 rounded hover:bg-slate-100 text-slate-700"
                                        title="Reconnect / Listen"
                                      >
                                        <RefreshCw className="w-2.5 h-2.5" /> Connect
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setActivePage('gateways')}
                                        className="px-1.5 py-0.5 text-[10px] font-medium text-[#0D597C] hover:underline"
                                      >
                                        Setup
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      <div className="mt-4 space-y-2.5">
                        {zoneAssets.length === 0 ? (
                          <div className="py-10 text-center text-xs text-slate-400 border border-dashed border-slate-200 rounded-lg">
                            No assets currently estimated in {zone.name}
                          </div>
                        ) : (
                          zoneAssets.map((asset) => {
                            const isSelected = selectedAsset?.asset.asset_id === asset.asset_id;
                            const isAlert = asset.anomaly_status === 'Anomaly' || asset.anomaly_status === 'Critical';
                            return (
                              <button
                                key={asset.asset_id}
                                onClick={() => setSelectedAssetId(asset.asset_id)}
                                className={`w-full text-left p-3 rounded-xl border transition-all ${
                                  isSelected
                                    ? 'bg-[#EBF6FB] border-[#33A7D2] shadow-xs'
                                    : isAlert
                                    ? 'bg-white border-red-300 hover:border-red-400'
                                    : 'bg-white border-slate-200 hover:border-[#33A7D2]'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="inline-flex items-center gap-2 font-mono text-xs font-bold text-slate-900">
                                    <Package className={`w-4 h-4 ${isAlert ? 'text-red-600' : 'text-[#0D597C]'}`} />
                                    {asset.asset_id}
                                  </span>
                                  <StatusLabel label={asset.anomaly_status} />
                                </div>
                                <div className="mt-1 text-xs text-slate-600 truncate">
                                  {asset.name} · {asset.beacon_id || 'No Beacon'}
                                </div>
                                <div className="mt-2 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                                  <span>
                                    Conf: {Math.round(asset.zone_confidence * 100)}% ·{' '}
                                    <strong className="text-slate-700">
                                      {asset.confidence_category || (asset.zone_confidence >= 0.78 ? 'High' : asset.zone_confidence >= 0.55 ? 'Medium' : 'Needs Check')}
                                    </strong>
                                  </span>
                                  <span>RSSI: {asset.last_rssi ?? '—'} dBm</span>
                                  <span>{formatRelativeAge(asset.last_seen_utc)}</span>
                                </div>
                                {asset.uncertainty_reason && (
                                  <div className="mt-1.5 text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1">
                                    Needs Check: {asset.uncertainty_reason}
                                  </div>
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>

                    <div className="mt-4 pt-2 border-t border-slate-200 text-[11px] text-slate-500 flex justify-between font-mono tabular-nums">
                      <span>Expected dwell: {formatDuration(zone.expected_dwell_sec)}</span>
                      <span>Max: {formatDuration(zone.max_dwell_sec)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {mapView === 'zones' && filteredAssets.some((a) => !a.current_zone_id) && (
            <div className="mt-4 p-4 border border-slate-200 rounded-xl bg-slate-50">
              <div className="text-xs font-semibold text-slate-700 mb-2">
                Assets Without Confirmed Zone Estimate (Insufficient / Unobserved Telemetry)
              </div>
              <div className="flex flex-wrap gap-2">
                {filteredAssets
                  .filter((a) => !a.current_zone_id)
                  .map((a) => (
                    <button
                      key={a.asset_id}
                      onClick={() => setSelectedAssetId(a.asset_id)}
                      className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-mono text-slate-800 hover:border-blue-400"
                    >
                      {a.asset_id} ({a.beacon_id || 'Unassigned'})
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>

        {/* Detailed Asset Information Panel */}
        {selectedAsset && (
          <div id="live-asset-inspector" className="app-panel min-w-0 scroll-mt-24 space-y-4 p-4 sm:p-5">
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-200">
              <div>
                <div className="text-xs font-mono text-[#0D597C] font-semibold">{selectedAsset.asset.asset_id}</div>
                <h3 className="text-base font-bold text-slate-900">{selectedAsset.asset.name}</h3>
                <div className="text-xs text-slate-500">
                  {selectedAsset.asset.asset_type} · Beacon {selectedAsset.asset.beacon_id || 'None'}
                </div>
              </div>
              <button
                onClick={() => setSelectedAssetId(null)}
                className="p-1 text-slate-400 hover:text-slate-800 rounded-lg"
                aria-label="Close inspector"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-2.5 bg-slate-50 rounded-lg">
                <div className="text-slate-500">Estimated zone</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {selectedAsset.asset.current_zone_name || 'Unconfirmed'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 rounded-lg">
                <div className="text-slate-500">Previous zone</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {selectedAsset.asset.previous_zone_name || 'None'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 rounded-lg">
                <div className="text-slate-500">Current dwell</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {formatDuration(selectedAsset.asset.dwell_sec)}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 rounded-lg">
                <div className="text-slate-500">Anomaly score</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {selectedAsset.asset.anomaly_score} / 100
                </div>
              </div>
            </div>

            {selectedAsset.eta && (
              <div className="p-3 border border-slate-200 rounded-lg space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">Predicted Dispatch ETA</span>
                  <StatusLabel label={selectedAsset.eta.delay_risk} />
                </div>
                <div className="font-mono text-sm font-bold text-[#0D597C]">
                  {selectedAsset.eta.is_data_insufficient || selectedAsset.eta.predicted_dispatch_sec < 0
                    ? 'Data Insufficient'
                    : selectedAsset.eta.predicted_dispatch_sec === 0
                    ? 'At Dispatch'
                    : `${formatDuration(selectedAsset.eta.predicted_dispatch_sec)} (${formatDuration(selectedAsset.eta.interval_low_sec)}–${formatDuration(selectedAsset.eta.interval_high_sec)})`}
                </div>
                <p className="text-slate-600">{selectedAsset.eta.reason}</p>
              </div>
            )}

            {selectedAsset.asset.zone_probabilities && Object.keys(selectedAsset.asset.zone_probabilities).length > 0 && (() => {
              const entries = Object.entries(selectedAsset.asset.zone_probabilities);
              const total = entries.reduce((acc, [, v]) => acc + Math.max(0, Number(v) || 0), 0);
              const normalized = entries.map(([zName, v]) => [
                zName,
                total > 0 ? Math.max(0, Number(v) || 0) / total : 1 / entries.length,
              ] as const);
              const sumCheck = normalized.reduce((acc, [, p]) => acc + p, 0);
              return (
                <div>
                  <div className="flex items-center justify-between text-xs font-semibold text-slate-700 mb-1.5">
                    <span>Zone Signal Probabilities</span>
                    <span className="font-mono text-[11px] font-normal text-slate-500">
                      Σ = {sumCheck.toFixed(3)}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {normalized.map(([zName, prob]) => (
                      <div key={zName} className="flex items-center justify-between text-xs">
                        <span className="text-slate-700">{zName}</span>
                        <span className="font-mono tabular-nums text-slate-900">
                          {prob.toFixed(3)} ({Math.round(prob * 100)}%)
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}

            <div>
              <div className="text-xs font-semibold text-slate-700 mb-1.5">Recent Movement Trail</div>
              {selectedAsset.movements.length === 0 ? (
                <div className="text-xs text-slate-400">No transitions recorded yet.</div>
              ) : (
                <div className="space-y-1.5 max-h-36 overflow-y-auto">
                  {selectedAsset.movements.slice(0, 6).map((m) => (
                    <div key={m.id} className="flex items-center justify-between text-xs py-1 border-b border-slate-100">
                      <span className="text-slate-800">
                        {m.from_zone_name || 'Start'} → {m.to_zone_name || 'Unknown'}
                      </span>
                      <span className="font-mono text-[11px] text-slate-500">
                        {formatLocalTime(m.transition_ts_utc)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <SignalHistory samples={selectedAsset.recentRssi} simulated={dataMode === 'DEMO'} />

            <div>
              <div className="text-xs font-semibold text-slate-700 mb-1.5">Recent RSSI &amp; IMU Samples</div>
              <div className="space-y-1 max-h-32 overflow-y-auto font-mono text-[11px]">
                {selectedAsset.recentRssi.slice(0, 6).map((r, i) => (
                  <div key={i} className="flex items-center justify-between text-slate-600">
                    <span>{r.gateway_id}</span>
                    <span>{r.rssi_dbm} dBm</span>
                    <span>{formatRelativeAge(r.ts_utc)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Live Observed BLE Tags Table (from BLE Latest Gateway API) */}
      {dataMode === 'LIVE' && (() => {
        const matchingTags = liveTags.filter((t) => {
          if (!tagSearch.trim()) return true;
          return `${t.tag_id} ${t.gateway_id} ${t.estimated_zone || ''} ${t.bound_asset_id || ''} ${t.uuid || ''}`
            .toLowerCase()
            .includes(tagSearch.toLowerCase());
        });
        return (
          <details className="app-panel overflow-hidden">
            <summary className="cursor-pointer px-4 py-3.5 text-sm font-semibold text-slate-900">Raw BLE telemetry <span className="ml-2 text-xs font-normal text-slate-600">{liveTags.length} tags</span></summary>
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Latest BLE observations
                </h2>
                <p className="text-xs text-slate-500">
                  Latest normalized BLE observations from physical gateways. Estimated zone is shown only when the reporting gateway is mapped to a zone and online.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Filter BLE observations"
                  placeholder="Filter tags, gateways, zones"
                  value={tagSearch}
                  onChange={(e) => setTagSearch(e.target.value)}
                  className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
                />
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {matchingTags.length} tags
                </span>
              </div>
            </div>

            {matchingTags.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No live BLE tag observations available. Click &quot;Refresh BLE Latest&quot; or verify API connectivity in Gateway API Monitor.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[420px]">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2.5 px-4">BLE Tag ID</th>
                      <th className="py-2.5 px-3">Gateway ID</th>
                      <th className="py-2.5 px-3">Gateway Status</th>
                      <th className="py-2.5 px-3 text-right">RSSI</th>
                      <th className="py-2.5 px-3">Timestamp</th>
                      <th className="py-2.5 px-3">Freshness</th>
                      <th className="py-2.5 px-3">Estimated Zone</th>
                      <th className="py-2.5 px-3">Bound Asset</th>
                      <th className="py-2.5 px-4 text-right">Raw</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {matchingTags.slice(0, 300).map((t) => (
                      <tr key={`${t.tag_id}-${t.gateway_id}`} className="hover:bg-slate-50">
                        <td className="py-2 px-4 font-mono font-semibold text-blue-700">
                          <div>{t.tag_id}</div>
                          {(t.temp_c !== null || t.battery_pct !== null) && (
                            <div className="text-[10px] font-normal text-slate-500">
                              {t.battery_pct !== null ? `Bat ${t.battery_pct}%` : ''}
                              {t.battery_pct !== null && t.temp_c !== null ? ' · ' : ''}
                              {t.temp_c !== null ? `${t.temp_c}°C` : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-800">{t.gateway_id}</td>
                        <td className="py-2 px-3">
                          <StatusLabel label={t.gateway_status} />
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {t.rssi_dbm} dBm
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-600 whitespace-nowrap" title={`Raw: ${t.raw_timestamp}`}>
                          {formatLocalTime(t.timestamp)}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatRelativeAge(t.timestamp)}
                        </td>
                        <td className="py-2 px-3">
                          {t.estimated_zone ? (
                            <span className="font-medium text-emerald-700">{t.estimated_zone}</span>
                          ) : (
                            <StatusLabel label={t.zone_estimation_status} />
                          )}
                        </td>
                        <td className="py-2 px-3">
                          {t.bound_asset_id ? (
                            <button
                              type="button"
                              onClick={() => setSelectedAssetId(t.bound_asset_id!)}
                              className="font-mono font-semibold text-blue-700 hover:underline"
                            >
                              {t.bound_asset_id}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openQuickAssetModal(t.tag_id)}
                              className="text-[11px] font-medium text-blue-600 hover:underline"
                            >
                              + Bind Asset
                            </button>
                          )}
                        </td>
                        <td className="py-2 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => setRawTagModal(t)}
                            className="p-1 text-slate-500 hover:text-blue-700"
                            title="Inspect Raw BLE Payload"
                          >
                            <Code2 className="w-3.5 h-3.5 inline" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </details>
        );
      })()}

      {/* Assign / Add Gateway to Zone Modal */}
      {zoneModalTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl shadow-lg max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Assign BLE Gateway to {zoneModalTarget.zone_code} ({zoneModalTarget.name})
                </h3>
                <p className="text-xs text-slate-500">
                  Link an existing gateway or register a new GAO BLE gateway for {zoneModalTarget.name}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setZoneModalTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {gateways.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700">
                  Assign Existing Gateway to {zoneModalTarget.name}
                </div>
                <div className="space-y-1.5 max-h-48 overflow-y-auto">
                  {gateways.map((gw) => {
                    const gwZones = getGatewayZoneIds(gw);
                    const inThisZone = gwZones.includes(zoneModalTarget.id);
                    const inAllZones = zones.length > 0 && zones.every((z) => gwZones.includes(z.id));
                    return (
                      <div
                        key={gw.gateway_id}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono font-semibold text-slate-900">{gw.gateway_id}</div>
                          <div className="text-[11px] text-slate-500 truncate">
                            {gw.name} · Zones: {gw.assigned_zone_names?.join(', ') || gw.assigned_zone_name || 'Unassigned'}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {!inAllZones && (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => assignGatewayToAllZones(gw.gateway_id)}
                              className="px-2 py-1 text-[11px] font-medium border border-blue-200 text-blue-700 bg-blue-50 hover:bg-blue-100 disabled:opacity-50 rounded"
                            >
                              All Zones
                            </button>
                          )}
                          {inThisZone ? (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => removeGatewayFromZone(gw.gateway_id, zoneModalTarget)}
                              className="px-2.5 py-1 text-[11px] font-medium border border-red-200 text-red-700 hover:bg-red-50 disabled:opacity-50 rounded"
                            >
                              Remove
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => assignExistingGatewayToZone(gw.gateway_id, zoneModalTarget)}
                              className="px-2.5 py-1 text-[11px] font-medium bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-50 text-white rounded"
                            >
                              Assign to {zoneModalTarget.name}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <form onSubmit={createGatewayForZone} className="space-y-3 pt-2 border-t border-slate-200">
              <div className="text-xs font-semibold text-slate-700">
                Or Register a New Gateway in {zoneModalTarget.name}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Gateway ID / MAC *</label>
                  <input
                    required
                    value={newGwId}
                    onChange={(e) => setNewGwId(e.target.value)}
                    className="w-full text-xs font-mono border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Gateway Name *</label>
                  <input
                    required
                    value={newGwName}
                    onChange={(e) => setNewGwName(e.target.value)}
                    className="w-full text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Protocol</label>
                  <select
                    value={newGwProtocol}
                    onChange={(e) => setNewGwProtocol(e.target.value as GatewayProtocol)}
                    className="w-full text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                  >
                    <option value="HTTP_REST">GAO HTTP POST Push</option>
                    <option value="MQTT">MQTT Broker</option>
                    <option value="WEBSOCKET">WebSocket (/ws/ingest)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">
                    {newGwProtocol === 'MQTT' ? 'MQTT Broker URL' : 'Gateway Host / Label'}
                  </label>
                  {newGwProtocol === 'MQTT' ? (
                    <input
                      required
                      value={newGwMqttBroker}
                      onChange={(e) => setNewGwMqttBroker(e.target.value)}
                      className="w-full text-xs font-mono border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                    />
                  ) : (
                    <input
                      required
                      value={newGwIp}
                      onChange={(e) => setNewGwIp(e.target.value)}
                      className="w-full text-xs font-mono border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                    />
                  )}
                </div>
              </div>
              {newGwProtocol === 'MQTT' && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">MQTT Topic</label>
                  <input
                    required
                    value={newGwMqttTopic}
                    onChange={(e) => setNewGwMqttTopic(e.target.value)}
                    className="w-full text-xs font-mono border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-900"
                  />
                </div>
              )}
              <div className="flex items-center justify-between gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setZoneModalTarget(null);
                    setActivePage('gateways');
                  }}
                  className="text-xs text-blue-600 hover:underline"
                >
                  Open Full Gateway Management
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setZoneModalTarget(null)}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-100 text-slate-700 rounded-lg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingZoneGw}
                    className="px-3.5 py-1.5 text-xs font-medium bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-60 text-white rounded-lg"
                  >
                    {savingZoneGw ? 'Saving...' : `Create in ${zoneModalTarget.name}`}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Quick Register Live Asset & Bind Beacon Modal */}
      {showAssetModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <form
            onSubmit={handleQuickCreateAsset}
            className="bg-white border border-slate-200 rounded-xl shadow-lg max-w-md w-full p-6 space-y-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                Register Asset &amp; Bind BLE Beacon ({dataMode})
              </h3>
              <button
                type="button"
                onClick={() => setShowAssetModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Asset ID *</label>
                <input
                  required
                  value={assetIdInput}
                  onChange={(e) => setAssetIdInput(e.target.value)}
                  className="w-full text-sm font-mono border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Asset Type *</label>
                <select
                  value={assetTypeInput}
                  onChange={(e) => setAssetTypeInput(e.target.value)}
                  className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
                >
                  <option value="Material Cart">Material Cart</option>
                  <option value="Storage Tote">Storage Tote</option>
                  <option value="Pallet Jack">Pallet Jack</option>
                  <option value="Reusable Container">Reusable Container</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Asset Name *</label>
              <input
                required
                value={assetNameInput}
                onChange={(e) => setAssetNameInput(e.target.value)}
                placeholder="e.g. Receiving Trolley 01"
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Physical BLE Beacon MAC / ID
              </label>
              <input
                value={assetBeaconInput}
                onChange={(e) => setAssetBeaconInput(e.target.value)}
                placeholder="AC:23:3F:A1:22:33"
                className="w-full text-sm font-mono border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
              />
              {unassignedBeacons.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {unassignedBeacons.slice(0, 4).map((b) => (
                    <button
                      type="button"
                      key={b.beacon_id}
                      onClick={() => setAssetBeaconInput(b.beacon_id)}
                      className="px-2 py-0.5 text-[11px] font-mono rounded bg-slate-100 text-slate-700 hover:bg-blue-100"
                    >
                      Use {b.beacon_id}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAssetModal(false)}
                className="px-3.5 py-2 text-xs font-medium bg-slate-100 text-slate-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingAsset}
                className="px-4 py-2 text-xs font-medium bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-60 text-white rounded-lg"
              >
                {savingAsset ? 'Saving...' : 'Register Asset'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Raw BLE Tag Observation Modal */}
      {rawTagModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="bg-white border border-slate-200 rounded-xl shadow-lg max-w-xl w-full p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
              <div>
                <h3 className="text-sm font-bold text-slate-900 font-mono">
                  Tag {rawTagModal.tag_id} · Gateway {rawTagModal.gateway_id}
                </h3>
                <div className="text-xs text-slate-500">
                  RSSI {rawTagModal.rssi_dbm} dBm · Raw time: {rawTagModal.raw_timestamp}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRawTagModal(null)}
                className="p-1 text-slate-400 hover:text-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="bg-slate-950 border border-slate-800 text-emerald-300 p-3 rounded-lg text-[11px] font-mono overflow-auto max-h-80">
              {JSON.stringify(rawTagModal.raw_payload, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
