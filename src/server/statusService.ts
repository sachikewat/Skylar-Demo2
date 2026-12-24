import { db, databaseBackend, getDbMutationEpoch } from './db.ts';
import { createAlertWithCooldown, logGatewayEvent } from './analytics.ts';
import { realtimeHub } from './realtime.ts';
import { GATEWAY_OFFLINE_DEFAULT_SEC, GATEWAY_STALE_DEFAULT_SEC, getGatewayOfflineWindowSec } from '../lib/telemetryThresholds.ts';
import type { DataMode } from '../types/index.ts';

export type UnifiedSystemStatus = 'LIVE' | 'DEGRADED' | 'OFFLINE' | 'SIMULATED';

export interface GatewayConnectivityDetail {
  gateway_id: string;
  name: string;
  status: 'Online' | 'Degraded' | 'Offline';
  raw_status: string;
  last_heartbeat_utc: string | null;
  last_data_utc: string | null;
  age_sec: number | null;
  offline_threshold_sec: number;
  connection_error: string | null;
}

export interface SystemStatusSummary {
  system_status: UnifiedSystemStatus;
  data_mode: DataMode;
  is_simulated: boolean;
  reason: string;
  last_data_utc: string | null;
  last_heartbeat_utc: string | null;
  data_freshness_sec: number | null;
  stale_threshold_sec: number;
  gateway_offline_sec: number;
  total_gateways: number;
  online_gateways: number;
  degraded_gateways: number;
  offline_gateways: number;
  fresh_data_gateways: number;
  observation_count: number;
  gateways: GatewayConnectivityDetail[];
}

export interface OnboardingStepStatus {
  step: number;
  key: string;
  title: string;
  description: string;
  completed: boolean;
  detail: string;
  target_page: string;
}

export interface OnboardingStatusReport {
  data_mode: DataMode;
  completed_count: number;
  total_steps: number;
  all_completed: boolean;
  steps: OnboardingStepStatus[];
}

function parseSettingNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  try {
    const n = Number(JSON.parse(value));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

const obsCountCache = new Map<DataMode, { epoch: number; dataVersion: number; maxFutureMs: number; totalObs: number; cachedAtMs: number }>();

function getQualifyingObservationCount(mode: DataMode, nowMs: number, nowUtc: string): number {
  const epoch = getDbMutationEpoch();
  const dataVersion =
    databaseBackend === 'sqlite' ? Number(db.pragma('data_version', { simple: true }) ?? 0) : epoch;
  const cached = obsCountCache.get(mode);
  const futureValid = cached && (cached.maxFutureMs === 0 || nowMs < cached.maxFutureMs);
  if (
    cached &&
    cached.dataVersion === dataVersion &&
    futureValid &&
    (cached.epoch === epoch || (cached.totalObs > 0 && nowMs - cached.cachedAtMs < 15_000))
  ) {
    return cached.totalObs;
  }

  const totalObs = (
    db
      .prepare(
        `SELECT COUNT(*) as total_obs
         FROM raw_ble_observations
         WHERE data_mode = ? AND is_duplicate = 0 AND is_test_packet = 0 AND is_out_of_order = 0 AND ts_utc <= ? AND received_at_utc <= ?`
      )
      .get(mode, nowUtc, nowUtc) as { total_obs: number }
  ).total_obs;

  const futureRow = db
    .prepare(
      `SELECT MIN(ts_utc) as min_future_ts
       FROM raw_ble_observations
       WHERE data_mode = ? AND is_duplicate = 0 AND is_test_packet = 0 AND is_out_of_order = 0 AND ts_utc > ?`
    )
    .get(mode, nowUtc) as { min_future_ts: string | null } | undefined;
  const futureMs = futureRow?.min_future_ts ? Date.parse(futureRow.min_future_ts) : 0;

  obsCountCache.set(mode, {
    epoch,
    dataVersion,
    maxFutureMs: Number.isFinite(futureMs) ? futureMs : 0,
    totalObs,
    cachedAtMs: nowMs,
  });
  return totalObs;
}

/**
 * Computes authoritative system/device telemetry status from actual gateway heartbeats
 * and observation freshness — never from static connection config alone.
 *
 * Truth table:
 *  - DEMO mode => SIMULATED
 *  - LIVE mode:
 *      * 0 enabled gateways or 0 connected gateways => OFFLINE
 *      * All enabled gateways connected AND each has a fresh observation => LIVE
 *      * Otherwise (subset fresh, any degraded/stale/missing-data gateway, or any offline gateway while >=1 connected) => DEGRADED
 */
export function getSystemStatusSummary(
  mode: DataMode,
  syncStaleGateways = true,
  includeObservationCount = true
): SystemStatusSummary {
  const nowMs = Date.now();
  const nowUtc = new Date(nowMs).toISOString();
  const settings = db
    .prepare('SELECT key, value_json FROM system_settings WHERE key IN (?, ?)')
    .all('data.staleThresholdSec', 'data.gatewayOfflineSec') as Array<{ key: string; value_json: string }>;
  const values = new Map(settings.map(({ key, value_json }) => [key, value_json]));
  const staleThresholdSec = parseSettingNumber(values.get('data.staleThresholdSec'), GATEWAY_STALE_DEFAULT_SEC);
  const gatewayOfflineSec = parseSettingNumber(values.get('data.gatewayOfflineSec'), GATEWAY_OFFLINE_DEFAULT_SEC);

  const gwRows = db
    .prepare(
      `SELECT g.gateway_id, g.name, g.status, g.last_heartbeat_utc, g.last_data_utc,
              g.heartbeat_interval_ms, g.connection_error, g.protocol, g.http_endpoint,
              packet.ts_utc AS packet_ts_utc, packet.received_at_utc AS packet_received_at_utc
       FROM gateways g
       LEFT JOIN raw_ble_observations packet ON packet.id = (
         SELECT latest.id FROM raw_ble_observations latest
         WHERE latest.gateway_id = g.gateway_id AND latest.data_mode = g.data_mode
           AND latest.is_duplicate = 0 AND latest.is_test_packet = 0 AND latest.is_out_of_order = 0
           AND latest.ts_utc <= ? AND latest.received_at_utc <= ?
         ORDER BY latest.ts_utc DESC, latest.id DESC LIMIT 1
       )
       WHERE g.data_mode = ? AND UPPER(TRIM(COALESCE(g.status, ''))) <> 'DISABLED'
       ORDER BY g.gateway_id ASC`
    )
    .all(nowUtc, nowUtc, mode) as Array<{
    gateway_id: string;
    name: string;
    status: string;
    last_heartbeat_utc: string | null;
    last_data_utc: string | null;
    heartbeat_interval_ms: number | null;
    connection_error: string | null;
    protocol: string | null;
    http_endpoint: string | null;
    packet_ts_utc: string | null;
    packet_received_at_utc: string | null;
  }>;
  const obsStats = includeObservationCount
    ? { total_obs: getQualifyingObservationCount(mode, nowMs, nowUtc) }
    : { total_obs: 0 };

  const details: GatewayConnectivityDetail[] = [];
  let onlineCount = 0;
  let degradedCount = 0;
  let offlineCount = 0;
  let freshDataCount = 0;
  let maxHeartbeatMs = 0;
  let maxDataMs = 0;

  for (const gw of gwRows) {
    const hbMs = parseMs(gw.last_heartbeat_utc);
    const gwDataMs = parseMs(gw.last_data_utc);
    const packetTsMs = parseMs(gw.packet_ts_utc);
    const packetReceiptMs = parseMs(gw.packet_received_at_utc);
    const validHbMs = hbMs > 0 && hbMs <= nowMs ? hbMs : 0;
    const validGwDataMs = gwDataMs > 0 && gwDataMs <= nowMs ? gwDataMs : 0;
    const latestGwMs = Math.max(validHbMs, validGwDataMs);
    const effectiveDataMs =
      packetTsMs > 0 ? (validGwDataMs > 0 ? Math.min(packetTsMs, validGwDataMs) : packetTsMs) : 0;
    const effectiveReceiptMs =
      packetReceiptMs > 0 ? (validGwDataMs > 0 ? Math.min(packetReceiptMs, validGwDataMs) : packetReceiptMs) : 0;
    if (validHbMs > maxHeartbeatMs) maxHeartbeatMs = validHbMs;
    if (effectiveDataMs > maxDataMs) maxDataMs = effectiveDataMs;

    const gwOfflineWindowSec = getGatewayOfflineWindowSec(gatewayOfflineSec, gw.heartbeat_interval_ms);
    const ageSec = latestGwMs > 0 ? Math.max(0, Math.round((nowMs - latestGwMs) / 1000)) : null;
    const hasFreshPacket =
      effectiveDataMs > 0 &&
      effectiveReceiptMs > 0 &&
      nowMs - effectiveDataMs <= staleThresholdSec * 1000 &&
      nowMs - effectiveReceiptMs <= staleThresholdSec * 1000;
    const upper = (gw.status || '').trim().toUpperCase();

    let effectiveStatus: 'Online' | 'Degraded' | 'Offline' = 'Offline';
    let connectionError = gw.connection_error;

    if (mode === 'DEMO') {
      effectiveStatus = upper === 'ONLINE' ? 'Online' : 'Offline';
    } else {
      const explicitOffline =
        upper === 'OFFLINE' ||
        upper === 'DISCONNECTED' ||
        upper === 'ERROR' ||
        upper === 'AUTH FAILED' ||
        upper === 'UNKNOWN' ||
        upper === 'CONNECTING';
      if (!explicitOffline && upper === 'ONLINE') {
        if (ageSec !== null && ageSec <= gwOfflineWindowSec) {
          effectiveStatus = hasFreshPacket ? 'Online' : 'Degraded';
        } else {
          // Auto-transition expired ONLINE gateway to OFFLINE immediately on heartbeat loss
          effectiveStatus = 'Offline';
          if (syncStaleGateways) {
            const pushHint =
              gw.protocol === 'HTTP_REST' && !gw.http_endpoint
                ? ` Send hardware POST packets to /api/live/gao/ingest/${gw.gateway_id} or /api/live/gao/heartbeat/${gw.gateway_id}.`
                : '';
            const timeoutMsg =
              ageSec !== null
                ? `Gateway heartbeat/data timed out (${ageSec}s > ${gwOfflineWindowSec}s threshold).${pushHint}`
                : 'Gateway marked Online without valid heartbeat timestamp.';
            connectionError = timeoutMsg;
            db.prepare(
              "UPDATE gateways SET status = 'OFFLINE', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
            ).run(nowUtc, timeoutMsg, gw.gateway_id);
            logGatewayEvent({
              gatewayId: gw.gateway_id,
              eventType: 'HEARTBEAT_TIMEOUT',
              status: 'OFFLINE',
              message: timeoutMsg,
              dataMode: 'LIVE',
            });
            createAlertWithCooldown({
              alertType: 'Gateway Disconnected',
              severity: 'High',
              title: `Gateway Disconnected: ${gw.gateway_id}`,
              message: `${gw.name} (${gw.gateway_id}) stopped sending heartbeats (${timeoutMsg})`,
              triggerCondition: `Heartbeat/data silence > ${gwOfflineWindowSec}s`,
              gatewayId: gw.gateway_id,
              cooldownKey: `live_gw_offline:${gw.gateway_id}`,
              dataMode: 'LIVE',
            });
            realtimeHub.broadcast('gateway:status', { gateway_id: gw.gateway_id, status: 'OFFLINE' }, 'LIVE');
          }
        }
      }
    }

    if (effectiveStatus === 'Online') {
      onlineCount += 1;
      freshDataCount += 1;
    } else if (effectiveStatus === 'Degraded') {
      onlineCount += 1;
      degradedCount += 1;
    } else {
      offlineCount += 1;
    }

    details.push({
      gateway_id: gw.gateway_id,
      name: gw.name,
      status: effectiveStatus,
      raw_status: gw.status,
      last_heartbeat_utc: gw.last_heartbeat_utc,
      last_data_utc: gw.packet_ts_utc,
      age_sec: ageSec,
      offline_threshold_sec: gwOfflineWindowSec,
      connection_error: connectionError,
    });
  }

  const lastDataUtc = maxDataMs > 0 ? new Date(maxDataMs).toISOString() : null;
  const lastHeartbeatUtc = maxHeartbeatMs > 0 ? new Date(maxHeartbeatMs).toISOString() : null;
  const dataFreshnessSec = maxDataMs > 0 ? Math.max(0, Math.round((nowMs - maxDataMs) / 1000)) : null;

  if (mode === 'DEMO') {
    return {
      system_status: 'SIMULATED',
      data_mode: 'DEMO',
      is_simulated: true,
      reason: 'Simulator active — all telemetry, alerts, and model metrics are SIMULATED data.',
      last_data_utc: lastDataUtc,
      last_heartbeat_utc: lastHeartbeatUtc,
      data_freshness_sec: dataFreshnessSec,
      stale_threshold_sec: staleThresholdSec,
      gateway_offline_sec: gatewayOfflineSec,
      total_gateways: gwRows.length,
      online_gateways: onlineCount,
      degraded_gateways: degradedCount,
      offline_gateways: offlineCount,
      fresh_data_gateways: freshDataCount,
      observation_count: obsStats?.total_obs ?? 0,
      gateways: details,
    };
  }

  let systemStatus: UnifiedSystemStatus = 'OFFLINE';
  let reason = '';

  if (gwRows.length === 0) {
    systemStatus = 'OFFLINE';
    reason = 'No enabled BLE gateways configured or connected.';
  } else if (onlineCount === 0) {
    systemStatus = 'OFFLINE';
    reason = 'All configured BLE gateways are offline or unavailable.';
  } else if (freshDataCount === 0 || dataFreshnessSec === null || dataFreshnessSec > staleThresholdSec) {
    systemStatus = 'DEGRADED';
    reason =
      (obsStats?.total_obs ?? 0) === 0
        ? 'Gateway connected, but zero live BLE observations have been received yet.'
        : `Gateway connected, but no online gateway has a qualifying BLE observation received within the last ${staleThresholdSec}s.`;
  } else if (freshDataCount < gwRows.length || degradedCount > 0 || offlineCount > 0) {
    systemStatus = 'DEGRADED';
    if (degradedCount > 0 && offlineCount > 0) {
      reason = `${freshDataCount}/${gwRows.length} gateway(s) streaming fresh BLE telemetry; ${degradedCount} degraded (stale or missing observations) and ${offlineCount} offline.`;
    } else if (degradedCount > 0) {
      reason = `${freshDataCount}/${gwRows.length} gateway(s) streaming fresh BLE telemetry; ${degradedCount} connected gateway(s) have stale or missing observations.`;
    } else {
      reason = `${freshDataCount}/${gwRows.length} gateway(s) streaming fresh BLE telemetry; ${offlineCount} gateway(s) offline or unavailable.`;
    }
  } else {
    systemStatus = 'LIVE';
    reason = `All ${freshDataCount} enabled gateway(s) online and streaming fresh BLE telemetry (${dataFreshnessSec}s ago).`;
  }

  return {
    system_status: systemStatus,
    data_mode: 'LIVE',
    is_simulated: false,
    reason,
    last_data_utc: lastDataUtc,
    last_heartbeat_utc: lastHeartbeatUtc,
    data_freshness_sec: dataFreshnessSec,
    stale_threshold_sec: staleThresholdSec,
    gateway_offline_sec: gatewayOfflineSec,
    total_gateways: gwRows.length,
    online_gateways: onlineCount,
    degraded_gateways: degradedCount,
    offline_gateways: offlineCount,
    fresh_data_gateways: freshDataCount,
    observation_count: obsStats?.total_obs ?? 0,
    gateways: details,
  };
}

export function getOnboardingStatus(
  mode: DataMode,
  statusSummary = getSystemStatusSummary(mode, false)
): OnboardingStatusReport {

  const gwMappedCount = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT g.gateway_id) as c
         FROM gateways g
         LEFT JOIN gateway_zones gz ON gz.gateway_id = g.gateway_id AND gz.data_mode = g.data_mode
         WHERE g.data_mode = ? AND (g.assigned_zone_id IS NOT NULL OR gz.zone_id IS NOT NULL)`
      )
      .get(mode) as { c: number }
  ).c;

  const wmsImportCount = (
    db.prepare('SELECT COUNT(*) as c FROM wms_asn_imports WHERE data_mode = ?').get(mode) as { c: number }
  ).c;

  const totalScansCount = statusSummary.observation_count;

  const step1Done = statusSummary.total_gateways > 0 && statusSummary.online_gateways > 0;
  const step2Done = gwMappedCount > 0;
  const step3Done = wmsImportCount > 0;
  const step4Done = totalScansCount > 0;
  const step5Done =
    mode === 'LIVE' &&
    statusSummary.system_status === 'LIVE' &&
    statusSummary.observation_count > 0;

  const steps: OnboardingStepStatus[] = [
    {
      step: 1,
      key: 'connect_gateway',
      title: '1. Connect BLE gateway',
      description: 'Register and verify connectivity/heartbeat for at least one BLE gateway.',
      completed: step1Done,
      detail: step1Done
        ? `${statusSummary.online_gateways}/${statusSummary.total_gateways} gateway(s) connected`
        : `${statusSummary.total_gateways} registered, 0 online`,
      target_page: 'gateways',
    },
    {
      step: 2,
      key: 'map_antennas',
      title: '2. Map antennas to shelves or zones',
      description: 'Assign connected gateways/antennas to Receiving, Storage, Dispatch, or custom warehouse zones.',
      completed: step2Done,
      detail: step2Done ? `${gwMappedCount} gateway(s) mapped to zones` : 'No gateways mapped to zones yet',
      target_page: 'zones',
    },
    {
      step: 3,
      key: 'import_wms',
      title: '3. Import WMS/ASN data',
      description: 'Import Advance Shipping Notices or warehouse asset records bound to BLE beacons.',
      completed: step3Done,
      detail: step3Done ? `${wmsImportCount} WMS/ASN record(s) imported` : 'No WMS/ASN batch imported yet',
      target_page: 'assets',
    },
    {
      step: 4,
      key: 'test_scan',
      title: '4. Perform the first test scan',
      description: 'Send or capture at least one BLE beacon packet to validate parsing and zone RSSI scoring.',
      completed: step4Done,
      detail: step4Done ? `${totalScansCount} BLE packet(s) recorded` : '0 BLE scans recorded',
      target_page: 'gateways',
    },
    {
      step: 5,
      key: 'activate_live',
      title: '5. Activate live monitoring',
      description: 'Receive continuous live telemetry with system status reporting LIVE.',
      completed: step5Done,
      detail:
        mode === 'DEMO'
          ? 'Currently in DEMO (Simulated) mode — switch to LIVE after hardware checks'
          : step5Done
          ? 'Live monitoring active with fresh BLE telemetry'
          : statusSummary.reason,
      target_page: 'live-tracking',
    },
  ];

  const completed_count = steps.filter((s) => s.completed).length;
  return {
    data_mode: mode,
    completed_count,
    total_steps: steps.length,
    all_completed: completed_count === steps.length,
    steps,
  };
}
