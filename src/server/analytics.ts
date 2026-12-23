import crypto from 'crypto';
import { bumpDbMutationEpoch, db, getGatewayZonesMap, isGatewayIgnored } from './db.ts';
import { countCompletedCycles, learnRemainingTime, learnStageDwell, learnZoneFlow, liveZoneDwellP90 } from './forecastHistory.ts';
import { forecastReceivingToStorage } from './receivingStageForecast.ts';
import { realtimeHub } from './realtime.ts';
import {
  MARKOV_MODEL_VERSION,
  recordMarkovTransition,
  scoreMarkovTransition,
} from './markov.ts';
import {
  BATTERY_CRITICAL_PERCENT,
  BATTERY_LOW_PERCENT,
  GATEWAY_OFFLINE_DEFAULT_SEC,
  GATEWAY_RSSI_MARGIN_DB,
  OPERATOR_ZONE_CONFIDENCE_FLOOR,
  WORKFLOW_ANOMALY_DEFAULT_SCORE,
  ZONE_SIGNAL_WINDOW_SEC,
  ZONE_TRANSITION_CONFIDENCE,
  classifyBleSignal,
  getBeaconBatteryBand,
  type BatteryThresholds,
} from '../lib/telemetryThresholds.ts';
import type { DataMode } from '../types/index.ts';

export type ConfidenceCategory = 'High' | 'Medium' | 'Needs Check';

export interface BleObservationInput {
  beacon_id: string;
  gateway_id: string;
  ts_utc: string;
  raw_timestamp?: string | null;
  rssi_dbm: number;
  accel_x?: number | null;
  accel_y?: number | null;
  accel_z?: number | null;
  temp_c?: number | null;
  battery?: number | null;
  uuid?: string | null;
  major?: number | null;
  minor?: number | null;
  tx_power?: number | null;
  tag_type?: number | null;
  proximity_band?: string | null;
  estimated_distance_m?: number | null;
  raw_payload?: Record<string, unknown> | null;
  source_endpoint?: string | null;
  received_at_utc?: string | null;
  skip_exact_duplicate?: boolean;
  skip_congestion_update?: boolean;
  skip_ws_broadcast?: boolean;
  is_historical_backfill?: boolean;
  is_test_packet?: boolean;
  source?: string;
}

/**
 * Normalizes non-negative weights into 3-decimal probabilities that sum strictly to 1.000
 * via largest-remainder allocation.
 */
export function normalizeProbabilitiesExact(rawWeights: Record<string, number>): Record<string, number> {
  const entries = Object.entries(rawWeights).filter(([, v]) => Number.isFinite(v) && v > 0);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  if (entries.length === 0 || total <= 0) return {};

  const scaled = entries.map(([k, v]) => ({ key: k, scaled: (v / total) * 1000 }));
  const floors = scaled.map((item) => Math.floor(item.scaled));
  let remainder = 1000 - floors.reduce((a, b) => a + b, 0);

  const byFrac = scaled
    .map((item, idx) => ({ idx, frac: item.scaled - floors[idx] }))
    .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : a.idx - b.idx));

  for (let i = 0; i < byFrac.length && remainder > 0; i += 1) {
    floors[byFrac[i].idx] += 1;
    remainder -= 1;
  }

  const out: Record<string, number> = {};
  scaled.forEach((item, idx) => {
    out[item.key] = Number((floors[idx] / 1000).toFixed(3));
  });
  return out;
}

export function normalizeSeverity(severity: string): 'Low' | 'Medium' | 'High' {
  const lower = (severity || '').trim().toLowerCase();
  if (lower === 'critical' || lower === 'high') return 'High';
  if (lower === 'medium' || lower === 'warning') return 'Medium';
  return 'Low';
}

export function normalizeAlertSeverity(severity: string) {
  return severity.trim().toLowerCase() === 'critical' ? 'Critical' : normalizeSeverity(severity);
}

export function classifyConfidence(params: {
  confidence: number;
  signalCount: number;
  uncertaintyReason: string | null;
  isSharedGateway: boolean;
  rssiMarginDb: number | null;
  offlineGatewaysCount: number;
  markovReady?: boolean;
}): { category: ConfidenceCategory; abstentionReason: string | null } {
  if (params.signalCount === 0 || params.confidence <= 0) {
    return {
      category: 'Needs Check',
      abstentionReason: params.uncertaintyReason || 'No fresh telemetry from mapped online gateway',
    };
  }
  if (params.isSharedGateway) {
    return {
      category: 'Needs Check',
      abstentionReason: params.uncertaintyReason || 'Multi-zone shared gateway coverage cannot disambiguate zone',
    };
  }
  if (params.rssiMarginDb !== null && params.rssiMarginDb < GATEWAY_RSSI_MARGIN_DB) {
    return {
      category: 'Needs Check',
      abstentionReason: params.uncertaintyReason || `Ambiguous RSSI separation (${params.rssiMarginDb.toFixed(1)} dB margin)`,
    };
  }
  if (params.confidence < 0.55) {
    return {
      category: 'Needs Check',
      abstentionReason: params.uncertaintyReason || 'Zone confidence below 0.55 reliability floor',
    };
  }
  if (params.confidence >= 0.8 && params.offlineGatewaysCount === 0 && params.markovReady !== false) {
    return { category: 'High', abstentionReason: null };
  }
  return {
    category: 'Medium',
    abstentionReason:
      params.uncertaintyReason ||
      (params.markovReady === false ? 'More route history is needed' : null),
  };
}

export function getSetting<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key) as
    | { value_json: string }
    | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function getBatteryThresholds(): BatteryThresholds {
  const critical = Number(getSetting('alerts.criticalBatteryPercent', BATTERY_CRITICAL_PERCENT));
  const low = Number(getSetting('alerts.lowBatteryPercent', BATTERY_LOW_PERCENT));
  const safeCritical = Number.isFinite(critical) && critical >= 1 && critical <= 50 ? critical : BATTERY_CRITICAL_PERCENT;

  return {
    critical: safeCritical,
    low: Number.isFinite(low) && low >= 5 && low <= 80 && low > safeCritical
      ? low
      : Math.max(BATTERY_LOW_PERCENT, safeCritical + 1),
  };
}

export function createAlertWithCooldown(params: {
  alertType: string;
  severity: 'Low' | 'Medium' | 'High' | 'Critical';
  title: string;
  message: string;
  triggerCondition?: string | null;
  confidenceCategory?: ConfidenceCategory | null;
  assetId?: string | null;
  gatewayId?: string | null;
  beaconId?: string | null;
  zoneId?: number | null;
  cooldownKey: string;
  dataMode: DataMode;
}) {
  const cooldownSec = getSetting<number>('alerts.cooldownSec', 60);
  const groupingEnabled = getSetting<boolean>('alerts.groupingEnabled', true);
  const cutoffIso = new Date(Date.now() - cooldownSec * 1000).toISOString();

  if (groupingEnabled) {
    const existing = db
      .prepare(
        `SELECT id FROM alerts WHERE data_mode = ? AND cooldown_key = ? AND created_at_utc > ? AND status != 'Resolved' LIMIT 1`
      )
      .get(params.dataMode, params.cooldownKey, cutoffIso) as { id: number } | undefined;
    if (existing) {
      return null;
    }
  }

  const normalizedSeverity = normalizeAlertSeverity(params.severity);
  const uid = `ALT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `INSERT INTO alerts (alert_uid, alert_type, severity, title, message, trigger_condition, confidence_category, asset_id, gateway_id, beacon_id, zone_id, status, cooldown_key, created_at_utc, data_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?)`
    )
    .run(
      uid,
      params.alertType,
      normalizedSeverity,
      params.title,
      params.message,
      params.triggerCondition ?? null,
      params.confidenceCategory ?? null,
      params.assetId ?? null,
      params.gatewayId ?? null,
      params.beaconId ?? null,
      params.zoneId ?? null,
      params.cooldownKey,
      now,
      params.dataMode
    );

  const alertRecord = db.prepare('SELECT * FROM alerts WHERE id = ?').get(res.lastInsertRowid);
  realtimeHub.broadcast('alert:created', alertRecord, params.dataMode);
  return alertRecord;
}

function resolveGatewayRow(rawGatewayId: string, dataMode: DataMode) {
  let gw = db
    .prepare('SELECT * FROM gateways WHERE gateway_id = ? AND data_mode = ?')
    .get(rawGatewayId, dataMode) as
    | { id: number; gateway_id: string; assigned_zone_id: number | null; status: string }
    | undefined;

  if (!gw && dataMode === 'LIVE') {
    const stripped = rawGatewayId.replace(/[:-]/g, '').toUpperCase();
    if (stripped.length >= 8) {
      gw = db
        .prepare(
          `SELECT * FROM gateways
           WHERE data_mode = 'LIVE'
             AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?
           LIMIT 1`
        )
        .get(stripped) as
        | { id: number; gateway_id: string; assigned_zone_id: number | null; status: string }
        | undefined;
    }
  }
  return gw;
}

export function logGatewayEvent(params: {
  gatewayId: string;
  eventType: string;
  status: string;
  message: string;
  details?: unknown;
  latencyMs?: number | null;
  dataMode?: DataMode;
}) {
  try {
    db.prepare(
      `INSERT INTO gateway_connection_logs (gateway_id, event_type, status, message, details_json, latency_ms, data_mode, created_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.gatewayId,
      params.eventType,
      params.status,
      params.message,
      params.details !== undefined ? JSON.stringify(params.details) : null,
      params.latencyMs ?? null,
      params.dataMode || 'LIVE',
      new Date().toISOString()
    );
  } catch (err) {
    console.error('Failed to log gateway event:', err);
  }
}

export function recordRejectedPacket(params: {
  gatewayId?: string | null;
  reason: string;
  rawSnippet?: string;
  dataMode?: DataMode;
}) {
  const mode = params.dataMode || 'LIVE';
  const now = new Date().toISOString();
  const targetGwId = params.gatewayId ? resolveGatewayRow(params.gatewayId, mode)?.gateway_id || params.gatewayId : null;
  if (targetGwId) {
    db.prepare(
      `UPDATE gateways
       SET rejected_packets = COALESCE(rejected_packets, 0) + 1,
           last_error_utc = ?,
           connection_error = ?
       WHERE gateway_id = ? AND data_mode = ?`
    ).run(now, params.reason, targetGwId, mode);
    logGatewayEvent({
      gatewayId: targetGwId,
      eventType: 'PACKET_REJECTED',
      status: 'ERROR',
      message: params.reason,
      details: params.rawSnippet ? { snippet: params.rawSnippet.slice(0, 300) } : undefined,
      dataMode: mode,
    });
  } else {
    logGatewayEvent({
      gatewayId: 'UNIDENTIFIED',
      eventType: 'PACKET_REJECTED',
      status: 'ERROR',
      message: params.reason,
      details: params.rawSnippet ? { snippet: params.rawSnippet.slice(0, 300) } : undefined,
      dataMode: mode,
    });
  }
}

export function touchLiveGatewayHeartbeat(rawGatewayId: string, firmwareVersion?: string, sourceReceipt?: string) {
  if (isGatewayIgnored(rawGatewayId)) {
    return rawGatewayId;
  }
  const now = Date.now();
  if (sourceReceipt && !isFreshGatewayApiPacket(sourceReceipt, sourceReceipt, now)) return rawGatewayId;
  const receivedAtUtc = sourceReceipt ?? new Date(now).toISOString();
  let gw = resolveGatewayRow(rawGatewayId, 'LIVE');
  if (!gw) {
    const res = db
      .prepare(
        `INSERT INTO gateways (gateway_id, name, ip_address, protocol, port, status, last_heartbeat_utc, last_success_utc, obs_per_min, firmware_version, data_mode, created_at)
         VALUES (?, ?, 'gao-push', 'HTTP_REST', 443, 'ONLINE', ?, ?, 0, ?, 'LIVE', ?)`
      )
      .run(
        rawGatewayId,
        `GAO BLE Gateway ${rawGatewayId}`,
        receivedAtUtc,
        receivedAtUtc,
        firmwareVersion || 'gao-ble-v1',
        receivedAtUtc
      );
    gw = { id: Number(res.lastInsertRowid), gateway_id: rawGatewayId, assigned_zone_id: null, status: 'ONLINE' };
    logGatewayEvent({
      gatewayId: rawGatewayId,
      eventType: 'AUTO_DISCOVERED_HEARTBEAT',
      status: 'ONLINE',
      message: `Gateway ${rawGatewayId} auto-registered via live heartbeat`,
      dataMode: 'LIVE',
    });
  } else {
    const prevUpper = gw.status.toUpperCase();
    db.prepare(
      `UPDATE gateways
       SET status = 'ONLINE',
           last_heartbeat_utc = ?,
           last_success_utc = ?,
           firmware_version = COALESCE(?, firmware_version),
           connection_error = NULL
       WHERE gateway_id = ? AND data_mode = 'LIVE'`
    ).run(receivedAtUtc, receivedAtUtc, firmwareVersion ?? null, gw.gateway_id);
    if (prevUpper !== 'ONLINE') {
      logGatewayEvent({
        gatewayId: gw.gateway_id,
        eventType: 'HEARTBEAT_ONLINE',
        status: 'ONLINE',
        message: `Gateway ${gw.gateway_id} transitioned from ${gw.status} to ONLINE on heartbeat`,
        dataMode: 'LIVE',
      });
    }
  }
  realtimeHub.broadcast('gateway:status', { gateway_id: gw.gateway_id, status: 'ONLINE' }, 'LIVE');
  return gw.gateway_id;
}

export async function processObservation(input: BleObservationInput, dataMode: DataMode) {
  return processObservationSync(input, dataMode);
}

export function isFreshGatewayApiPacket(observedAt: string, receivedAt: string, now = Date.now()): boolean {
  const limitMs = Math.max(60, getSetting<number>('data.gatewayOfflineSec', GATEWAY_OFFLINE_DEFAULT_SEC) * 2) * 1000;
  return [observedAt, receivedAt].every((stamp) => {
    const age = now - Date.parse(stamp);
    return age >= 0 && age <= limitMs;
  });
}

export function processObservationSync(input: BleObservationInput, dataMode: DataMode) {
  if (!input.beacon_id || !input.gateway_id || !input.ts_utc || typeof input.rssi_dbm !== 'number') {
    throw new Error('Observation requires beacon_id, gateway_id, ts_utc, and numeric rssi_dbm');
  }
  if (dataMode === 'LIVE' && input.is_test_packet) {
    return { status: 'test_packet_validated', beacon_id: input.beacon_id };
  }
  if (dataMode === 'LIVE' && isGatewayIgnored(input.gateway_id)) {
    return { status: 'ignored_gateway', beacon_id: input.beacon_id };
  }

  const parsedTs = new Date(input.ts_utc);
  if (Number.isNaN(parsedTs.getTime())) {
    throw new Error('Invalid ts_utc timestamp');
  }
  const tsUtc = parsedTs.toISOString();
  const nowUtc = new Date().toISOString();
  const receivedAtUtc =
    input.received_at_utc && !Number.isNaN(new Date(input.received_at_utc).getTime())
      ? new Date(input.received_at_utc).toISOString()
      : nowUtc;
  const dedupWindowMs = getSetting<number>('data.dedupWindowMs', 500);

  let gw = resolveGatewayRow(input.gateway_id, dataMode);
  const effectiveGatewayId = gw ? gw.gateway_id : input.gateway_id;

  if (input.skip_exact_duplicate) {
    const exactMatch = db
      .prepare(
        `SELECT id FROM telemetry_ble_observations
         WHERE beacon_id = ? AND gateway_id = ? AND ts_utc = ? AND rssi_dbm = ? AND data_mode = ?
           AND (tag_type = ? OR (tag_type IS NULL AND ? IS NULL))
         LIMIT 1`
      )
      .get(input.beacon_id, effectiveGatewayId, tsUtc, input.rssi_dbm, dataMode, input.tag_type ?? null, input.tag_type ?? null) as { id: number } | undefined;
    if (exactMatch) {
      return { status: 'already_recorded', beacon_id: input.beacon_id };
    }
  }

  // 1. Check duplicate & out-of-order
  const lastObs = db
    .prepare(
      `SELECT ts_utc, rssi_dbm, tag_type FROM telemetry_ble_observations
       WHERE beacon_id = ? AND gateway_id = ? AND data_mode = ?
       ORDER BY ts_utc DESC LIMIT 1`
    )
    .get(input.beacon_id, effectiveGatewayId, dataMode) as { ts_utc: string; rssi_dbm: number; tag_type: number | null } | undefined;

  let isDuplicate = 0;
  let isOutOfOrder = 0;
  let missingPacketsEst = 0;
  if (lastObs) {
    const diffMs = parsedTs.getTime() - new Date(lastObs.ts_utc).getTime();
    if (Math.abs(diffMs) <= dedupWindowMs && lastObs.rssi_dbm === input.rssi_dbm &&
        (input.source !== 'gateway-rest-api' || lastObs.tag_type === (input.tag_type ?? null))) {
      isDuplicate = 1;
    } else if (diffMs < 0) {
      isOutOfOrder = 1;
    } else if (diffMs > 10_000 && !input.is_test_packet && !input.is_historical_backfill) {
      missingPacketsEst = Math.max(0, Math.floor(diffMs / 2000) - 1);
    }
  }

  const isTestInt = input.is_test_packet ? 1 : 0;
  const rawTs = input.raw_timestamp ?? tsUtc;
  const payloadJson = JSON.stringify({
    raw_payload: input.raw_payload ?? null,
    normalized: {
      tag_id: input.beacon_id,
      gateway_id: effectiveGatewayId,
      rssi_dbm: input.rssi_dbm,
      timestamp: tsUtc,
      raw_timestamp: rawTs,
      received_at_utc: receivedAtUtc,
      ...(input.tag_type !== undefined && input.tag_type !== null ? { type: input.tag_type } : {}),
      ...(input.battery !== undefined && input.battery !== null ? { battery: input.battery } : {}),
      ...(input.temp_c !== undefined && input.temp_c !== null ? { temp_c: input.temp_c } : {}),
      ...(input.uuid ? { uuid: input.uuid } : {}),
      ...(input.major !== undefined && input.major !== null ? { major_id: input.major } : {}),
      ...(input.minor !== undefined && input.minor !== null ? { minor_id: input.minor } : {}),
      ...(input.tx_power !== undefined && input.tx_power !== null ? { refpower: input.tx_power } : {}),
      ...(input.accel_x !== undefined && input.accel_x !== null ? { accel_x: input.accel_x, accel_y: input.accel_y, accel_z: input.accel_z } : {}),
    },
    source_endpoint: input.source_endpoint ?? null,
    is_test_packet: Boolean(isTestInt),
    missing_packets_est: missingPacketsEst,
    data_mode: dataMode,
  });

  db.prepare(
    `INSERT INTO raw_ble_observations (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, accel_x, accel_y, accel_z, temp_c, battery, payload_json, is_duplicate, is_out_of_order, is_test_packet, raw_timestamp, tag_type, source_endpoint, data_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.beacon_id,
    effectiveGatewayId,
    tsUtc,
    receivedAtUtc,
    input.rssi_dbm,
    input.accel_x ?? null,
    input.accel_y ?? null,
    input.accel_z ?? null,
    input.temp_c ?? null,
    input.battery ?? null,
    payloadJson,
    isDuplicate,
    isOutOfOrder,
    isTestInt,
    rawTs,
    input.tag_type ?? null,
    input.source_endpoint ?? null,
    dataMode
  );

  if (isDuplicate) {
    return { status: 'deduplicated', beacon_id: input.beacon_id };
  }
  bumpDbMutationEpoch();

  // Determine whether this observation represents fresh live gateway communication
  const globalOfflineSec = getSetting<number>('data.gatewayOfflineSec', GATEWAY_OFFLINE_DEFAULT_SEC);
  const newestObsMs = Math.max(parsedTs.getTime(), new Date(receivedAtUtc).getTime());
  const obsAgeSec = Math.max(0, (Date.now() - newestObsMs) / 1000);
  const freshnessLimitSec = Math.max(60, globalOfflineSec * 2);
  const fromGatewayApi = dataMode === 'LIVE' && input.source === 'gateway-rest-api';
  const isFreshLivePacket =
    fromGatewayApi
      ? isFreshGatewayApiPacket(tsUtc, receivedAtUtc)
      : !input.is_historical_backfill || obsAgeSec <= freshnessLimitSec;
  const liveGwStatus = isFreshLivePacket ? 'ONLINE' : 'OFFLINE';

  // 2. Ensure gateway exists (for LIVE ingestion, auto-register on physical packets; never mark physical gateway ONLINE solely from a UI test packet)
  if (!gw && dataMode === 'LIVE') {
    const res = db
      .prepare(
        `INSERT INTO gateways (gateway_id, name, ip_address, protocol, port, status, last_heartbeat_utc, last_data_utc, last_success_utc, last_rssi, received_packets, obs_per_min, firmware_version, data_mode, created_at)
         VALUES (?, ?, ?, 'HTTP_REST', 443, ?, ?, ?, ?, ?, 1, 1, ?, 'LIVE', ?)`
      )
      .run(
        effectiveGatewayId,
        `Live Gateway ${effectiveGatewayId}`,
        input.source_endpoint ? 'gateway-api' : 'auto-discovered',
        liveGwStatus,
        isFreshLivePacket && !fromGatewayApi ? nowUtc : receivedAtUtc,
        tsUtc,
        receivedAtUtc,
        input.rssi_dbm,
        input.source_endpoint ? 'gateway-rest-api' : input.source === 'gao-ble-gateway' ? 'gao-ble-v1' : 'unknown',
        nowUtc
      );
    gw = { id: Number(res.lastInsertRowid), gateway_id: effectiveGatewayId, assigned_zone_id: null, status: liveGwStatus };
    logGatewayEvent({
      gatewayId: effectiveGatewayId,
      eventType: 'AUTO_DISCOVERED',
      status: liveGwStatus,
      message: `Physical gateway ${effectiveGatewayId} auto-registered from ${input.source_endpoint || 'live ingestion'} (${input.beacon_id}, ${input.rssi_dbm} dBm)`,
      dataMode: 'LIVE',
    });
  }

  if (gw) {
    let obsCount = 0;
    if (!input.is_historical_backfill || isFreshLivePacket) {
      const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
      obsCount = (
        db
          .prepare(
            `SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE gateway_id = ? AND data_mode = ? AND received_at_utc > ?`
          )
          .get(effectiveGatewayId, dataMode, oneMinAgo) as { c: number }
      ).c;
    }

    if (dataMode === 'LIVE') {
      if (isFreshLivePacket) {
        const prevUpper = gw.status.toUpperCase();
        db.prepare(
          `UPDATE gateways
           SET status = 'ONLINE',
               last_heartbeat_utc = CASE WHEN last_heartbeat_utc IS NULL OR last_heartbeat_utc < ? THEN ? ELSE last_heartbeat_utc END,
               last_data_utc = CASE WHEN last_data_utc IS NULL OR last_data_utc < ? THEN ? ELSE last_data_utc END,
               last_success_utc = ?,
               last_rssi = ?,
               received_packets = COALESCE(received_packets, 0) + 1,
               obs_per_min = ?,
               connection_error = NULL
           WHERE gateway_id = ? AND data_mode = 'LIVE'`
        ).run(fromGatewayApi ? receivedAtUtc : nowUtc, fromGatewayApi ? receivedAtUtc : nowUtc, tsUtc, tsUtc, receivedAtUtc, input.rssi_dbm, obsCount, effectiveGatewayId);
        if (prevUpper !== 'ONLINE') {
          logGatewayEvent({
            gatewayId: effectiveGatewayId,
            eventType: 'DATA_ONLINE',
            status: 'ONLINE',
            message: `Gateway ${effectiveGatewayId} transitioned to ONLINE on valid BLE packet (${input.beacon_id})`,
            dataMode: 'LIVE',
          });
          realtimeHub.broadcast('gateway:status', { gateway_id: effectiveGatewayId, status: 'ONLINE' }, 'LIVE');
        }
      } else {
        // Older historical record backfill: update counts & latest data timestamp only if newer, never fake ONLINE status
        db.prepare(
          `UPDATE gateways
           SET received_packets = COALESCE(received_packets, 0) + 1,
               last_data_utc = CASE WHEN last_data_utc IS NULL OR last_data_utc < ? THEN ? ELSE last_data_utc END
           WHERE gateway_id = ? AND data_mode = 'LIVE'`
        ).run(tsUtc, tsUtc, effectiveGatewayId);
      }
    } else if (gw.status.toUpperCase() !== 'OFFLINE') {
      db.prepare(
        `UPDATE gateways
         SET status = 'Online',
             last_heartbeat_utc = ?,
             last_data_utc = ?,
             last_success_utc = ?,
             last_rssi = ?,
             received_packets = COALESCE(received_packets, 0) + 1,
             obs_per_min = ?,
             connection_error = NULL
         WHERE gateway_id = ? AND data_mode = ?`
      ).run(receivedAtUtc, tsUtc, receivedAtUtc, input.rssi_dbm, obsCount, effectiveGatewayId, dataMode);
    }
  }

  // 3. Ensure beacon exists & update health
  const beacon = db
    .prepare('SELECT status, battery_level, last_seen_utc FROM beacons WHERE beacon_id = ? AND data_mode = ?')
    .get(input.beacon_id, dataMode) as { status: string; battery_level: number | null; last_seen_utc: string | null } | undefined;

  const batteryThresholds = getBatteryThresholds();
  const signalStatus = classifyBleSignal(input.rssi_dbm);
  const batteryBand = getBeaconBatteryBand(input.battery, batteryThresholds);
  const needsBattery = batteryBand === 'Low' || batteryBand === 'Critical';
  const imuAvailable =
    input.accel_x !== undefined && input.accel_x !== null ? 1 : 0;

  if (!beacon) {
    db
      .prepare(
        `INSERT INTO beacons (beacon_id, device_model, battery_level, imu_available, status, last_seen_utc, signal_status, last_rssi, last_accel_x, last_accel_y, last_accel_z, last_temp_c, data_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.beacon_id,
        dataMode === 'DEMO' ? 'Demo BLE-IMU Tag v2' : 'Live BLE Beacon',
        input.battery ?? null,
        imuAvailable,
        needsBattery ? 'Low Battery' : 'Active',
        tsUtc,
        signalStatus,
        input.rssi_dbm,
        input.accel_x ?? null,
        input.accel_y ?? null,
        input.accel_z ?? null,
        input.temp_c ?? null,
        dataMode,
        receivedAtUtc
      );
  } else if (!fromGatewayApi || !beacon.last_seen_utc || tsUtc >= beacon.last_seen_utc) {
    const nextBattery = input.battery !== undefined && input.battery !== null ? input.battery : beacon.battery_level;
    const nextStatus =
      beacon.status === 'Maintenance' || beacon.status === 'Retired'
        ? beacon.status
        : nextBattery !== null && nextBattery < batteryThresholds.low
        ? 'Low Battery'
        : 'Active';

    db.prepare(
      `UPDATE beacons SET battery_level = COALESCE(?, battery_level), status = ?, last_seen_utc = ?, signal_status = ?, last_rssi = ?,
       imu_available = CASE WHEN ? = 1 THEN 1 ELSE imu_available END,
       last_accel_x = COALESCE(?, last_accel_x), last_accel_y = COALESCE(?, last_accel_y), last_accel_z = COALESCE(?, last_accel_z),
       last_temp_c = COALESCE(?, last_temp_c)
       WHERE beacon_id = ? AND data_mode = ?`
    ).run(
      input.battery ?? null,
      nextStatus,
      tsUtc,
      signalStatus,
      input.rssi_dbm,
      imuAvailable,
      input.accel_x ?? null,
      input.accel_y ?? null,
      input.accel_z ?? null,
      input.temp_c ?? null,
      input.beacon_id,
      dataMode
    );
  }

  if (fromGatewayApi && (!isFreshLivePacket || isOutOfOrder)) {
    return { status: 'historical_observation', beacon_id: input.beacon_id };
  }

  if (needsBattery && !input.is_test_packet && !isOutOfOrder && !input.is_historical_backfill) {
    const critical = batteryBand === 'Critical';
    const threshold = critical ? batteryThresholds.critical : batteryThresholds.low;
    createAlertWithCooldown({
      alertType: critical ? 'Beacon Critical Battery' : 'Beacon Low Battery',
      severity: critical ? 'Critical' : 'Medium',
      title: `${critical ? 'Critical' : 'Low'} battery on ${input.beacon_id}`,
      message: `Beacon ${input.beacon_id} reported ${input.battery}% battery remaining. ${critical ? 'Replace the battery immediately.' : 'Schedule a battery replacement.'}`,
      triggerCondition: `Battery ${input.battery}% < ${threshold}% threshold`,
      beaconId: input.beacon_id,
      cooldownKey: `${critical ? 'critical_battery' : 'low_battery'}:${input.beacon_id}`,
      dataMode,
    });
  }

  // 4. Lookup assigned asset (skip out-of-order state mutations if strictly older than current last_seen)
  const asset = db
    .prepare('SELECT * FROM assets WHERE beacon_id = ? AND data_mode = ?')
    .get(input.beacon_id, dataMode) as
    | {
        id: number;
        asset_id: string;
        name: string;
        asset_type: string;
        current_zone_id: number | null;
        previous_zone_id: number | null;
        workflow_id: number | null;
        zone_entered_at_utc: string | null;
        last_seen_utc: string | null;
        anomaly_score: number;
      }
    | undefined;

  if (!asset) {
    // Still broadcast raw ingestion for Data Explorer & Gateway monitors unless suppressed for batch ingest
    if (!input.skip_ws_broadcast) {
      realtimeHub.broadcast(
        'observation:raw',
        {
          beacon_id: input.beacon_id,
          gateway_id: effectiveGatewayId,
          ts_utc: tsUtc,
          rssi_dbm: input.rssi_dbm,
          is_test_packet: Boolean(input.is_test_packet),
          proximity_band: input.proximity_band ?? null,
          uuid: input.uuid ?? null,
          major: input.major ?? null,
          minor: input.minor ?? null,
        },
        dataMode
      );
    }
    return { status: 'unassigned_beacon', beacon_id: input.beacon_id };
  }

  // 5. Infer Zone Probabilities from recent 15s window of Online gateways (supports multi-zone shared gateways)
  const windowCutoff = new Date(parsedTs.getTime() - ZONE_SIGNAL_WINDOW_SEC * 1000).toISOString();
  const recentRows = db
    .prepare(
      `SELECT r.gateway_id, AVG(r.rssi_dbm) as avg_rssi, MAX(r.ts_utc) as latest_ts, g.assigned_zone_id, g.status as gw_status
       FROM telemetry_ble_observations r
       JOIN gateways g ON g.gateway_id = r.gateway_id AND g.data_mode = r.data_mode
       WHERE r.beacon_id = ? AND r.data_mode = ? AND r.ts_utc >= ? AND r.is_duplicate = 0
         ${dataMode === 'LIVE' ? 'AND r.ts_utc <= ? AND r.is_out_of_order = 0' : ''}
       GROUP BY r.gateway_id, g.assigned_zone_id, g.status`
    )
    .all(input.beacon_id, dataMode, windowCutoff, ...(dataMode === 'LIVE' ? [tsUtc] : [])) as Array<{
    gateway_id: string;
    avg_rssi: number;
    latest_ts: string;
    assigned_zone_id: number | null;
    gw_status: string;
  }>;

  const gwZonesMap = getGatewayZonesMap(dataMode);
  const enrichedRecent = recentRows.map((r) => ({
    ...r,
    zones: gwZonesMap.get(r.gateway_id) || [],
  }));

  const activeSignals = enrichedRecent.filter((r) => r.zones.length > 0 && r.gw_status.toUpperCase() === 'ONLINE');
  const unmappedRecentCount = enrichedRecent.filter((r) => r.zones.length === 0).length;
  const offlineGatewaysCount = (
    db.prepare("SELECT COUNT(*) as c FROM gateways WHERE data_mode = ? AND UPPER(status) != 'ONLINE'").get(dataMode) as { c: number }
  ).c;

  let estimatedZoneId: number | null = null;
  let confidence = 0;
  let uncertaintyReason: string | null = null;
  let zoneProbs: Record<string, number> = {};
  let isSharedGateway = false;
  let rssiMarginDb: number | null = null;

  if (activeSignals.length > 0) {
    // Softmax over RSSI with temperature scaling (tau = 6 dB) and gentle recency tie-breaker (0.25 dB/s)
    const effectiveSignals = activeSignals
      .map((s) => {
        const latestMs = Date.parse(s.latest_ts) || parsedTs.getTime();
        const ageSec = Math.max(0, (parsedTs.getTime() - latestMs) / 1000);
        return {
          ...s,
          ageSec,
          effectiveRssi: s.avg_rssi - ageSec * 0.25,
        };
      })
      .sort((a, b) => b.effectiveRssi - a.effectiveRssi);

    const maxRssi = Math.max(...effectiveSignals.map((s) => s.effectiveRssi));
    const weights = effectiveSignals.map((s) => Math.exp((s.effectiveRssi - maxRssi) / 6));
    const sumW = weights.reduce((a, b) => a + b, 0);

    const rawZoneWeights: Record<string, number> = {};
    const zoneIdByName = new Map<string, number>();

    effectiveSignals.forEach((s, idx) => {
      const gwWeight = weights[idx] / sumW;
      const perZoneProb = gwWeight / s.zones.length;
      for (const z of s.zones) {
        rawZoneWeights[z.zone_name] = (rawZoneWeights[z.zone_name] || 0) + perZoneProb;
        zoneIdByName.set(z.zone_name, z.zone_id);
      }
    });

    // Guarantee zone probabilities sum strictly to 1.000
    zoneProbs = normalizeProbabilitiesExact(rawZoneWeights);

    let bestZoneName: string | null = null;
    let bestProb = 0;
    for (const [zName, p] of Object.entries(zoneProbs)) {
      if (p > bestProb) {
        bestProb = p;
        bestZoneName = zName;
      }
    }

    estimatedZoneId = bestZoneName ? (zoneIdByName.get(bestZoneName) ?? null) : null;
    confidence = Number(bestProb.toFixed(3));

    // Check shared single-gateway ambiguity or overlapping RSSI signals within 3.5 dB
    const sorted = [...activeSignals].sort((a, b) => b.avg_rssi - a.avg_rssi);
    rssiMarginDb = sorted.length >= 2 ? sorted[0].avg_rssi - sorted[1].avg_rssi : null;
    if (activeSignals.length === 1 && activeSignals[0].zones.length > 1) {
      isSharedGateway = true;
      const n = activeSignals[0].zones.length;
      confidence = Math.min(confidence, Number((1 / n).toFixed(3)));
      uncertaintyReason = `Shared gateway (${activeSignals[0].gateway_id}) is mapped across ${n} zones (${activeSignals[0].zones.map((z) => z.zone_name).join(', ')}) — cannot isolate one sub-zone without per-zone gateways`;
    } else if (rssiMarginDb !== null && rssiMarginDb < GATEWAY_RSSI_MARGIN_DB) {
      confidence = Math.min(confidence, 0.54);
      const z0 = sorted[0].zones.map((z) => z.zone_name).join('/');
      const z1 = sorted[1].zones.map((z) => z.zone_name).join('/');
      uncertaintyReason = `Overlapping RSSI signals (${z0}: ${sorted[0].avg_rssi.toFixed(0)} dBm vs ${z1}: ${sorted[1].avg_rssi.toFixed(0)} dBm)`;
    } else if (dataMode === 'LIVE' && activeSignals.length === 1 &&
      [...gwZonesMap.entries()].some(([gatewayId, mappings]) =>
        gatewayId !== activeSignals[0].gateway_id && mappings.some(zone => zone.zone_id !== estimatedZoneId))) {
      confidence = Math.min(confidence, OPERATOR_ZONE_CONFIDENCE_FLOOR - 0.01);
      uncertaintyReason = 'Only one mapped gateway heard this tag recently; other configured zones lack current signal evidence.';
    } else if (dataMode === 'LIVE' && sorted[0].zones.length > 1 &&
      sorted[0].zones.some(zone => zone.zone_id !== estimatedZoneId && Math.abs((zoneProbs[zone.zone_name] ?? 0) - bestProb) < 0.01)) {
      isSharedGateway = true;
      uncertaintyReason = 'The strongest gateway covers ' + sorted[0].zones.map(zone => zone.zone_name).join(' / ') +
        '; their signal estimates are tied.';
    } else if (offlineGatewaysCount > 0) {
      confidence = Math.min(confidence, 0.68);
      uncertaintyReason = `${offlineGatewaysCount} gateway(s) offline — reduced multi-gateway triangulation confidence`;
    }
  } else {
    estimatedZoneId = null;
    confidence = 0;
    uncertaintyReason =
      unmappedRecentCount > 0
        ? 'Insufficient gateway-to-zone mapping: reporting gateway is not assigned to a zone.'
        : `No active online gateway assigned to a zone has reported within ${ZONE_SIGNAL_WINDOW_SEC}s`;
  }

  // Movement status from IMU magnitude if available
  let movementStatus: 'Stationary' | 'Moving' | 'Irregular' | 'Unknown' = 'Unknown';
  let imuIrregular = false;
  if (input.accel_x !== undefined && input.accel_x !== null && input.accel_y !== undefined && input.accel_y !== null && input.accel_z !== undefined && input.accel_z !== null) {
    const mag = Math.sqrt(input.accel_x ** 2 + input.accel_y ** 2 + input.accel_z ** 2);
    const dynamicAccel = Math.abs(mag - 9.81);
    if (dynamicAccel > 4.2) {
      movementStatus = 'Irregular';
      imuIrregular = true;
    } else if (dynamicAccel > 0.35) {
      movementStatus = 'Moving';
    } else {
      movementStatus = 'Stationary';
    }
  }

  // 6. Determine Zone Transition & Dwell
  const nowZone = estimatedZoneId
    ? (db.prepare('SELECT * FROM zones WHERE id = ?').get(estimatedZoneId) as
        | { id: number; name: string; zone_type: string; expected_dwell_sec: number; max_dwell_sec: number }
        | undefined)
    : undefined;
  const prevZone = asset.current_zone_id
    ? (db.prepare('SELECT * FROM zones WHERE id = ?').get(asset.current_zone_id) as
        | { id: number; name: string; zone_type: string; expected_dwell_sec: number; max_dwell_sec: number }
        | undefined)
    : undefined;

  const isZoneChanged =
    estimatedZoneId !== null &&
    estimatedZoneId !== asset.current_zone_id &&
    confidence >= ZONE_TRANSITION_CONFIDENCE &&
    !isOutOfOrder;

  let zoneEnteredAt = asset.zone_entered_at_utc || tsUtc;
  let prevZoneId = asset.previous_zone_id;
  let currentZoneId = asset.current_zone_id;
  let dwellSec = Math.max(0, Math.round((parsedTs.getTime() - new Date(zoneEnteredAt).getTime()) / 1000));
  let transitionLabel = nowZone ? `Observed in ${nowZone.name}` : 'Zone Uncertain';

  if (isZoneChanged && nowZone) {
    const prevDwell = asset.current_zone_id
      ? Math.max(0, Math.round((parsedTs.getTime() - new Date(zoneEnteredAt).getTime()) / 1000))
      : 0;
    prevZoneId = asset.current_zone_id;
    currentZoneId = estimatedZoneId;
    zoneEnteredAt = tsUtc;
    dwellSec = 0;
    transitionLabel = prevZone ? `${prevZone.name} -> ${nowZone.name}` : `Entered ${nowZone.name}`;

    // Check expected workflow transition
    const workflow = asset.workflow_id
      ? (db.prepare('SELECT * FROM workflows WHERE id = ?').get(asset.workflow_id) as
          | { id: number; expected_sequence_json: string; sla_threshold_sec: number }
          | undefined)
      : undefined;
    const expectedSeq: string[] = workflow ? JSON.parse(workflow.expected_sequence_json) : ['Receiving', 'Storage', 'Dispatch'];

    let isExpected = 1;
    if (prevZone) {
      const prevIdx = expectedSeq.indexOf(prevZone.name);
      const nextIdx = expectedSeq.indexOf(nowZone.name);
      if (nextIdx !== prevIdx + 1) {
        isExpected = 0;
      }
    }

    db.prepare(
      `INSERT INTO movement_history (asset_id, from_zone_id, to_zone_id, transition_ts_utc, dwell_in_prev_sec, confidence, is_expected, data_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(asset.asset_id, prevZoneId, currentZoneId, tsUtc, prevDwell, confidence, isExpected, dataMode);

    if (prevZone && nowZone) {
      recordMarkovTransition(dataMode, prevZone.zone_type || prevZone.name, nowZone.zone_type || nowZone.name, tsUtc);
    }
  }

  const preScoreMarkov = nowZone
    ? scoreMarkovTransition(dataMode, prevZone?.zone_type || prevZone?.name, nowZone.zone_type || nowZone.name)
    : null;
  const confMeta = classifyConfidence({
    confidence,
    signalCount: activeSignals.length,
    uncertaintyReason,
    isSharedGateway,
    rssiMarginDb,
    offlineGatewaysCount,
    markovReady: preScoreMarkov?.ready,
  });

  // Upsert asset_zone_states
  db.prepare(
    `INSERT INTO asset_zone_states (asset_id, current_zone_id, previous_zone_id, entered_at_utc, dwell_sec, zone_probabilities_json, confidence, confidence_category, uncertainty_reason, location_uncertainty, updated_at_utc, data_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_id, data_mode) DO UPDATE SET
       current_zone_id = excluded.current_zone_id,
       previous_zone_id = excluded.previous_zone_id,
       entered_at_utc = excluded.entered_at_utc,
       dwell_sec = excluded.dwell_sec,
       zone_probabilities_json = excluded.zone_probabilities_json,
       confidence = excluded.confidence,
       confidence_category = excluded.confidence_category,
       uncertainty_reason = excluded.uncertainty_reason,
       location_uncertainty = excluded.location_uncertainty,
       updated_at_utc = excluded.updated_at_utc`
  ).run(
    asset.asset_id,
    currentZoneId,
    prevZoneId,
    zoneEnteredAt,
    dwellSec,
    JSON.stringify(zoneProbs),
    confidence,
    confMeta.category,
    uncertaintyReason,
    confMeta.abstentionReason,
    receivedAtUtc,
    dataMode
  );

  // Normalized event record
  const eventUid = `EVT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  db.prepare(
    `INSERT INTO normalized_events (event_uid, asset_id, beacon_id, gateway_id, estimated_zone_id, zone_probabilities_json, zone_confidence, previous_zone_id, transition_label, dwell_duration_sec, ts_utc, data_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    eventUid,
    asset.asset_id,
    input.beacon_id,
    input.gateway_id,
    currentZoneId,
    JSON.stringify(zoneProbs),
    confidence,
    prevZoneId,
    transitionLabel,
    dwellSec,
    tsUtc,
    dataMode
  );

  // 7. AI Function 1 (P0): Route & Sequence Anomaly Detection (Markov + Deterministic Rules)
  const aiEnabled = getSetting<boolean>('ai.anomalyDetectionEnabled', true);
  const anomalyThreshold = getSetting<number>('ai.anomalyThreshold', WORKFLOW_ANOMALY_DEFAULT_SCORE);
  let assetAnomalyScore = Math.max(4, Math.round(asset.anomaly_score * 0.92));
  let assetAnomalyStatus: 'Normal' | 'Warning' | 'Anomaly' | 'Critical' = 'Normal';

  const workflow = asset.workflow_id
    ? (db.prepare('SELECT * FROM workflows WHERE id = ?').get(asset.workflow_id) as
        | { id: number; expected_sequence_json: string; expected_dwell_json: string; sla_threshold_sec: number }
        | undefined)
    : undefined;
  const expectedSeq: string[] = workflow ? JSON.parse(workflow.expected_sequence_json) : ['Receiving', 'Storage', 'Dispatch'];

  // Gather recent route history for this asset
  const recentMoves = db
    .prepare(
      `SELECT z.name as zone_name FROM movement_history m
       LEFT JOIN zones z ON z.id = m.to_zone_id
       WHERE m.asset_id = ? AND m.data_mode = ?
       ORDER BY m.transition_ts_utc DESC, m.id DESC LIMIT 12`
    )
    .all(asset.asset_id, dataMode) as Array<{ zone_name: string | null }>;
  const actualRoute = recentMoves.reverse().map((m) => m.zone_name || 'Unknown');

  const assetObsCount = (
    db
      .prepare('SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = ? AND is_duplicate = 0')
      .get(input.beacon_id, dataMode) as { c: number }
  ).c;

  if (aiEnabled && nowZone && assetObsCount >= 2) {
    let detectedType: string | null = null;
    let detectedCategory = 'Route Sequence';
    let markovScore = 0;
    let rulesScore = 0;
    let explanation = '';
    let triggerCondition = '';
    let recommendedAction = 'Monitor asset telemetry.';
    let expectedZoneId: number | null = currentZoneId;
    let markovUsed = false;
    let markovAbstention: string | null = null;

    if (isZoneChanged && prevZone && preScoreMarkov) {
      const markovEval = preScoreMarkov;
      markovAbstention = markovEval.abstention_reason;

      const markovDetailText = markovEval.ready
        ? 'based on recorded route history'
        : 'based on the configured workflow';

      if (markovEval.ready && markovEval.markov_score !== null) {
        markovScore = markovEval.markov_score;
        markovUsed = true;
      }

      const prevIdx = expectedSeq.indexOf(prevZone.name);
      const currIdx = expectedSeq.indexOf(nowZone.name);

      if (currIdx !== -1 && prevIdx !== -1 && currIdx < prevIdx) {
        detectedType = 'Unexpected Return';
        detectedCategory = 'Sequence Regression';
        rulesScore = 90;
        triggerCondition = `Backward workflow transition from ${prevZone.name} to ${nowZone.name}`;
        explanation = `Asset returned backward from ${prevZone.name} to ${nowZone.name} (${markovDetailText}).`;
        recommendedAction = 'Verify whether cart was rejected at inspection or diverted manually.';
        const nextExpName = expectedSeq[Math.min(prevIdx + 1, expectedSeq.length - 1)];
        const expRow = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(nextExpName, dataMode) as { id: number } | undefined;
        expectedZoneId = expRow?.id ?? null;
      } else if (currIdx !== -1 && prevIdx !== -1 && currIdx > prevIdx + 1) {
        detectedType = 'Out-of-Sequence Dispatch';
        detectedCategory = 'Skipped Stage';
        rulesScore = 88;
        triggerCondition = `Skipped workflow stage ${prevZone.name} -> ${nowZone.name} (expected ${expectedSeq[prevIdx + 1]})`;
        explanation = `Asset moved directly from ${prevZone.name} to ${nowZone.name}, skipping intermediate stage(s) in ${expectedSeq.join(' → ')} (${markovDetailText}).`;
        recommendedAction = 'Hold dispatch release and verify inventory scan completion.';
        const nextExpName = expectedSeq[prevIdx + 1];
        const expRow = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(nextExpName, dataMode) as { id: number } | undefined;
        expectedZoneId = expRow?.id ?? null;
      } else if (currIdx === -1) {
        detectedType = 'Route Deviation';
        detectedCategory = 'Unexpected Detour';
        rulesScore = 85;
        triggerCondition = `Zone "${nowZone.name}" outside configured sequence [${expectedSeq.join(', ')}]`;
        explanation = `Asset entered non-standard zone ${nowZone.name} outside configured workflow (${expectedSeq.join(' → ')}; ${markovDetailText}).`;
        recommendedAction = 'Inspect detour cause and redirect asset to Storage or Dispatch.';
      } else if (actualRoute.filter((z) => z === nowZone.name).length > 1) {
        detectedType = 'Repeated Zone Visit';
        detectedCategory = 'Looping';
        rulesScore = 76;
        triggerCondition = `Duplicate visit to ${nowZone.name} within active cycle`;
        explanation = `Asset visited ${nowZone.name} multiple times in current cycle (${actualRoute.join(' → ')}; ${markovDetailText}).`;
        recommendedAction = 'Confirm staging handoff and clear duplicate cart loop.';
      } else if (markovEval.ready && markovScore >= anomalyThreshold) {
        detectedType = 'Rare Markov Transition';
        detectedCategory = 'Statistical Route Anomaly';
        rulesScore = 35;
        triggerCondition = `This transition is unusual in recorded route history`;
        explanation = `Observed transition ${prevZone.name} -> ${nowZone.name} has low empirical frequency (${markovDetailText}).`;
        recommendedAction = 'Review whether workflow routing changed intentionally or asset was misrouted.';
      }
    } else if (dwellSec > nowZone.max_dwell_sec && nowZone.name !== 'Dispatch') {
      detectedType = 'Extended Dwell';
      detectedCategory = 'Dwell Overrun';
      rulesScore = Math.min(95, Math.round(65 + ((dwellSec - nowZone.max_dwell_sec) / nowZone.max_dwell_sec) * 30));
      triggerCondition = `Dwell ${dwellSec}s > max_dwell_sec ${nowZone.max_dwell_sec}s in ${nowZone.name}`;
      explanation = `Asset has dwelled ${dwellSec}s in ${nowZone.name}, exceeding configured max dwell of ${nowZone.max_dwell_sec}s.`;
      recommendedAction = 'Check aisle congestion or assign operator to expedite transfer.';
    } else if (imuIrregular) {
      detectedType = 'Irregular Movement';
      detectedCategory = 'Sensor Telemetry';
      rulesScore = 78;
      triggerCondition = `Dynamic accelerometer magnitude delta > 4.2 m/s² on ${input.beacon_id}`;
      explanation = `High dynamic accelerometer variance detected on ${input.beacon_id} (${dataMode === 'DEMO' ? 'Simulated IMU' : 'Measured IMU'}).`;
      recommendedAction = 'Inspect cart handling and confirm beacon mounting stability.';
    }

    if (detectedType) {
      const compositeScore = markovUsed
        ? Math.round(0.55 * markovScore + 0.45 * rulesScore)
        : Math.round(rulesScore);
      assetAnomalyScore = Math.max(assetAnomalyScore, compositeScore);

      if (compositeScore >= anomalyThreshold) {
        const severity: 'Low' | 'Medium' | 'High' =
          compositeScore >= 75 ? 'High' : compositeScore >= 45 ? 'Medium' : 'Low';
        assetAnomalyStatus = severity === 'High' ? 'Anomaly' : 'Warning';

        const recentAnomCutoff = new Date(Date.now() - 45_000).toISOString();
        const existingAnom = db
          .prepare(
            `SELECT id FROM anomalies WHERE asset_id = ? AND anomaly_type = ? AND data_mode = ? AND status IN ('Open', 'Acknowledged', 'Under Investigation') AND detection_ts_utc > ? LIMIT 1`
          )
          .get(asset.asset_id, detectedType, dataMode, recentAnomCutoff) as { id: number } | undefined;

        if (!existingAnom) {
          const anomUid = `ANM-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
          const combinedUncertainty = [confMeta.abstentionReason, markovAbstention].filter(Boolean).join(' | ') || null;
          const modelLabel = markovUsed ? `${MARKOV_MODEL_VERSION} + rules-v1.0` : 'rules-v1.0 (markov-learning)';
          const res = db
            .prepare(
              `INSERT INTO anomalies (anomaly_uid, asset_id, anomaly_type, category, detection_ts_utc, current_zone_id, expected_zone_id, expected_route_json, actual_route_json, anomaly_score, markov_score, rules_score, severity, status, model_version, explanation, trigger_condition, confidence_score, confidence_category, abstention_reason, supporting_obs_json, uncertainty_note, recommended_action, data_mode)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              anomUid,
              asset.asset_id,
              detectedType,
              detectedCategory,
              tsUtc,
              currentZoneId,
              expectedZoneId,
              JSON.stringify(expectedSeq),
              JSON.stringify(actualRoute),
              compositeScore,
              markovScore,
              rulesScore,
              severity,
              modelLabel,
              explanation,
              triggerCondition,
              confidence,
              confMeta.category,
              combinedUncertainty,
              JSON.stringify([{ beacon_id: input.beacon_id, gateway_id: input.gateway_id, rssi_dbm: input.rssi_dbm, ts_utc: tsUtc }]),
              combinedUncertainty,
              recommendedAction,
              dataMode
            );
          const anomRecord = db.prepare('SELECT * FROM anomalies WHERE id = ?').get(res.lastInsertRowid);
          realtimeHub.broadcast('anomaly:detected', anomRecord, dataMode);

          createAlertWithCooldown({
            alertType: detectedType,
            severity,
            title: `${detectedType}: ${asset.asset_id}`,
            message: explanation,
            triggerCondition,
            confidenceCategory: confMeta.category,
            assetId: asset.asset_id,
            beaconId: input.beacon_id,
            gatewayId: input.gateway_id,
            zoneId: currentZoneId,
            cooldownKey: `anomaly:${asset.asset_id}:${detectedType}`,
            dataMode,
          });
        }
      }
    }
  }

  if (assetAnomalyStatus === 'Normal' && assetAnomalyScore >= 40) {
    assetAnomalyStatus = 'Warning';
  }

  // 8. AI Function 2 (P0): Dwell Time & Dispatch ETA Prediction
  const etaModelRow = db
    .prepare("SELECT status, is_active FROM model_versions WHERE version = 'eta-baseline-v1.1'")
    .get() as { status: string; is_active: number } | undefined;
  const etaEnabled =
    getSetting<boolean>('ai.etaPredictionEnabled', true) &&
    (etaModelRow ? (Boolean(etaModelRow.is_active) && etaModelRow.status !== 'Archived') : true);
  let workflowStatus: string = nowZone ? `In ${nowZone.name}` : 'Idle';

  if (etaEnabled) {
    // A weak reading can suggest another zone without establishing that the cart moved.
    const etaZone = dataMode === 'LIVE' && nowZone && nowZone.id !== currentZoneId ? prevZone : nowZone;
    const etaResult = computeAndStoreEtaForAsset({
      assetId: asset.asset_id,
      nowZone: etaZone || null,
      currentZoneId,
      assetObsCount,
      dwellSec,
      workflow: workflow || null,
      expectedSeq,
      hasRecentMoves: recentMoves.length > 0,
      uncertaintyReason,
      confCategory: confMeta.category,
      parsedTsMs: parsedTs.getTime(),
      receivedAtUtc,
      dataMode,
    });

    if (etaResult.delayRisk === 'High' && assetAnomalyStatus === 'Normal') {
      workflowStatus = 'Delayed';
      createAlertWithCooldown({
        alertType: 'Potential Dispatch Delay',
        severity: 'High',
        title: `Dispatch delay risk: ${asset.asset_id}`,
        message: `${asset.asset_id} in ${etaZone?.name || 'Zone'} has ${etaResult.slaStatus} SLA status. ${etaResult.reason}`,
        triggerCondition: `DelayRisk=${etaResult.delayRisk}, SLA=${etaResult.slaStatus} (predicted=${etaResult.predictedTotal}s vs sla=${etaResult.slaSec}s)`,
        confidenceCategory: confMeta.category,
        assetId: asset.asset_id,
        zoneId: currentZoneId,
        cooldownKey: `delay:${asset.asset_id}`,
        dataMode,
      });
    } else if (assetAnomalyStatus === 'Anomaly') {
      workflowStatus = 'Anomaly';
    }
  } else if (assetAnomalyStatus === 'Anomaly') {
    workflowStatus = 'Anomaly';
  }

  // 9. Update Asset Master Row
  db.prepare(
    `UPDATE assets SET
       current_zone_id = ?,
       previous_zone_id = ?,
       workflow_status = ?,
       battery_level = COALESCE(?, battery_level),
       zone_confidence = ?,
       confidence_category = ?,
       uncertainty_reason = ?,
       location_uncertainty = ?,
       zone_entered_at_utc = ?,
       last_seen_utc = ?,
       last_rssi = ?,
       movement_status = ?,
       anomaly_status = ?,
       anomaly_score = ?
     WHERE asset_id = ? AND data_mode = ?`
  ).run(
    currentZoneId,
    prevZoneId,
    workflowStatus,
    input.battery ?? null,
    confidence,
    confMeta.category,
    uncertaintyReason,
    confMeta.abstentionReason,
    zoneEnteredAt,
    tsUtc,
    input.rssi_dbm,
    movementStatus,
    assetAnomalyStatus,
    assetAnomalyScore,
    asset.asset_id,
    dataMode
  );

  // 10. Periodically update Congestion Forecasts (P1 Modular)
  if (!input.skip_congestion_update) {
    updateCongestionSnapshot(dataMode);
  }

  if (!input.skip_ws_broadcast) {
    realtimeHub.broadcast(
      'telemetry:updated',
      {
        asset_id: asset.asset_id,
        beacon_id: input.beacon_id,
        gateway_id: input.gateway_id,
        zone_id: currentZoneId,
        zone_name: nowZone?.name ?? null,
        confidence,
        rssi_dbm: input.rssi_dbm,
        ts_utc: tsUtc,
        transition: isZoneChanged ? transitionLabel : null,
      },
      dataMode
    );
  }

  return {
    status: 'processed',
    event_uid: eventUid,
    asset_id: asset.asset_id,
    estimated_zone: nowZone?.name ?? null,
    confidence,
    transition: isZoneChanged ? transitionLabel : null,
  };
}

interface EtaComputationParams {
  assetId: string;
  nowZone: { id: number; name: string; expected_dwell_sec: number; max_dwell_sec: number } | null;
  currentZoneId: number | null;
  assetObsCount: number;
  dwellSec: number;
  workflow: { id: number; expected_sequence_json: string; expected_dwell_json: string; sla_threshold_sec: number } | null;
  expectedSeq: string[];
  hasRecentMoves: boolean;
  uncertaintyReason: string | null;
  confCategory: ConfidenceCategory;
  parsedTsMs: number;
  receivedAtUtc: string;
  dataMode: DataMode;
}

function computeAndStoreEtaForAsset(params: EtaComputationParams): {
  delayRisk: 'Low' | 'Medium' | 'High' | 'Data Insufficient';
  slaStatus: 'On Track' | 'At Risk' | 'Breached' | 'Data Insufficient';
  reason: string;
  predictedTotal: number;
  slaSec: number;
} {
  const {
    assetId,
    nowZone,
    currentZoneId,
    assetObsCount,
    dwellSec,
    workflow,
    expectedSeq,
    hasRecentMoves,
    uncertaintyReason,
    parsedTsMs,
    receivedAtUtc,
    dataMode,
  } = params;

  if (!nowZone || assetObsCount < 2) {
    const insuffReason = !nowZone
      ? 'Data Insufficient: Tag observed via unmapped gateway; assign gateway to a warehouse zone before predicting ETA.'
      : `Data Insufficient: Need at least 2 mapped-zone observations (${assetObsCount}/2) to compute ETA.`;
    db.prepare(
      `INSERT INTO eta_predictions (asset_id, current_zone_id, predicted_dispatch_sec, interval_low_sec, interval_high_sec, estimated_arrival_utc, delay_risk, sla_status, reason, model_version, is_baseline_estimate, is_data_insufficient, feature_snapshot_json, updated_at_utc, data_mode)
       VALUES (?, ?, -1, 0, 0, ?, 'Data Insufficient', 'Data Insufficient', ?, 'eta-baseline-v1.1', 1, 1, ?, ?, ?)
       ON CONFLICT(asset_id, data_mode) DO UPDATE SET
         current_zone_id = excluded.current_zone_id,
         predicted_dispatch_sec = excluded.predicted_dispatch_sec,
         interval_low_sec = excluded.interval_low_sec,
         interval_high_sec = excluded.interval_high_sec,
         estimated_arrival_utc = excluded.estimated_arrival_utc,
         delay_risk = excluded.delay_risk,
         sla_status = excluded.sla_status,
         reason = excluded.reason,
         is_data_insufficient = 1,
         feature_snapshot_json = excluded.feature_snapshot_json,
         updated_at_utc = excluded.updated_at_utc`
    ).run(
      assetId,
      currentZoneId,
      receivedAtUtc,
      insuffReason,
      JSON.stringify({ dwellSec, assetObsCount, mappedZone: Boolean(nowZone) }),
      receivedAtUtc,
      dataMode
    );
    return {
      delayRisk: 'Data Insufficient',
      slaStatus: 'Data Insufficient',
      reason: insuffReason,
      predictedTotal: 0,
      slaSec: workflow?.sla_threshold_sec ?? 720,
    };
  }

  const slaSec = workflow?.sla_threshold_sec ?? 720;
  const expectedDwellMap: Record<string, number> = workflow
    ? JSON.parse(workflow.expected_dwell_json)
    : { Receiving: 180, Storage: 300, Dispatch: 120 };

  const minCompletedCycles = Math.max(1, Math.round(getSetting<number>('ai.etaMinCompletedCycles', 20)));
  const queueLoadThreshold = Math.max(1, Math.round(getSetting<number>('ai.etaQueueLoadThreshold', 2)));
  const queuePenaltyPerAsset = Math.max(0, Math.min(1, getSetting<number>('ai.etaQueuePenaltyPerAsset', 0.14)));
  const uncertaintyFactor = Math.max(0.05, Math.min(0.95, getSetting<number>('ai.etaUncertaintyFactor', 0.25)));
  const slaWarningRatio = Math.max(0.5, Math.min(1, getSetting<number>('ai.etaSlaWarningRatio', 0.85)));

  const history = learnRemainingTime(dataMode, workflow?.id ?? null, nowZone.name, dwellSec, minCompletedCycles, parsedTsMs);
  const isBaselineEstimate = history.seconds === null ? 1 : 0;

  const zoneOccupancy = (
    db
      .prepare('SELECT COUNT(*) as c FROM assets WHERE current_zone_id = ? AND data_mode = ?')
      .get(currentZoneId, dataMode) as { c: number }
  ).c;
  const queueMultiplier =
    zoneOccupancy > queueLoadThreshold
      ? 1 + (zoneOccupancy - queueLoadThreshold) * queuePenaltyPerAsset
      : 1.0;

  const currentIdx = expectedSeq.indexOf(nowZone.name);
  const receivingStageForecast = dataMode === 'LIVE' && currentIdx >= 0 &&
    nowZone.name === 'Receiving' && expectedSeq[currentIdx + 1] === 'Storage'
    ? forecastReceivingToStorage(dwellSec, parsedTsMs)
    : null;
  let stageSampleCount = 0;
  let remainingSec = 0;
  let reason = '';

  if (nowZone.name === 'Dispatch') {
    remainingSec = 0;
    reason = 'Asset has reached Dispatch destination zone.';
  } else {
    const expectedCurrDwell = (expectedDwellMap[nowZone.name] ?? nowZone.expected_dwell_sec) * queueMultiplier;
    const remainingInCurrent = Math.max(25, Math.round(expectedCurrDwell - dwellSec));
    const stage = history.seconds === null && currentIdx >= 0 && expectedSeq[currentIdx + 1]
      ? learnStageDwell(dataMode, workflow?.id ?? null, nowZone.name, expectedSeq[currentIdx + 1], dwellSec, minCompletedCycles, parsedTsMs)
      : null;
    stageSampleCount = stage?.seconds != null ? stage.sampleCount : 0;
    const calibratedCurrent = stage?.seconds != null
      ? Math.max(1, Math.round(stage.seconds * queueMultiplier)) : remainingInCurrent;
    let downstreamSec = 0;
    const startIdx = currentIdx >= 0 ? currentIdx + 1 : 1;
    for (let i = startIdx; i < expectedSeq.length - 1; i++) {
      const laterStage = history.seconds === null
        ? learnStageDwell(dataMode, workflow?.id ?? null, expectedSeq[i], expectedSeq[i + 1], 0, minCompletedCycles, parsedTsMs)
        : null;
      stageSampleCount = Math.max(stageSampleCount, laterStage?.seconds != null ? laterStage.sampleCount : 0);
      downstreamSec += laterStage?.seconds ?? expectedDwellMap[expectedSeq[i]] ?? 240;
    }
    remainingSec = history.seconds === null
      ? Math.round(calibratedCurrent + downstreamSec)
      : Math.max(1, Math.round(history.seconds * queueMultiplier));

    if (dwellSec > nowZone.max_dwell_sec) {
      reason = `Longer-than-usual ${nowZone.name} dwell (${dwellSec}s vs ${nowZone.max_dwell_sec}s max).`;
    } else if (zoneOccupancy > queueLoadThreshold) {
      reason = `Zone queue load (${zoneOccupancy} assets in ${nowZone.name}) extending estimated turnaround.`;
    } else {
      reason = `Nominal progression in ${nowZone.name}; ${dwellSec}s elapsed.`;
    }
  }

  const totalElapsed = hasRecentMoves ? dwellSec + (currentIdx > 0 ? 180 : 0) : dwellSec;
  const predictedTotal = totalElapsed + remainingSec;
  const delayRisk: 'Low' | 'Medium' | 'High' =
    remainingSec === 0
      ? 'Low'
      : dwellSec > nowZone.max_dwell_sec || predictedTotal > slaSec
      ? 'High'
      : predictedTotal > slaSec * slaWarningRatio || zoneOccupancy > queueLoadThreshold
      ? 'Medium'
      : 'Low';

  const slaStatus: 'On Track' | 'At Risk' | 'Breached' =
    predictedTotal > slaSec * 1.15
      ? 'Breached'
      : delayRisk === 'High' || delayRisk === 'Medium'
      ? 'At Risk'
      : 'On Track';

  const intervalLow = history.interval ? Math.round(history.interval[0] * queueMultiplier)
    : Math.max(0, Math.round(remainingSec * Math.max(0.1, 1 - uncertaintyFactor)));
  const intervalHigh = history.interval ? Math.round(history.interval[1] * queueMultiplier + (uncertaintyReason ? 60 : 0))
    : Math.round(remainingSec * (1 + uncertaintyFactor * 1.25) + (uncertaintyReason ? 60 : 0));
  const estArrival = new Date(parsedTsMs + remainingSec * 1000).toISOString();

  db.prepare(
    `INSERT INTO eta_predictions (asset_id, current_zone_id, predicted_dispatch_sec, interval_low_sec, interval_high_sec, estimated_arrival_utc, delay_risk, sla_status, reason, model_version, is_baseline_estimate, is_data_insufficient, feature_snapshot_json, updated_at_utc, data_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'eta-baseline-v1.1', ?, 0, ?, ?, ?)
     ON CONFLICT(asset_id, data_mode) DO UPDATE SET
       current_zone_id = excluded.current_zone_id,
       predicted_dispatch_sec = excluded.predicted_dispatch_sec,
       interval_low_sec = excluded.interval_low_sec,
       interval_high_sec = excluded.interval_high_sec,
       estimated_arrival_utc = excluded.estimated_arrival_utc,
       delay_risk = excluded.delay_risk,
       sla_status = excluded.sla_status,
       reason = excluded.reason,
       is_baseline_estimate = excluded.is_baseline_estimate,
       is_data_insufficient = 0,
       feature_snapshot_json = excluded.feature_snapshot_json,
       updated_at_utc = excluded.updated_at_utc`
  ).run(
    assetId,
    currentZoneId,
    remainingSec,
    intervalLow,
    intervalHigh,
    estArrival,
    delayRisk,
    slaStatus,
    reason,
    isBaselineEstimate,
    JSON.stringify({
      dwellSec,
      zoneOccupancy,
      trainingSampleCount: history.sampleCount,
      stageSampleCount,
      receivingStageForecast,
      ...(dataMode === 'LIVE' ? {
        timeOfDayUsed: history.timeOfDayUsed,
        empiricalInterval: history.interval !== null,
        earlySlaWarning: nowZone.name !== 'Dispatch' && dwellSec < nowZone.max_dwell_sec && predictedTotal > slaSec,
      } : {}),
    }),
    receivedAtUtc,
    dataMode
  );

  return { delayRisk, slaStatus, reason, predictedTotal, slaSec };
}

export function recomputeAllEtaPredictions(dataMode: DataMode): {
  updatedCount: number;
  completedCyclesCount: number;
  enabled: boolean;
} {
  const etaModelRow = db
    .prepare("SELECT status, is_active FROM model_versions WHERE version = 'eta-baseline-v1.1'")
    .get() as { status: string; is_active: number } | undefined;
  const enabled =
    getSetting<boolean>('ai.etaPredictionEnabled', true) &&
    (etaModelRow ? (Boolean(etaModelRow.is_active) && etaModelRow.status !== 'Archived') : true);
  const completedCyclesCount = countCompletedCycles(dataMode);

  if (!enabled) {
    return { updatedCount: 0, completedCyclesCount, enabled: false };
  }

  const assets = db
    .prepare('SELECT * FROM assets WHERE data_mode = ?')
    .all(dataMode) as Array<{
    asset_id: string;
    beacon_id: string | null;
    workflow_id: number | null;
    current_zone_id: number | null;
    zone_entered_at_utc: string | null;
    uncertainty_reason: string | null;
    confidence_category: ConfidenceCategory | null;
  }>;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let updatedCount = 0;

  for (const asset of assets) {
    const nowZone = asset.current_zone_id
      ? (db.prepare('SELECT id, name, expected_dwell_sec, max_dwell_sec FROM zones WHERE id = ?').get(asset.current_zone_id) as
          | { id: number; name: string; expected_dwell_sec: number; max_dwell_sec: number }
          | undefined)
      : undefined;
    const workflow = asset.workflow_id
      ? (db.prepare('SELECT id, expected_sequence_json, expected_dwell_json, sla_threshold_sec FROM workflows WHERE id = ?').get(asset.workflow_id) as
          | { id: number; expected_sequence_json: string; expected_dwell_json: string; sla_threshold_sec: number }
          | undefined)
      : undefined;
    const expectedSeq: string[] = workflow
      ? JSON.parse(workflow.expected_sequence_json)
      : ['Receiving', 'Storage', 'Dispatch'];

    const assetObsCount = asset.beacon_id
      ? (
          db
            .prepare('SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = ? AND is_duplicate = 0')
            .get(asset.beacon_id, dataMode) as { c: number }
        ).c
      : 0;
    const hasRecentMoves =
      (
        db
          .prepare('SELECT COUNT(*) as c FROM movement_history WHERE asset_id = ? AND data_mode = ?')
          .get(asset.asset_id, dataMode) as { c: number }
      ).c > 0;
    const dwellSec = asset.zone_entered_at_utc
      ? Math.max(0, Math.round((nowMs - new Date(asset.zone_entered_at_utc).getTime()) / 1000))
      : 0;

    computeAndStoreEtaForAsset({
      assetId: asset.asset_id,
      nowZone: nowZone || null,
      currentZoneId: asset.current_zone_id,
      assetObsCount,
      dwellSec,
      workflow: workflow || null,
      expectedSeq,
      hasRecentMoves,
      uncertaintyReason: asset.uncertainty_reason || null,
      confCategory: asset.confidence_category || 'Medium',
      parsedTsMs: nowMs,
      receivedAtUtc: nowIso,
      dataMode,
    });
    updatedCount += 1;
  }

  return { updatedCount, completedCyclesCount, enabled: true };
}

export function updateCongestionSnapshot(dataMode: DataMode) {
  const congModelRow = db
    .prepare("SELECT status, is_active FROM model_versions WHERE version = 'congestion-queue-v0.9'")
    .get() as { status: string; is_active: number } | undefined;
  const enabled =
    getSetting<boolean>('ai.congestionForecastEnabled', true) &&
    (congModelRow ? (Boolean(congModelRow.is_active) && congModelRow.status !== 'Archived') : true);
  if (!enabled) return;

  const lookbackMinutes = Math.max(1, Math.min(240, Math.round(getSetting<number>('ai.congestionLookbackMinutes', 15))));
  const moderateOcc = Math.max(1, Math.round(getSetting<number>('ai.congestionModerateOccupancy', 2)));
  const highOcc = Math.max(moderateOcc + 1, Math.round(getSetting<number>('ai.congestionHighOccupancy', 3)));
  const criticalOcc = Math.max(highOcc + 1, Math.round(getSetting<number>('ai.congestionCriticalOccupancy', 4)));
  const criticalForecast10m = Math.max(criticalOcc, Math.round(getSetting<number>('ai.congestionCriticalForecast10m', 5)));

  const zones = db.prepare('SELECT * FROM zones WHERE data_mode = ?').all(dataMode) as Array<{
    id: number;
    name: string;
    expected_dwell_sec: number;
  }>;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const windowStartIso = new Date(nowMs - lookbackMinutes * 60_000).toISOString();
  const rateScale = 60 / lookbackMinutes;

  for (const z of zones) {
    const assetsInZone = db
      .prepare('SELECT asset_id, zone_entered_at_utc FROM assets WHERE current_zone_id = ? AND data_mode = ?')
      .all(z.id, dataMode) as Array<{ asset_id: string; zone_entered_at_utc: string | null }>;

    const occupancy = assetsInZone.length;
    const avgDwell =
      occupancy > 0
        ? Math.round(
            assetsInZone.reduce((sum, a) => {
              const d = a.zone_entered_at_utc
                ? Math.max(0, (Date.now() - new Date(a.zone_entered_at_utc).getTime()) / 1000)
                : 0;
              return sum + d;
            }, 0) / occupancy
          )
        : 0;

    const arrivals = (
      db
        .prepare('SELECT COUNT(*) as c FROM movement_history WHERE to_zone_id = ? AND data_mode = ? AND transition_ts_utc > ? AND transition_ts_utc <= ?')
        .get(z.id, dataMode, windowStartIso, now) as { c: number }
    ).c;
    const departures = (
      db
        .prepare('SELECT COUNT(*) as c FROM movement_history WHERE from_zone_id = ? AND data_mode = ? AND transition_ts_utc > ? AND transition_ts_utc <= ?')
        .get(z.id, dataMode, windowStartIso, now) as { c: number }
    ).c;

    const arrivalRateHr = Number((arrivals * rateScale).toFixed(1));
    const departureRateHr = Number((departures * rateScale).toFixed(1));
    const history = learnZoneFlow(dataMode, z.id, nowMs, lookbackMinutes);
    const recentNetRate = arrivalRateHr - departureRateHr;
    const historicalNetRate = history.arrivalsPerHour - history.departuresPerHour;
    const netRatePerMin = ((history.days >= 3 || history.windows >= 4) ? (recentNetRate + historicalNetRate) / 2 : recentNetRate) / 60;
    const forecast5m = Math.max(0, Math.round(occupancy + netRatePerMin * 5));
    const forecast10m = Math.max(0, Math.round(occupancy + netRatePerMin * 10));

    const dwellP90 = dataMode === 'LIVE' && occupancy >= moderateOcc ? liveZoneDwellP90(z.id, nowMs) : null;
    const dwellPressure = dwellP90 !== null && avgDwell > dwellP90 && recentNetRate > 0;
    const risk: 'Low' | 'Moderate' | 'High' | 'Critical' =
      occupancy >= criticalOcc || forecast10m >= criticalForecast10m
        ? 'Critical'
        : occupancy >= highOcc || dwellPressure || (avgDwell > z.expected_dwell_sec * 1.3 && occupancy >= moderateOcc)
        ? 'High'
        : occupancy >= moderateOcc
        ? 'Moderate'
        : 'Low';

    db.prepare(
      `INSERT INTO congestion_predictions (zone_id, occupancy_count, avg_dwell_sec, arrival_rate_per_hr, departure_rate_per_hr, congestion_risk, forecast_5m_count, forecast_10m_count, contributing_assets_json, is_simulated_forecast, model_version, ts_utc, data_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'congestion-queue-v0.9', ?, ?)`
    ).run(
      z.id,
      occupancy,
      avgDwell,
      arrivalRateHr,
      departureRateHr,
      risk,
      forecast5m,
      forecast10m,
      JSON.stringify(assetsInZone.map((a) => a.asset_id)),
      dataMode === 'DEMO' ? 1 : 0,
      now,
      dataMode
    );
  }
}
