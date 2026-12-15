import React, { useEffect, useState, useCallback } from 'react';
import {
  Plus,
  Plug,
  Unplug,
  Activity,
  Eye,
  Trash2,
  X,
  Radio,
  Copy,
  Check,
  Send,
  ChevronDown,
  ChevronUp,
  Pencil,
  RefreshCw,
  HeartPulse,
} from 'lucide-react';
import { apiFetch, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel, StatusLabel } from '../components/StatusBadge.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import {
  BLE_SIGNAL_DBM,
  GATEWAY_HEARTBEAT_MIN_SEC,
  GATEWAY_HEARTBEAT_MULTIPLIER,
  GATEWAY_RSSI_MARGIN_DB,
  ZONE_SIGNAL_WINDOW_SEC,
  ZONE_TRANSITION_CONFIDENCE,
  classifyBleSignal,
} from '../lib/telemetryThresholds.js';
import type { Gateway, GatewayConnectionLog, GatewayProtocol, Zone } from '../types/index.js';

type HardwarePreset = 'gao_http' | 'gao_mqtt' | 'gao_ws' | 'custom';

export const GatewaysPage: React.FC = () => {
  const { dataMode, refreshTick, notify, confirmAction, user, systemStatus, setActivePage } = useApp();
  const connectivity = systemStatus?.data_mode === dataMode ? systemStatus : null;
  const offlineThresholds = new Map(connectivity?.gateways.map((gateway) => [gateway.gateway_id, gateway.offline_threshold_sec]));
  const canManageGateways = hasPermission(user, 'write:gateways');
  const [showModal, setShowModal] = useState(false);
  const [editingGatewayId, setEditingGatewayId] = useState<string | null>(null);
  const [preset, setPreset] = useState<HardwarePreset>('gao_http');
  const [showGaoGuide, setShowGaoGuide] = useState(false);
  const [gaoTab, setGaoTab] = useState<'http' | 'mqtt' | 'ws'>('http');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [detailGw, setDetailGw] = useState<{
    gateway: Gateway;
    recentObservations: Array<Record<string, unknown>>;
    detectedBeacons: Array<Record<string, unknown>>;
    connectionLogs: GatewayConnectionLog[];
  } | null>(null);

  // Add / Edit gateway form state
  const [gwId, setGwId] = useState('');
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [ip, setIp] = useState('');
  const [protocol, setProtocol] = useState<GatewayProtocol>('HTTP_REST');
  const [port, setPort] = useState(443);
  const [authType, setAuthType] = useState<'none' | 'basic' | 'bearer' | 'api_key'>('none');
  const [credentials, setCredentials] = useState('');
  const [mqttBroker, setMqttBroker] = useState('mqtt://broker.hivemq.com:1883');
  const [mqttTopic, setMqttTopic] = useState('gateway/+/up');
  const [httpEndpoint, setHttpEndpoint] = useState('');
  const [assignedZoneIds, setAssignedZoneIds] = useState<number[]>([]);
  const [timeoutMs, setTimeoutMs] = useState(5000);
  const [heartbeatMs, setHeartbeatMs] = useState(15000);
  const [autoReconnect, setAutoReconnect] = useState(true);

  // Diagnostic packet tester (tagged is_test_packet = 1 on backend)
  const [testTargetGw, setTestTargetGw] = useState('GW-GAO-01');
  const [testPayloadText, setTestPayloadText] = useState(() =>
    JSON.stringify(
      {
        gateway_mac: 'C8:2E:18:00:11:22',
        timestamp: Math.floor(Date.now() / 1000),
        data: [
          { mac: 'AC:23:3F:A1:22:33', rssi: -61, battery: 92, temp: 22.1, type: 'iBeacon' },
          { mac: 'AC:23:3F:A1:22:44', rssi: -68, vbatt: 2940, type: 'Eddystone' },
        ],
      },
      null,
      2
    )
  );
  const [sendingTestPacket, setSendingTestPacket] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-host';
  const wsOrigin =
    typeof window !== 'undefined'
      ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`
      : 'wss://your-host';

  const fetchGatewaysAndZones = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const [gRes, zRes] = await Promise.all([
      apiFetch<{ gateways: Gateway[] }>('/api/gateways', { modeOverride: mode }),
      apiFetch<{ zones: Zone[] }>('/api/zones', { modeOverride: mode }),
    ]);
    return {
      gateways: Array.isArray(gRes?.gateways) ? gRes.gateways : [],
      zones: Array.isArray(zRes?.zones) ? zRes.zones : [],
    };
  }, []);

  const {
    data: gwBundle,
    loading,
    refreshing,
    error,
    reload: load,
  } = useModeData(fetchGatewaysAndZones, {
    dataMode,
    refreshTick,
  });

  const gateways = gwBundle?.gateways ?? [];
  const zones = gwBundle?.zones ?? [];

  useEffect(() => {
    setDetailGw(null);
  }, [dataMode]);

  useEffect(() => {
    if (gateways.length > 0 && testTargetGw === 'GW-GAO-01') {
      const exists = gateways.some((g) => g.gateway_id === 'GW-GAO-01');
      if (!exists) {
        setTestTargetGw(gateways[0].gateway_id);
      }
    }
  }, [gateways, testTargetGw]);

  useEffect(() => {
    if (detailGw?.gateway.gateway_id && refreshTick > 0) {
      let cancelled = false;
      apiFetch<{
        gateway: Gateway;
        recentObservations: Array<Record<string, unknown>>;
        detectedBeacons: Array<Record<string, unknown>>;
        connectionLogs: GatewayConnectionLog[];
      }>(`/api/gateways/${detailGw.gateway.gateway_id}/details`, { modeOverride: dataMode })
        .then((res) => {
          if (!cancelled) setDetailGw(res);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
  }, [refreshTick, dataMode, detailGw?.gateway.gateway_id]);

  const applyPreset = (next: HardwarePreset) => {
    setPreset(next);
    if (next === 'gao_http') {
      setGwId((prev) => prev || 'GW-GAO-01');
      setName((prev) => prev || 'GAO BLE Gateway — Receiving');
      setLocation((prev) => prev || 'Receiving Dock Bay 1');
      setIp('gao-http-push');
      setProtocol('HTTP_REST');
      setPort(443);
      setHttpEndpoint('');
      setAuthType('none');
      setAutoReconnect(true);
    } else if (next === 'gao_mqtt') {
      setGwId((prev) => prev || 'GW-GAO-MQTT-01');
      setName((prev) => prev || 'GAO BLE Gateway (MQTT)');
      setLocation((prev) => prev || 'Storage Aisle A');
      setIp('broker.hivemq.com');
      setProtocol('MQTT');
      setPort(1883);
      setMqttBroker('mqtt://broker.hivemq.com:1883');
      setMqttTopic('gateway/+/up');
      setAuthType('none');
      setAutoReconnect(true);
    } else if (next === 'gao_ws') {
      setGwId((prev) => prev || 'GW-GAO-WS-01');
      setName((prev) => prev || 'GAO BLE Gateway (WebSocket)');
      setLocation((prev) => prev || 'Dispatch Staging');
      setIp('gao-ws-stream');
      setProtocol('WEBSOCKET');
      setPort(443);
      setHttpEndpoint('');
      setAuthType('none');
      setAutoReconnect(true);
    } else {
      setGwId('');
      setName('');
      setLocation('');
      setIp('');
      setProtocol('MQTT');
      setPort(1883);
      setMqttBroker('mqtt://192.168.1.50:1883');
      setMqttTopic('ble/gateways/+/observations');
      setHttpEndpoint('');
      setAutoReconnect(true);
    }
  };

  const getNextAvailableId = (basePrefix: string) => {
    const existingIds = new Set(gateways.map((g) => g.gateway_id.toUpperCase()));
    for (let i = 1; i <= 99; i += 1) {
      const candidate = `${basePrefix}${String(i).padStart(2, '0')}`;
      if (!existingIds.has(candidate.toUpperCase())) return candidate;
    }
    return `${basePrefix}${Date.now().toString().slice(-4)}`;
  };

  const openPresetModal = (initialPreset: HardwarePreset, targetZone?: Zone) => {
    setEditingGatewayId(null);
    setGwId('');
    setName('');
    setLocation('');
    setCredentials('');
    const gwHasZone = (g: Gateway, zoneId: number) =>
      g.assigned_zone_ids ? g.assigned_zone_ids.includes(zoneId) : g.assigned_zone_id === zoneId;
    const uncoveredZone = zones.find((z) => !gateways.some((g) => gwHasZone(g, z.id)));
    const chosenZone = targetZone || uncoveredZone || zones[0];
    setAssignedZoneIds(chosenZone ? [chosenZone.id] : []);
    applyPreset(initialPreset);
    if (targetZone) {
      const slug = targetZone.name.toUpperCase().replace(/[^A-Z0-9]+/g, '-');
      const preferred = `GW-GAO-${slug}`;
      const exists = gateways.some((g) => g.gateway_id.toUpperCase() === preferred.toUpperCase());
      setGwId(exists ? getNextAvailableId(`GW-GAO-${slug}-`) : preferred);
      setName(`GAO BLE Gateway — ${targetZone.name}`);
      setLocation(`${targetZone.zone_code} (${targetZone.name})`);
    } else if (initialPreset === 'gao_http') {
      setGwId(getNextAvailableId('GW-GAO-'));
      if (chosenZone) {
        setName(`GAO BLE Gateway — ${chosenZone.name}`);
        setLocation(`${chosenZone.zone_code} (${chosenZone.name})`);
      }
    } else if (initialPreset === 'gao_mqtt') {
      setGwId(getNextAvailableId('GW-GAO-MQTT-'));
    } else if (initialPreset === 'gao_ws') {
      setGwId(getNextAvailableId('GW-GAO-WS-'));
    }
    setShowModal(true);
  };

  const openEditModal = (gw: Gateway) => {
    setEditingGatewayId(gw.gateway_id);
    setPreset('custom');
    setGwId(gw.gateway_id);
    setName(gw.name);
    setLocation(gw.location || '');
    setIp(gw.ip_address);
    setProtocol(gw.protocol);
    setPort(gw.port);
    setAuthType(gw.auth_type);
    setCredentials(''); // Never prefill stored secrets in UI
    setMqttBroker(gw.mqtt_broker || '');
    setMqttTopic(gw.mqtt_topic || '');
    setHttpEndpoint(gw.http_endpoint || '');
    setAssignedZoneIds(
      gw.assigned_zone_ids && gw.assigned_zone_ids.length > 0
        ? gw.assigned_zone_ids
        : gw.assigned_zone_id
        ? [gw.assigned_zone_id]
        : []
    );
    setTimeoutMs(gw.timeout_ms || 5000);
    setHeartbeatMs(gw.heartbeat_interval_ms || 15000);
    setAutoReconnect(gw.auto_reconnect !== 0);
    setShowModal(true);
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
      notify('success', 'Copied to clipboard');
    } catch {
      notify('error', 'Clipboard copy unavailable');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const bodyPayload: Record<string, unknown> = {
        name,
        location,
        ip_address: ip,
        protocol,
        port,
        auth_type: authType,
        mqtt_broker: protocol === 'MQTT' ? mqttBroker : null,
        mqtt_topic: protocol === 'MQTT' ? mqttTopic : null,
        http_endpoint: protocol === 'HTTP_REST' || protocol === 'WEBSOCKET' ? httpEndpoint || null : null,
        assigned_zone_ids: assignedZoneIds,
        timeout_ms: timeoutMs,
        heartbeat_interval_ms: heartbeatMs,
        auto_reconnect: autoReconnect,
      };
      if (credentials.trim()) {
        bodyPayload.credentials = credentials.trim();
      }

      if (editingGatewayId) {
        await apiFetch(`/api/gateways/${editingGatewayId}`, {
          method: 'PUT',
          body: JSON.stringify(bodyPayload),
        });
        notify('success', `Gateway ${editingGatewayId} configuration updated.`);
      } else {
        await apiFetch('/api/gateways', {
          method: 'POST',
          body: JSON.stringify({
            ...bodyPayload,
            gateway_id: gwId,
            firmware_version: preset.startsWith('gao_') ? 'gao-ble-v1' : null,
          }),
        });
        setTestTargetGw(gwId.trim());
        notify(
          'success',
          dataMode === 'LIVE'
            ? `Gateway ${gwId} saved with status UNKNOWN until verified via Test / Connect or live hardware packet.`
            : `Gateway ${gwId} saved (status: Offline until connected)`
        );
      }

      setShowModal(false);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save gateway');
    }
  };

  const testConn = async (gatewayId: string) => {
    try {
      const res = await apiFetch<{ ok: boolean; status?: string; latencyMs?: number; message: string }>(
        `/api/gateways/${gatewayId}/test`,
        { method: 'POST' }
      );
      notify(res.ok ? 'success' : 'warning', res.message);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Connection test failed');
    }
  };

  const testHeartbeat = async (gatewayId: string) => {
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>(`/api/gateways/${gatewayId}/test-heartbeat`, {
        method: 'POST',
      });
      notify(res.ok ? 'success' : 'warning', res.message);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Heartbeat check failed');
    }
  };

  const connectGw = async (gatewayId: string) => {
    try {
      const res = await apiFetch<{ status: string; message: string }>(`/api/gateways/${gatewayId}/connect`, {
        method: 'POST',
      });
      notify(res.status.toUpperCase() === 'ONLINE' ? 'success' : 'info', res.message);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Connect failed');
    }
  };

  const reconnectGw = async (gatewayId: string) => {
    try {
      const res = await apiFetch<{ status: string; message: string }>(`/api/gateways/${gatewayId}/reconnect`, {
        method: 'POST',
      });
      notify(res.status.toUpperCase() === 'ONLINE' ? 'success' : 'info', res.message);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Reconnect failed');
    }
  };

  const disconnectGw = async (gatewayId: string) => {
    await apiFetch(`/api/gateways/${gatewayId}/disconnect`, { method: 'POST' });
    notify('info', `Gateway ${gatewayId} disconnected`);
    load();
  };

  const inspectGw = async (gatewayId: string) => {
    const res = await apiFetch<{
      gateway: Gateway;
      recentObservations: Array<Record<string, unknown>>;
      detectedBeacons: Array<Record<string, unknown>>;
      connectionLogs: GatewayConnectionLog[];
    }>(`/api/gateways/${gatewayId}/details`);
    setDetailGw(res);
  };

  const removeGw = (gatewayId: string) => {
    confirmAction({
      title: `Remove Gateway ${gatewayId}?`,
      message: `This removes ${gatewayId} and its connection logs from the ${dataMode} registry.`,
      confirmLabel: 'Remove',
      variant: 'danger',
      onConfirm: async () => {
        await apiFetch(`/api/gateways/${gatewayId}`, { method: 'DELETE' });
        if (detailGw?.gateway.gateway_id === gatewayId) setDetailGw(null);
        notify('success', `Removed gateway ${gatewayId}`);
        load();
      },
    });
  };

  const sendGaoTestPacket = async () => {
    setSendingTestPacket(true);
    try {
      const parsed = JSON.parse(testPayloadText);
      const res = await apiFetch<{
        ok: boolean;
        is_test_packet: boolean;
        accepted: number;
        gateway_ids: string[];
      }>('/api/gateways/gao/test-packet', {
        method: 'POST',
        body: JSON.stringify({
          gatewayId: testTargetGw,
          payload: parsed,
        }),
      });
      notify(
        'success',
        `Diagnostic TEST PACKET verified (${res.accepted} obs tagged is_test_packet=1). Physical gateway status remains unchanged until real hardware connects.`
      );
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Invalid GAO JSON payload or ingestion error');
    } finally {
      setSendingTestPacket(false);
    }
  };

  const targetPushUrl = `${origin}/api/live/gao/ingest/${encodeURIComponent(testTargetGw || 'GW-GAO-01')}`;
  const genericPushUrl = `${origin}/api/live/gao/ingest`;
  const heartbeatUrl = `${origin}/api/live/gao/heartbeat/${encodeURIComponent(testTargetGw || 'GW-GAO-01')}`;

  const onlineCount = gateways.filter((g) => String(g.status).toUpperCase() === 'ONLINE').length;
  const offlineOrErrCount = gateways.length - onlineCount;

  const formatSignalQuality = (rssi: number | null | undefined) => {
    if (rssi === null || rssi === undefined) return '—';
    const label = classifyBleSignal(rssi);
    return `${rssi} dBm (${label})`;
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Physical Gateways</h1>
          <p className="text-sm text-slate-500">
            Assign gateways to zones and manage hardware connections · {onlineCount} Online · {offlineOrErrCount} Offline/Unverified ({dataMode})
            {refreshing && <span className="ml-2 text-xs text-slate-400">Refreshing…</span>}
          </p>
        </div>
        {canManageGateways ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => openPresetModal('gao_http')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#09415B] bg-[#EBF6FB] border border-[#B6DFEF] hover:bg-[#DCF0F9] rounded-lg"
            >
              <Radio className="w-3.5 h-3.5" /> Connect GAO Gateway
            </button>
            <button
              onClick={() => openPresetModal('custom')}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg"
            >
              <Plus className="w-3.5 h-3.5" /> Add Gateway
            </button>
          </div>
        ) : (
          <span className="text-xs text-slate-500 bg-slate-100 border border-slate-200 px-2.5 py-1.5 rounded-lg">
            Read-only view ({user?.role_name || 'Viewer'} role)
          </span>
        )}
      </div>

      <section aria-labelledby="gateway-thresholds" className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="gateway-thresholds" className="text-sm font-semibold text-slate-900 dark:text-slate-100">Gateway detection thresholds</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">Active connectivity, freshness, RSSI quality, and zone-localization cutoffs applied to incoming BLE telemetry.</p>
          </div>
          <button
            type="button"
            onClick={() => setActivePage('settings')}
            className="inline-flex items-center gap-1 rounded-lg border border-[#B6DFEF] bg-[#EBF6FB] px-2.5 py-1.5 text-xs font-semibold text-[#09415B] hover:bg-[#DCF0F9] focus-visible:outline-2 focus-visible:outline-[#0D597C]"
          >
            Configure Timeouts
          </button>
        </div>
        <div className="mt-3 grid gap-3 text-xs sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800">
            <div className="font-semibold text-slate-900 dark:text-slate-100">BLE data freshness</div>
            <div className="my-1 text-lg font-bold font-mono tabular-nums text-[#0D597C]">{connectivity ? `≤ ${connectivity.stale_threshold_sec}s` : '≤ 30s'}</div>
            <p className="text-slate-600 dark:text-slate-300">In Live mode, both the observation and receipt times must be recent. A connected gateway with stale or missing data is Degraded.</p>
          </div>
          <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Offline timeout floor</div>
            <div className="my-1 text-lg font-bold font-mono tabular-nums text-[#0D597C]">{connectivity ? `${connectivity.gateway_offline_sec}s` : '45s'}</div>
            <p className="text-slate-600 dark:text-slate-300">Live gateways time out after the larger of this setting or {GATEWAY_HEARTBEAT_MULTIPLIER}× the heartbeat interval (rounded to seconds, minimum {GATEWAY_HEARTBEAT_MIN_SEC}s when configured).</p>
          </div>
          <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800">
            <div className="font-semibold text-slate-900 dark:text-slate-100">BLE signal strength (RSSI)</div>
            <div className="my-1 text-lg font-bold font-mono tabular-nums text-[#0D597C]">≥ {BLE_SIGNAL_DBM.strong} dBm</div>
            <div className="mb-1.5 flex flex-wrap gap-1 text-[10px] font-mono">
              <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800">Strong ≥ {BLE_SIGNAL_DBM.strong}</span>
              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-900">Mod {BLE_SIGNAL_DBM.moderate}..{BLE_SIGNAL_DBM.strong - 1}</span>
              <span className="rounded bg-red-100 px-1.5 py-0.5 text-red-800">Weak &lt; {BLE_SIGNAL_DBM.moderate}</span>
            </div>
            <p className="text-slate-600 dark:text-slate-300">Signal quality tiers in dBm across physical receivers.</p>
          </div>
          <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800">
            <div className="font-semibold text-slate-900 dark:text-slate-100">Zone tracking &amp; ambiguity</div>
            <div className="my-1 text-lg font-bold font-mono tabular-nums text-[#0D597C]">{ZONE_SIGNAL_WINDOW_SEC}s window</div>
            <p className="text-slate-600 dark:text-slate-300">Zone changes require ≥ {Math.round(ZONE_TRANSITION_CONFIDENCE * 100)}% confidence. A gap below {GATEWAY_RSSI_MARGIN_DB} dB between the top two gateway signals flags ambiguity.</p>
          </div>
        </div>
        {dataMode === 'DEMO' && <p className="mt-3 text-xs text-slate-600 dark:text-slate-400">Demo gateway connectivity follows the simulator using these same signal and localization thresholds.</p>}
      </section>

      {error && gwBundle && (
        <PageErrorBanner
          title="Unable to refresh gateway telemetry"
          message={error}
          onRetry={load}
          retrying={refreshing}
        />
      )}

      {loading && !gwBundle ? (
        <PageLoadingPanel label={`Loading physical gateways for ${dataMode} mode...`} />
      ) : error && !gwBundle ? (
        <PageErrorBanner
          title={`Could not load gateways in ${dataMode} mode`}
          message={error}
          onRetry={load}
          blocking
        />
      ) : (
        <>

      {/* GAO BLE Gateway Quick-Connect & Diagnostic Packet Verifier (Visible in LIVE mode) */}
      {dataMode === 'LIVE' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-800/40">
            <div className="flex items-center gap-2.5">
              <Radio className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <div>
                <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Direct Push Setup &amp; Test Tool
                </div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Optional endpoints for pushing packets from GAO, MQTT, or WebSocket gateways
                </div>
              </div>
            </div>
            <button
              onClick={() => setShowGaoGuide((v) => !v)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg"
            >
              {showGaoGuide ? (
                <>
                  Hide Setup <ChevronUp className="w-3.5 h-3.5" />
                </>
              ) : (
                <>
                  Show Setup &amp; Test <ChevronDown className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          </div>

          {showGaoGuide && (
            <div className="p-4 grid grid-cols-1 lg:grid-cols-2 gap-5 text-xs">
              <div className="space-y-3.5">
                <div className="flex items-center gap-1.5 border-b border-slate-200 dark:border-slate-800 pb-2">
                  <button
                    onClick={() => setGaoTab('http')}
                    className={`px-3 py-1.5 rounded-lg font-medium transition-colors ${
                      gaoTab === 'http'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    HTTP POST Push (Cloud Recommended)
                  </button>
                  <button
                    onClick={() => setGaoTab('mqtt')}
                    className={`px-3 py-1.5 rounded-lg font-medium transition-colors ${
                      gaoTab === 'mqtt'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    MQTT Broker
                  </button>
                  <button
                    onClick={() => setGaoTab('ws')}
                    className={`px-3 py-1.5 rounded-lg font-medium transition-colors ${
                      gaoTab === 'ws'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    WebSocket
                  </button>
                </div>

                {gaoTab === 'http' && (
                  <div className="space-y-3">
                    <div className="p-3 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/70 text-slate-700 dark:text-slate-300 leading-relaxed">
                      Because this app runs in a cloud container, configure physical GAO gateways to{' '}
                      <strong className="text-slate-900 dark:text-slate-100">push outbound HTTPS POST requests</strong> to one of the endpoints below (private <code className="font-mono">192.168.x.x</code> LAN IPs are not reachable from the cloud).
                    </div>

                    <div className="space-y-2">
                      <div>
                        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                          1. Gateway-Scoped GAO Push URL (maps to {testTargetGw || 'GW-GAO-01'})
                        </div>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 rounded-lg overflow-x-auto whitespace-nowrap">
                            {targetPushUrl}
                          </code>
                          <button
                            onClick={() => copyText('targetPushUrl', targetPushUrl)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                          >
                            {copiedKey === 'targetPushUrl' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                            Copy
                          </button>
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                          2. Generic GAO / Standard Ingest URLs
                        </div>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 rounded-lg overflow-x-auto whitespace-nowrap">
                            {genericPushUrl}
                          </code>
                          <button
                            onClick={() => copyText('genericPushUrl', genericPushUrl)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                          >
                            {copiedKey === 'genericPushUrl' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                            Copy
                          </button>
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                          3. Heartbeat Keepalive URL
                        </div>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 rounded-lg overflow-x-auto whitespace-nowrap">
                            {heartbeatUrl}
                          </code>
                          <button
                            onClick={() => copyText('heartbeatUrl', heartbeatUrl)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                          >
                            {copiedKey === 'heartbeatUrl' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                            Copy
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {gaoTab === 'mqtt' && (
                  <div className="space-y-3">
                    <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                      Point your GAO gateway to a cloud-reachable MQTT broker, then add/edit the gateway here with the matching Broker URL, Topic, and optional username:password credentials.
                    </p>
                    <div>
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">Supported MQTT Topic Templates</div>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 rounded-lg">
                          gateway/+/up
                        </code>
                        <button
                          onClick={() => copyText('mqttTopic', 'gateway/+/up')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          {copiedKey === 'mqttTopic' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                          Copy
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {gaoTab === 'ws' && (
                  <div className="space-y-3">
                    <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                      Stream real-time JSON packets over secure WebSocket (pass optional <code className="font-mono">?gateway_id=...&amp;api_key=...</code> query parameters if gateway authentication is enabled):
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 font-mono text-[11px] bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 rounded-lg overflow-x-auto whitespace-nowrap">
                        {wsOrigin}/ws/ingest
                      </code>
                      <button
                        onClick={() => copyText('wsIngest', `${wsOrigin}/ws/ingest`)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        {copiedKey === 'wsIngest' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                        Copy
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Right: Explicitly Labeled Diagnostic Test Packet Sender */}
              <div className="space-y-2.5 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-slate-100">
                      <span>Backend Pipeline Diagnostic Test Packet</span>
                      <span className="px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700 rounded">
                        TAGGED TEST
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Verifies validation, normalization, DB storage, and WS broadcast. Marked `is_test_packet=1` so it is never mistaken for physical hardware telemetry.
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">Target GW:</span>
                    <input
                      value={testTargetGw}
                      onChange={(e) => setTestTargetGw(e.target.value)}
                      placeholder="GW-GAO-01"
                      className="w-32 font-mono text-[11px] px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>

                <textarea
                  rows={6}
                  value={testPayloadText}
                  onChange={(e) => setTestPayloadText(e.target.value)}
                  className="w-full font-mono text-[11px] leading-relaxed p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Does not mark physical gateways ONLINE.
                  </span>
                  <button
                    type="button"
                    disabled={sendingTestPacket}
                    onClick={sendGaoTestPacket}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-60 rounded-lg"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {sendingTestPacket ? 'Sending...' : 'Send Test Packet'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Zone Coverage Summary */}
      {zones.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {zones.map((z) => {
            const zGateways = gateways.filter((g) =>
              g.assigned_zone_ids ? g.assigned_zone_ids.includes(z.id) : g.assigned_zone_id === z.id
            );
            const zOnline = zGateways.filter((g) => String(g.status).toUpperCase() === 'ONLINE').length;
            return (
              <div
                key={z.id}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">{z.zone_code}</div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{z.name}</div>
                  <div className="text-xs mt-0.5 text-slate-500 dark:text-slate-400 truncate">
                    {zGateways.length === 0 ? (
                      <span className="text-amber-700 dark:text-amber-400 font-medium">No BLE gateway assigned</span>
                    ) : (
                      <span>
                        {zGateways.map((g) => g.gateway_id).join(', ')} ({zOnline}/{zGateways.length} Online)
                      </span>
                    )}
                  </div>
                </div>
                {canManageGateways && (
                  <button
                    type="button"
                    onClick={() => openPresetModal('gao_http', z)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium border border-slate-200 text-slate-700 hover:bg-slate-100 rounded-lg shrink-0"
                  >
                    <Plus className="w-3 h-3" /> Add to {z.name}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Gateways Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
        {gateways.length === 0 ? (
          <div className="p-10 text-center space-y-2.5">
            <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              No physical BLE gateways configured in {dataMode} mode
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Click "Connect GAO Gateway" for GAO BLE setup, or "Add Gateway" for custom MQTT/HTTP/WebSocket hardware.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Gateway ID</th>
                  <th className="py-2.5 px-3">Name & Location</th>
                  <th className="py-2.5 px-3">Endpoint / IP</th>
                  <th className="py-2.5 px-3">Protocol</th>
                  <th className="py-2.5 px-3">Zone</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Signal Quality</th>
                  <th className="py-2.5 px-3">Last Seen / Packet</th>
                  <th className="py-2.5 px-3 text-right">Pkts (Rx / Rej)</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {gateways.map((g) => {
                  const isOnline = String(g.status).toUpperCase() === 'ONLINE';
                  return (
                    <tr key={g.gateway_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">
                        {g.gateway_id}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{g.name}</div>
                        {g.location && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{g.location}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 dark:text-slate-400">
                        <div>{g.ip_address}:{g.port}</div>
                        {g.mqtt_topic && (
                          <div className="text-[11px] text-slate-400 dark:text-slate-500 truncate max-w-[160px]">{g.mqtt_topic}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-700 dark:text-slate-300">{g.protocol}</td>
                      <td className="py-2.5 px-3 text-slate-800 dark:text-slate-200">
                        {g.assigned_zone_names && g.assigned_zone_names.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {g.assigned_zone_names.map((zn) => (
                              <span
                                key={zn}
                                className="inline-block px-1.5 py-0.5 text-[11px] font-medium rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800"
                              >
                                {zn}
                              </span>
                            ))}
                          </div>
                        ) : (
                          g.assigned_zone_name || <span className="text-slate-400">Unassigned</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusLabel label={g.status} />
                        {g.connection_error && (
                          <div className="text-[11px] text-red-600 dark:text-red-400 max-w-[180px] truncate" title={g.connection_error}>
                            {g.connection_error}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {formatSignalQuality(g.last_rssi)}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-500 dark:text-slate-400">
                        <div>Seen: {formatRelativeAge(g.last_heartbeat_utc)}</div>
                        {dataMode === 'LIVE' && offlineThresholds.has(g.gateway_id) && (
                          <div>Offline after &gt; {offlineThresholds.get(g.gateway_id)}s silent</div>
                        )}
                        <div className="text-[11px]">Data: {formatRelativeAge(g.last_data_utc)}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                        <span>{g.received_packets ?? 0}</span>
                        <span className="text-slate-400 mx-0.5">/</span>
                        <span className={(g.rejected_packets ?? 0) > 0 ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-slate-500'}>
                          {g.rejected_packets ?? 0}
                        </span>
                        <div className="text-[11px] text-slate-400">{g.obs_per_min}/min</div>
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-1">
                        {canManageGateways && (
                          <>
                            <button
                              onClick={() => testConn(g.gateway_id)}
                              className="px-2 py-1 text-[11px] font-medium border border-slate-200 text-slate-700 rounded hover:bg-slate-100"
                              title="Test Connection"
                            >
                              <Activity className="w-3 h-3 inline mr-1" />Test
                            </button>
                            {isOnline ? (
                              <button
                                onClick={() => disconnectGw(g.gateway_id)}
                                className="px-2 py-1 text-[11px] font-medium border border-amber-200 text-amber-800 rounded hover:bg-amber-50"
                              >
                                <Unplug className="w-3 h-3 inline mr-1" />Disconnect
                              </button>
                            ) : (
                              <button
                                onClick={() => connectGw(g.gateway_id)}
                                className="px-2 py-1 text-[11px] font-medium border border-blue-200 text-blue-700 rounded hover:bg-blue-50"
                              >
                                <Plug className="w-3 h-3 inline mr-1" />Connect
                              </button>
                            )}
                          </>
                        )}
                        <button
                          onClick={() => inspectGw(g.gateway_id)}
                          className="p-1 text-slate-500 hover:text-blue-700"
                          title="Diagnostics & Connection Log"
                        >
                          <Eye className="w-3.5 h-3.5 inline" />
                        </button>
                        {canManageGateways && (
                          <>
                            <button
                              onClick={() => openEditModal(g)}
                              className="p-1 text-slate-500 hover:text-blue-700"
                              title="Edit Gateway"
                            >
                              <Pencil className="w-3.5 h-3.5 inline" />
                            </button>
                            <button
                              onClick={() => removeGw(g.gateway_id)}
                              className="p-1 text-slate-500 hover:text-red-700"
                              title="Remove Gateway"
                            >
                              <Trash2 className="w-3.5 h-3.5 inline" />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Dedicated Gateway Diagnostics & Connection Log Panel */}
      {detailGw && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Gateway Diagnostics: {detailGw.gateway.gateway_id} ({detailGw.gateway.name})
                </h2>
                <StatusLabel label={detailGw.gateway.status} />
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Protocol: {detailGw.gateway.protocol} · Location: {detailGw.gateway.location || 'Unset'} · Firmware: {detailGw.gateway.firmware_version || 'Unknown'} · Heartbeat: {detailGw.gateway.heartbeat_interval_ms}ms · Timeout: {detailGw.gateway.timeout_ms}ms
                {offlineThresholds.has(detailGw.gateway.gateway_id) && (
                  <> · Effective Offline Threshold: <strong className="font-mono text-slate-800 dark:text-slate-200">{offlineThresholds.get(detailGw.gateway.gateway_id)}s</strong></>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canManageGateways && (
                <>
                  <button
                    onClick={() => testConn(detailGw.gateway.gateway_id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-100"
                  >
                    <Activity className="w-3.5 h-3.5" /> Test Connection
                  </button>
                  <button
                    onClick={() => testHeartbeat(detailGw.gateway.gateway_id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-100"
                  >
                    <HeartPulse className="w-3.5 h-3.5" /> Test Heartbeat
                  </button>
                  <button
                    onClick={() => reconnectGw(detailGw.gateway.gateway_id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg"
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> Manual Reconnect
                  </button>
                </>
              )}
              <button onClick={() => setDetailGw(null)} className="p-1 text-slate-400 hover:text-slate-800" aria-label="Close gateway diagnostics">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Diagnostic Summary Metrics */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500 dark:text-slate-400">Received Packets</div>
              <div className="mt-1 text-lg font-mono font-bold tabular-nums text-emerald-700 dark:text-emerald-400">
                {detailGw.gateway.received_packets ?? 0}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500 dark:text-slate-400">Rejected Packets</div>
              <div className={`mt-1 text-lg font-mono font-bold tabular-nums ${(detailGw.gateway.rejected_packets ?? 0) > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-slate-100'}`}>
                {detailGw.gateway.rejected_packets ?? 0}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500 dark:text-slate-400">Last Successful Comm</div>
              <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                {detailGw.gateway.last_success_utc ? formatLocalTime(detailGw.gateway.last_success_utc) : 'Never'}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500 dark:text-slate-400">Last Packet Received</div>
              <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                {detailGw.gateway.last_data_utc ? formatLocalTime(detailGw.gateway.last_data_utc) : 'None'}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-slate-500 dark:text-slate-400">Signal Quality</div>
              <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                {formatSignalQuality(detailGw.gateway.last_rssi)}
              </div>
            </div>
          </div>

          {detailGw.gateway.connection_error && (
            <div className="p-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-800 dark:text-red-300">
              <span className="font-semibold">Latest Error:</span> {detailGw.gateway.connection_error}
              {detailGw.gateway.last_error_utc && ` (${formatLocalTime(detailGw.gateway.last_error_utc)})`}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-200 mb-2">Detected Beacons</div>
              {detailGw.detectedBeacons.length === 0 ? (
                <div className="text-slate-400 dark:text-slate-500">No beacons received by this gateway yet.</div>
              ) : (
                <div className="space-y-1.5 max-h-48 overflow-y-auto">
                  {detailGw.detectedBeacons.map((b) => (
                    <div key={String(b.beacon_id)} className="flex justify-between p-2 bg-slate-50 dark:bg-slate-800/60 text-slate-800 dark:text-slate-200 rounded font-mono tabular-nums">
                      <span>{String(b.beacon_id)}</span>
                      <span>Avg {Math.round(Number(b.avg_rssi))} dBm · {String(b.obs_count)} pkts</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-200 mb-2">Recent RSSI Stream</div>
              <div className="max-h-48 overflow-y-auto space-y-1 font-mono tabular-nums text-[11px]">
                {detailGw.recentObservations.length === 0 ? (
                  <div className="text-slate-400 dark:text-slate-500">No observations recorded yet.</div>
                ) : (
                  detailGw.recentObservations.map((o) => (
                    <div key={String(o.id)} className="flex justify-between items-center text-slate-600 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800/80 py-1">
                      <span>
                        {String(o.beacon_id)}
                        {Boolean(o.is_test_packet) && (
                          <span className="ml-1.5 px-1 py-0.5 text-[9px] font-bold bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 rounded">
                            TEST
                          </span>
                        )}
                      </span>
                      <span>{String(o.rssi_dbm)} dBm</span>
                      <span>{formatLocalTime(String(o.ts_utc))}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Gateway Connection Log */}
          <div>
            <div className="font-semibold text-xs text-slate-800 dark:text-slate-200 mb-2">Gateway Connection Log</div>
            {detailGw.connectionLogs.length === 0 ? (
              <div className="text-xs text-slate-400 dark:text-slate-500">No connection events logged yet.</div>
            ) : (
              <div className="max-h-52 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-1.5 px-3">Time</th>
                      <th className="py-1.5 px-3">Event</th>
                      <th className="py-1.5 px-3">Status</th>
                      <th className="py-1.5 px-3 text-right">Latency</th>
                      <th className="py-1.5 px-3">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {detailGw.connectionLogs.map((log) => (
                      <tr key={log.id} className="text-slate-700 dark:text-slate-300">
                        <td className="py-1.5 px-3 font-mono whitespace-nowrap">{formatLocalTime(log.created_at_utc)}</td>
                        <td className="py-1.5 px-3 font-mono font-semibold">{log.event_type}</td>
                        <td className="py-1.5 px-3"><StatusLabel label={log.status} /></td>
                        <td className="py-1.5 px-3 text-right font-mono">{log.latency_ms !== null ? `${log.latency_ms}ms` : '—'}</td>
                        <td className="py-1.5 px-3">{log.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add / Edit Gateway Modal */}
      {showModal && (() => {
        const duplicateExistingGw = !editingGatewayId
          ? gateways.find((g) => g.gateway_id.trim().toUpperCase() === gwId.trim().toUpperCase())
          : undefined;
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-black/70 p-4">
          <form onSubmit={handleSave} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                {editingGatewayId ? `Edit Gateway: ${editingGatewayId}` : `Configure BLE Receiver Gateway (${dataMode})`}
              </h3>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {duplicateExistingGw && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold">{duplicateExistingGw.gateway_id}</span> is already registered ({duplicateExistingGw.assigned_zone_name || 'Unassigned'} · {duplicateExistingGw.status}).
                </div>
                <button
                  type="button"
                  onClick={() => openEditModal(duplicateExistingGw)}
                  className="px-2.5 py-1 font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded"
                >
                  Edit Existing {duplicateExistingGw.gateway_id}
                </button>
              </div>
            )}

            {!editingGatewayId && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Hardware Connection Preset
                </label>
                <select
                  value={preset}
                  onChange={(e) => applyPreset(e.target.value as HardwarePreset)}
                  className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                >
                  <option value="gao_http">GAO BLE Gateway — HTTP POST Push (Cloud Recommended)</option>
                  <option value="gao_mqtt">GAO BLE Gateway — MQTT Broker</option>
                  <option value="gao_ws">GAO BLE Gateway — WebSocket Stream</option>
                  <option value="custom">Custom BLE Gateway</option>
                </select>
              </div>
            )}

            {!editingGatewayId && preset === 'gao_http' && (
              <div className="p-2.5 rounded-lg bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
                <div className="font-semibold text-blue-900 dark:text-blue-200">GAO Gateway Push Target URL:</div>
                <code className="block font-mono break-all text-slate-900 dark:text-slate-100">
                  {origin}/api/live/gao/ingest/{gwId || 'GW-GAO-01'}
                </code>
                <div>New LIVE gateways start in <code className="font-mono">UNKNOWN</code> status until verified by live communication.</div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Gateway ID / MAC *</label>
                <input
                  required
                  disabled={Boolean(editingGatewayId)}
                  value={gwId}
                  onChange={(e) => setGwId(e.target.value)}
                  placeholder="GW-GAO-01 or C8:2E:18:00:11:22"
                  className="w-full text-sm font-mono bg-white dark:bg-slate-950 disabled:opacity-60 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Gateway Name *</label>
                <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="GAO Dock A Receiver" className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Gateway Location</label>
              <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Building 4, Dock Bay 12 (North Wall)" className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">IP Address / Hostname *</label>
                <input required value={ip} onChange={(e) => setIp(e.target.value)} placeholder="192.168.10.25 or gao-http-push" className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Port</label>
                <input type="number" required value={port} onChange={(e) => setPort(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Communication Protocol</label>
              <select value={protocol} onChange={(e) => setProtocol(e.target.value as GatewayProtocol)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
                <option value="HTTP_REST">HTTP / REST API</option>
                <option value="MQTT">MQTT Broker</option>
                <option value="WEBSOCKET">WebSocket Stream</option>
                <option value="VENDOR_SDK">Vendor SDK / API</option>
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Assigned Zones ({assignedZoneIds.length}/{zones.length})
                </label>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setAssignedZoneIds(zones.map((z) => z.id))}
                    className="font-medium text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    Select All Zones
                  </button>
                  <span className="text-slate-300 dark:text-slate-700">|</span>
                  <button
                    type="button"
                    onClick={() => setAssignedZoneIds([])}
                    className="text-slate-500 dark:text-slate-400 hover:underline"
                  >
                    Clear
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950">
                {zones.map((z) => {
                  const checked = assignedZoneIds.includes(z.id);
                  return (
                    <label
                      key={z.id}
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-md border text-xs cursor-pointer transition-colors ${
                        checked
                          ? 'bg-blue-50 dark:bg-blue-950/50 border-blue-300 dark:border-blue-800 text-blue-900 dark:text-blue-200 font-medium'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setAssignedZoneIds((prev) =>
                            e.target.checked ? Array.from(new Set([...prev, z.id])) : prev.filter((id) => id !== z.id)
                          );
                        }}
                        className="rounded border-slate-300 dark:border-slate-700"
                      />
                      <span className="truncate">{z.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            {protocol === 'MQTT' && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">MQTT Broker URL</label>
                  <input value={mqttBroker} onChange={(e) => setMqttBroker(e.target.value)} className="w-full text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">MQTT Topic</label>
                  <input value={mqttTopic} onChange={(e) => setMqttTopic(e.target.value)} className="w-full text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
                </div>
              </div>
            )}

            {(protocol === 'HTTP_REST' || protocol === 'WEBSOCKET') && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  {protocol === 'WEBSOCKET' ? 'Remote WebSocket URL (optional if streaming to /ws/ingest)' : 'HTTP Pull Endpoint (leave empty for GAO HTTP POST Push mode)'}
                </label>
                <input
                  value={httpEndpoint}
                  onChange={(e) => setHttpEndpoint(e.target.value)}
                  placeholder={protocol === 'WEBSOCKET' ? 'wss://gateway.example.com/stream (optional)' : 'Optional pull URL; blank = Push to /api/live/gao/ingest'}
                  className="w-full text-xs font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5"
                />
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Authentication</label>
                <select value={authType} onChange={(e) => setAuthType(e.target.value as 'none' | 'basic' | 'bearer' | 'api_key')} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
                  <option value="none">None</option>
                  <option value="basic">Username:Password</option>
                  <option value="bearer">Bearer Token</option>
                  <option value="api_key">API Key</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  {editingGatewayId ? 'Replace Credentials (blank keeps existing)' : 'Credentials (AES-256-GCM Encrypted)'}
                </label>
                <input type="password" value={credentials} onChange={(e) => setCredentials(e.target.value)} placeholder={editingGatewayId ? 'Leave blank to keep stored secret' : 'Optional secret'} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Timeout (ms)</label>
                <input type="number" value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Heartbeat Interval (ms)</label>
                <input type="number" value={heartbeatMs} onChange={(e) => setHeartbeatMs(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-1.5" />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 pt-1 cursor-pointer">
              <input
                type="checkbox"
                checked={autoReconnect}
                onChange={(e) => setAutoReconnect(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700"
              />
              Enable automatic background reconnection for MQTT &amp; HTTP Pull gateways
            </label>

            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg">Cancel</button>
              <button type="submit" disabled={Boolean(duplicateExistingGw)} className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg">
                {editingGatewayId ? 'Update Gateway' : 'Save Gateway'}
              </button>
            </div>
          </form>
        </div>
        );
      })()}
        </>
      )}
    </div>
  );
};
