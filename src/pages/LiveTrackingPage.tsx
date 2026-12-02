import React, { useEffect, useState, useCallback } from 'react';
import { Router, Package, X, Plus, RefreshCw, Radio, Globe, Code2, AlertTriangle } from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type {
  Asset,
  Beacon,
  Gateway,
  GatewayApiEndpointStatus,
  GatewayProtocol,
  LiveObservedTag,
  Zone,
} from '../types/index.js';

interface AssetDetailPayload {
  asset: Asset & { expected_sequence?: string[] };
  movements: Array<{ id: number; from_zone_name: string | null; to_zone_name: string | null; transition_ts_utc: string; dwell_in_prev_sec: number; is_expected: number }>;
  anomalies: Array<{ anomaly_uid: string; anomaly_type: string; anomaly_score: number; severity: string; explanation: string; detection_ts_utc: string }>;
  eta: { predicted_dispatch_sec: number; interval_low_sec: number; interval_high_sec: number; delay_risk: string; sla_status: string; reason: string; is_data_insufficient?: boolean } | null;
  recentRssi: Array<{ gateway_id: string; ts_utc: string; rssi_dbm: number; accel_x: number | null; accel_y: number | null; accel_z: number | null }>;
}

export const LiveTrackingPage: React.FC = () => {
  const { dataMode, refreshTick, setActivePage, notify } = useApp();
  const [zones, setZones] = useState<Zone[]>([]);
  const [gateways, setGateways] = useState<Gateway[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [beacons, setBeacons] = useState<Beacon[]>([]);
  const [liveTags, setLiveTags] = useState<LiveObservedTag[]>([]);
  const [apiEndpoints, setApiEndpoints] = useState<GatewayApiEndpointStatus[]>([]);
  const [refreshingApi, setRefreshingApi] = useState(false);
  const [tagSearch, setTagSearch] = useState('');
  const [rawTagModal, setRawTagModal] = useState<LiveObservedTag | null>(null);
  const [selectedAsset, setSelectedAsset] = useState<AssetDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);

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

  const loadFloor = useCallback(async () => {
    try {
      const [zRes, gRes, aRes, bRes, sRes] = await Promise.all([
        apiFetch<{ zones: Zone[] }>('/api/zones'),
        apiFetch<{ gateways: Gateway[] }>('/api/gateways'),
        apiFetch<{ assets: Asset[] }>('/api/assets'),
        apiFetch<{ beacons: Beacon[] }>('/api/beacons'),
        apiFetch<{
          tags: LiveObservedTag[];
          endpoints: GatewayApiEndpointStatus[];
        }>('/api/live-tracking/stream?limit=300'),
      ]);
      setZones(zRes.zones);
      setGateways(gRes.gateways);
      setAssets(aRes.assets);
      setBeacons(bRes.beacons);
      setLiveTags(sRes.tags || []);
      setApiEndpoints(sRes.endpoints || []);
    } catch {
      // Transient fetch errors are retried automatically by apiFetch and next refreshTick
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    loadFloor();
  }, [dataMode, loadFloor]);

  useEffect(() => {
    if (refreshTick > 0) loadFloor();
  }, [refreshTick, loadFloor]);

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

  const openAssetInspector = async (assetId: string) => {
    const detail = await apiFetch<AssetDetailPayload>(`/api/assets/${assetId}`);
    setSelectedAsset(detail);
  };

  useEffect(() => {
    if (selectedAsset?.asset.asset_id && refreshTick > 0) {
      openAssetInspector(selectedAsset.asset.asset_id).catch(() => {});
    }
  }, [refreshTick]);

  const filteredAssets = assets.filter((a) => {
    if (filterAssetId && !`${a.asset_id} ${a.name}`.toLowerCase().includes(filterAssetId.toLowerCase())) return false;
    if (filterZone !== 'ALL' && a.current_zone_name !== filterZone) return false;
    if (alertsOnly && a.anomaly_status !== 'Anomaly' && a.anomaly_status !== 'Critical' && a.anomaly_status !== 'Warning') return false;
    return true;
  });

  const unassignedBeacons = beacons.filter((b) => !b.assigned_asset_id);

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
    'text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Live Tracking</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Estimated asset zones from BLE gateway signal strength ({dataMode} Mode · zone-level estimate, not GPS).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {dataMode === 'LIVE' && (
            <button
              onClick={() => openQuickAssetModal()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
            >
              <Plus className="w-3.5 h-3.5" /> Add Asset
            </button>
          )}
        </div>
      </div>

      {/* Unified LIVE Status & Quick Setup Bar */}
      {dataMode === 'LIVE' && (() => {
        const bleLatestEp = apiEndpoints.find((e) => e.endpoint_key === 'ble_latest');
        const bleLatestStatus = bleLatestEp?.status || 'NOT TESTED';
        const onlineGwCount = gateways.filter((g) => String(g.status).toUpperCase() === 'ONLINE').length;
        const unmappedGateways = gateways.filter((g) => getGatewayZoneIds(g).length === 0);
        const latestTagAgeSec = liveTags[0]?.data_freshness_sec ?? null;
        return (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-semibold text-slate-900 dark:text-slate-100">Gateway API:</span>
                <StatusLabel label={bleLatestStatus} />
                <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {onlineGwCount}/{gateways.length} Gateways Online
                </span>
                {latestTagAgeSec !== null && (
                  <span className="text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    · Last data {latestTagAgeSec}s ago
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={refreshingApi}
                  onClick={handleRefreshLiveApi}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshingApi ? 'animate-spin' : ''}`} />
                  {refreshingApi ? 'Syncing...' : 'Sync Now'}
                </button>
                <button
                  type="button"
                  onClick={() => setActivePage('gateway-api')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
                >
                  <Globe className="w-3.5 h-3.5" /> API Monitor
                </button>
              </div>
            </div>

            {bleLatestEp?.last_error && (
              <div className="text-red-700 dark:text-red-400">API Error: {bleLatestEp.last_error}</div>
            )}

            {/* 1-Click Inline Gateway-to-Zone Mapping */}
            {unmappedGateways.length > 0 && zones.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5" /> Assign unmapped gateway to a zone:
                </span>
                {unmappedGateways.map((gw) => (
                  <div key={gw.gateway_id} className="inline-flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1">
                    <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">{gw.gateway_id}</span>
                    <select
                      defaultValue=""
                      disabled={savingZoneGw}
                      onChange={(e) => {
                        const target = zones.find((z) => String(z.id) === e.target.value);
                        if (target) assignExistingGatewayToZone(gw.gateway_id, target);
                      }}
                      className="text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-1.5 py-0.5 text-slate-800 dark:text-slate-200"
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
                      className="px-2 py-0.5 text-[11px] font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded"
                    >
                      All Zones
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Quick-Bind BLE Tags when unlinked */}
            {unassignedBeacons.length > 0 && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-2">
                <span className="text-slate-600 dark:text-slate-400">
                  {assets.length === 0 ? 'Step 2 — Bind a BLE tag to track an asset:' : 'Unbound tags:'}
                </span>
                {unassignedBeacons.slice(0, 5).map((b) => (
                  <button
                    key={b.beacon_id}
                    onClick={() => openQuickAssetModal(b.beacon_id)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200 font-mono hover:bg-blue-100 dark:hover:bg-blue-900/50"
                  >
                    <Radio className="w-3 h-3" />
                    <span>{b.beacon_id}</span>
                    <span className="text-[10px] opacity-75">+ Bind</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {/* Simple 3-Control Filter Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex flex-wrap items-center gap-3">
        <input
          type="text"
          placeholder="Search asset ID or name..."
          value={filterAssetId}
          onChange={(e) => setFilterAssetId(e.target.value)}
          className={`${inputCls} flex-1 min-w-[200px]`}
        />
        <select value={filterZone} onChange={(e) => setFilterZone(e.target.value)} className={inputCls}>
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
          className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
            alertsOnly
              ? 'bg-red-50 dark:bg-red-950/60 border-red-300 dark:border-red-700 text-red-700 dark:text-red-300'
              : 'bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
          }`}
        >
          {alertsOnly ? 'Showing Alerts Only' : 'Alerts Only'}
        </button>
      </div>

      {/* Main Floor Map + Slide-over Inspector */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-start">
        <div className={`${selectedAsset ? 'xl:col-span-2' : 'xl:col-span-3'} bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs`}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Top-Down Warehouse Zone Schematic (Observed Gateway Telemetry)
            </h2>
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
              Showing {filteredAssets.length} of {assets.length} assets
            </span>
          </div>

          {loading ? (
            <div className="h-[420px] bg-slate-50 dark:bg-slate-800/50 rounded-lg animate-pulse" />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 min-h-[380px]">
              {zones.map((zone) => {
                const zoneGateways = gateways.filter((g) => getGatewayZoneIds(g).includes(zone.id));
                const zoneAssets = filteredAssets.filter((a) => a.current_zone_id === zone.id);
                return (
                  <div
                    key={zone.id}
                    className="border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/70 dark:bg-slate-950/60 p-4 flex flex-col justify-between min-h-[360px]"
                  >
                    <div>
                      <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 dark:border-slate-800 gap-2">
                        <div>
                          <div className="text-xs font-mono text-slate-500 dark:text-slate-400">{zone.zone_code}</div>
                          <div className="text-base font-bold text-slate-900 dark:text-slate-100">{zone.name}</div>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => openZoneGatewayModal(zone)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md"
                            title={`Manage gateways in ${zone.name}`}
                          >
                            <Plus className="w-3 h-3" /> Gateways
                          </button>
                          <div className="text-right">
                            <div className="text-lg font-mono font-bold tabular-nums text-blue-700 dark:text-blue-400">{zoneAssets.length}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">Assets</div>
                          </div>
                        </div>
                      </div>

                      <div className="mt-3 space-y-1.5">
                        {zoneGateways.length === 0 ? (
                          <div className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2">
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
                                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-2 text-xs space-y-1"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="inline-flex items-center gap-1.5 font-mono text-slate-800 dark:text-slate-200 truncate">
                                    <Router className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                                    {gw.gateway_id}
                                  </span>
                                  <StatusLabel label={gw.status} />
                                </div>
                                {!isOnline && (
                                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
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
                                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium border border-slate-200 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300"
                                        title="Reconnect / Listen"
                                      >
                                        <RefreshCw className="w-2.5 h-2.5" /> Connect
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setActivePage('gateways')}
                                        className="px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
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
                          <div className="py-10 text-center text-xs text-slate-400 dark:text-slate-500 border border-dashed border-slate-200 dark:border-slate-800 rounded-lg">
                            No assets currently estimated in {zone.name}
                          </div>
                        ) : (
                          zoneAssets.map((asset) => {
                            const isSelected = selectedAsset?.asset.asset_id === asset.asset_id;
                            const isAlert = asset.anomaly_status === 'Anomaly' || asset.anomaly_status === 'Critical';
                            return (
                              <button
                                key={asset.asset_id}
                                onClick={() => openAssetInspector(asset.asset_id)}
                                className={`w-full text-left p-3 rounded-xl border transition-all ${
                                  isSelected
                                    ? 'bg-blue-50 dark:bg-blue-950/50 border-blue-500 shadow-xs'
                                    : isAlert
                                    ? 'bg-white dark:bg-slate-900 border-red-300 dark:border-red-800 hover:border-red-400'
                                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-600'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="inline-flex items-center gap-2 font-mono text-xs font-bold text-slate-900 dark:text-slate-100">
                                    <Package className={`w-4 h-4 ${isAlert ? 'text-red-600 dark:text-red-400' : 'text-blue-600 dark:text-blue-400'}`} />
                                    {asset.asset_id}
                                  </span>
                                  <StatusLabel label={asset.anomaly_status} />
                                </div>
                                <div className="mt-1 text-xs text-slate-600 dark:text-slate-400 truncate">
                                  {asset.name} · {asset.beacon_id || 'No Beacon'}
                                </div>
                                <div className="mt-2 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                  <span>Conf: {Math.round(asset.zone_confidence * 100)}%</span>
                                  <span>RSSI: {asset.last_rssi ?? '—'} dBm</span>
                                  <span>{formatRelativeAge(asset.last_seen_utc)}</span>
                                </div>
                                {asset.uncertainty_reason && (
                                  <div className="mt-1.5 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 rounded px-2 py-1">
                                    Uncertainty: {asset.uncertainty_reason}
                                  </div>
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>

                    <div className="mt-4 pt-2 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 flex justify-between font-mono tabular-nums">
                      <span>Expected dwell: {formatDuration(zone.expected_dwell_sec)}</span>
                      <span>Max: {formatDuration(zone.max_dwell_sec)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {filteredAssets.some((a) => !a.current_zone_id) && (
            <div className="mt-4 p-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50 dark:bg-slate-950/60">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                Assets Without Confirmed Zone Estimate (Insufficient / Unobserved Telemetry)
              </div>
              <div className="flex flex-wrap gap-2">
                {filteredAssets
                  .filter((a) => !a.current_zone_id)
                  .map((a) => (
                    <button
                      key={a.asset_id}
                      onClick={() => openAssetInspector(a.asset_id)}
                      className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs font-mono text-slate-800 dark:text-slate-200 hover:border-blue-400"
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
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-4">
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <div className="text-xs font-mono text-blue-700 dark:text-blue-400 font-semibold">{selectedAsset.asset.asset_id}</div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">{selectedAsset.asset.name}</h3>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {selectedAsset.asset.asset_type} · Beacon {selectedAsset.asset.beacon_id || 'None'}
                </div>
              </div>
              <button
                onClick={() => setSelectedAsset(null)}
                className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 rounded-lg"
                aria-label="Close inspector"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                <div className="text-slate-500 dark:text-slate-400">Estimated Zone</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {selectedAsset.asset.current_zone_name || 'Unconfirmed'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                <div className="text-slate-500 dark:text-slate-400">Previous Zone</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {selectedAsset.asset.previous_zone_name || 'None'}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                <div className="text-slate-500 dark:text-slate-400">Current Dwell</div>
                <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {formatDuration(selectedAsset.asset.dwell_sec)}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                <div className="text-slate-500 dark:text-slate-400">Anomaly Score</div>
                <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                  {selectedAsset.asset.anomaly_score} / 100
                </div>
              </div>
            </div>

            {selectedAsset.eta && (
              <div className="p-3 border border-slate-200 dark:border-slate-800 rounded-lg space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">Predicted Dispatch ETA</span>
                  <StatusLabel label={selectedAsset.eta.delay_risk} />
                </div>
                <div className="font-mono text-sm font-bold text-blue-700 dark:text-blue-400">
                  {selectedAsset.eta.is_data_insufficient || selectedAsset.eta.predicted_dispatch_sec < 0
                    ? 'Data Insufficient'
                    : selectedAsset.eta.predicted_dispatch_sec === 0
                    ? 'At Dispatch'
                    : `${formatDuration(selectedAsset.eta.predicted_dispatch_sec)} (${formatDuration(selectedAsset.eta.interval_low_sec)}–${formatDuration(selectedAsset.eta.interval_high_sec)})`}
                </div>
                <p className="text-slate-600 dark:text-slate-300">{selectedAsset.eta.reason}</p>
              </div>
            )}

            {selectedAsset.asset.zone_probabilities && Object.keys(selectedAsset.asset.zone_probabilities).length > 0 && (
              <div>
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">Zone Signal Probabilities</div>
                <div className="space-y-1">
                  {Object.entries(selectedAsset.asset.zone_probabilities).map(([zName, prob]) => (
                    <div key={zName} className="flex items-center justify-between text-xs">
                      <span className="text-slate-700 dark:text-slate-300">{zName}</span>
                      <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">{Math.round(Number(prob) * 100)}%</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">Recent Movement Trail</div>
              {selectedAsset.movements.length === 0 ? (
                <div className="text-xs text-slate-400 dark:text-slate-500">No transitions recorded yet.</div>
              ) : (
                <div className="space-y-1.5 max-h-36 overflow-y-auto">
                  {selectedAsset.movements.slice(0, 6).map((m) => (
                    <div key={m.id} className="flex items-center justify-between text-xs py-1 border-b border-slate-100 dark:border-slate-800">
                      <span className="text-slate-800 dark:text-slate-200">
                        {m.from_zone_name || 'Start'} → {m.to_zone_name || 'Unknown'}
                      </span>
                      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {formatLocalTime(m.transition_ts_utc)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">Recent RSSI &amp; IMU Samples</div>
              <div className="space-y-1 max-h-32 overflow-y-auto font-mono text-[11px]">
                {selectedAsset.recentRssi.slice(0, 6).map((r, i) => (
                  <div key={i} className="flex items-center justify-between text-slate-600 dark:text-slate-400">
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
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Live BLE Tag Stream (BLE Latest API)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Latest normalized BLE observations from physical gateways. Estimated zone is shown only when the reporting gateway is mapped to a zone and online.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  placeholder="Filter tag ID, gateway, zone..."
                  value={tagSearch}
                  onChange={(e) => setTagSearch(e.target.value)}
                  className="text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {matchingTags.length} tags
                </span>
              </div>
            </div>

            {matchingTags.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No live BLE tag observations available. Click &quot;Refresh BLE Latest&quot; or verify API connectivity in Gateway API Monitor.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[420px]">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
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
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {matchingTags.slice(0, 300).map((t) => (
                      <tr key={`${t.tag_id}-${t.gateway_id}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">
                          <div>{t.tag_id}</div>
                          {(t.temp_c !== null || t.battery_pct !== null) && (
                            <div className="text-[10px] font-normal text-slate-500 dark:text-slate-400">
                              {t.battery_pct !== null ? `Bat ${t.battery_pct}%` : ''}
                              {t.battery_pct !== null && t.temp_c !== null ? ' · ' : ''}
                              {t.temp_c !== null ? `${t.temp_c}°C` : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-800 dark:text-slate-200">{t.gateway_id}</td>
                        <td className="py-2 px-3">
                          <StatusLabel label={t.gateway_status} />
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                          {t.rssi_dbm} dBm
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap" title={`Raw: ${t.raw_timestamp}`}>
                          {formatLocalTime(t.timestamp)}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                          {formatRelativeAge(t.timestamp)}
                        </td>
                        <td className="py-2 px-3">
                          {t.estimated_zone ? (
                            <span className="font-medium text-emerald-700 dark:text-emerald-400">{t.estimated_zone}</span>
                          ) : (
                            <StatusLabel label={t.zone_estimation_status} />
                          )}
                        </td>
                        <td className="py-2 px-3">
                          {t.bound_asset_id ? (
                            <button
                              type="button"
                              onClick={() => openAssetInspector(t.bound_asset_id!)}
                              className="font-mono font-semibold text-blue-700 dark:text-blue-400 hover:underline"
                            >
                              {t.bound_asset_id}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openQuickAssetModal(t.tag_id)}
                              className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              + Bind Asset
                            </button>
                          )}
                        </td>
                        <td className="py-2 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => setRawTagModal(t)}
                            className="p-1 text-slate-500 dark:text-slate-400 hover:text-blue-700 dark:hover:text-blue-400"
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
          </div>
        );
      })()}

      {/* Assign / Add Gateway to Zone Modal */}
      {zoneModalTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4 overflow-y-auto">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Assign BLE Gateway to {zoneModalTarget.zone_code} ({zoneModalTarget.name})
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Link an existing gateway or register a new GAO BLE gateway for {zoneModalTarget.name}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setZoneModalTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {gateways.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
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
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">{gw.gateway_id}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {gw.name} · Zones: {gw.assigned_zone_names?.join(', ') || gw.assigned_zone_name || 'Unassigned'}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {!inAllZones && (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => assignGatewayToAllZones(gw.gateway_id)}
                              className="px-2 py-1 text-[11px] font-medium border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900/60 disabled:opacity-50 rounded"
                            >
                              All Zones
                            </button>
                          )}
                          {inThisZone ? (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => removeGatewayFromZone(gw.gateway_id, zoneModalTarget)}
                              className="px-2.5 py-1 text-[11px] font-medium border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 rounded"
                            >
                              Remove
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={savingZoneGw}
                              onClick={() => assignExistingGatewayToZone(gw.gateway_id, zoneModalTarget)}
                              className="px-2.5 py-1 text-[11px] font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded"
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

            <form onSubmit={createGatewayForZone} className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                Or Register a New Gateway in {zoneModalTarget.name}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Gateway ID / MAC *</label>
                  <input
                    required
                    value={newGwId}
                    onChange={(e) => setNewGwId(e.target.value)}
                    className="w-full text-xs font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Gateway Name *</label>
                  <input
                    required
                    value={newGwName}
                    onChange={(e) => setNewGwName(e.target.value)}
                    className="w-full text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Protocol</label>
                  <select
                    value={newGwProtocol}
                    onChange={(e) => setNewGwProtocol(e.target.value as GatewayProtocol)}
                    className="w-full text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="HTTP_REST">GAO HTTP POST Push</option>
                    <option value="MQTT">MQTT Broker</option>
                    <option value="WEBSOCKET">WebSocket (/ws/ingest)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    {newGwProtocol === 'MQTT' ? 'MQTT Broker URL' : 'Gateway Host / Label'}
                  </label>
                  {newGwProtocol === 'MQTT' ? (
                    <input
                      required
                      value={newGwMqttBroker}
                      onChange={(e) => setNewGwMqttBroker(e.target.value)}
                      className="w-full text-xs font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  ) : (
                    <input
                      required
                      value={newGwIp}
                      onChange={(e) => setNewGwIp(e.target.value)}
                      className="w-full text-xs font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  )}
                </div>
              </div>
              {newGwProtocol === 'MQTT' && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">MQTT Topic</label>
                  <input
                    required
                    value={newGwMqttTopic}
                    onChange={(e) => setNewGwMqttTopic(e.target.value)}
                    className="w-full text-xs font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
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
                  className="text-xs text-blue-600 dark:text-blue-400 hover:underline"
                >
                  Open Full Gateway Management
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setZoneModalTarget(null)}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingZoneGw}
                    className="px-3.5 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-lg"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <form
            onSubmit={handleQuickCreateAsset}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Register Asset &amp; Bind BLE Beacon ({dataMode})
              </h3>
              <button
                type="button"
                onClick={() => setShowAssetModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset ID *</label>
                <input
                  required
                  value={assetIdInput}
                  onChange={(e) => setAssetIdInput(e.target.value)}
                  className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset Type *</label>
                <select
                  value={assetTypeInput}
                  onChange={(e) => setAssetTypeInput(e.target.value)}
                  className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                >
                  <option value="Material Cart">Material Cart</option>
                  <option value="Storage Tote">Storage Tote</option>
                  <option value="Pallet Jack">Pallet Jack</option>
                  <option value="Reusable Container">Reusable Container</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset Name *</label>
              <input
                required
                value={assetNameInput}
                onChange={(e) => setAssetNameInput(e.target.value)}
                placeholder="e.g. Receiving Trolley 01"
                className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Physical BLE Beacon MAC / ID
              </label>
              <input
                value={assetBeaconInput}
                onChange={(e) => setAssetBeaconInput(e.target.value)}
                placeholder="AC:23:3F:A1:22:33"
                className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              {unassignedBeacons.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {unassignedBeacons.slice(0, 4).map((b) => (
                    <button
                      type="button"
                      key={b.beacon_id}
                      onClick={() => setAssetBeaconInput(b.beacon_id)}
                      className="px-2 py-0.5 text-[11px] font-mono rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-blue-100 dark:hover:bg-blue-900/50"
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
                className="px-3.5 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingAsset}
                className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-lg"
              >
                {savingAsset ? 'Saving...' : 'Register Asset'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Raw BLE Tag Observation Modal */}
      {rawTagModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-xl w-full p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 font-mono">
                  Tag {rawTagModal.tag_id} · Gateway {rawTagModal.gateway_id}
                </h3>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  RSSI {rawTagModal.rssi_dbm} dBm · Raw time: {rawTagModal.raw_timestamp}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRawTagModal(null)}
                className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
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
