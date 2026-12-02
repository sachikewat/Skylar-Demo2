import crypto from 'crypto';
import { db, getGatewayZonesMap, isGatewayIgnored } from './db.ts';
import { realtimeHub } from './realtime.ts';
import type { DataMode } from '../types/index.ts';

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

// Prior Markov transition probabilities for standard workflow: Receiving -> Storage -> Dispatch
const MARKOV_PRIORS: Record<string, Record<string, number>> = {
  Receiving: { Receiving: 0.72, Storage: 0.26, Dispatch: 0.015, Other: 0.005 },
  Storage: { Storage: 0.74, Dispatch: 0.24, Receiving: 0.012, Other: 0.008 },
  Dispatch: { Dispatch: 0.90, Storage: 0.04, Receiving: 0.01, Other: 0.05 },
  Other: { Receiving: 0.35, Storage: 0.35, Dispatch: 0.25, Other: 0.05 },
};

function getSetting<T>(key: string, fallback: T): T {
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

export function createAlertWithCooldown(params: {
  alertType: string;
  severity: 'Low' | 'Medium' | 'High' | 'Critical';
  title: string;
  message: string;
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

  const uid = `ALT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `INSERT INTO alerts (alert_uid, alert_type, severity, title, message, asset_id, gateway_id, beacon_id, zone_id, status, cooldown_key, created_at_utc, data_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?)`
    )
    .run(
      uid,
      params.alertType,
      params.severity,
      params.title,
      params.message,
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

export function touchLiveGatewayHeartbeat(rawGatewayId: string, firmwareVersion?: string) {
  if (isGatewayIgnored(rawGatewayId)) {
    return rawGatewayId;
  }
  const receivedAtUtc = new Date().toISOString();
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

export function processObservationSync(input: BleObservationInput, dataMode: DataMode) {
  if (!input.beacon_id || !input.gateway_id || !input.ts_utc || typeof input.rssi_dbm !== 'number') {
    throw new Error('Observation requires beacon_id, gateway_id, ts_utc, and numeric rssi_dbm');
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
        `SELECT id FROM raw_ble_observations
         WHERE beacon_id = ? AND gateway_id = ? AND ts_utc = ? AND rssi_dbm = ? AND data_mode = ?
         LIMIT 1`
      )
      .get(input.beacon_id, effectiveGatewayId, tsUtc, input.rssi_dbm, dataMode) as { id: number } | undefined;
    if (exactMatch) {
      return { status: 'already_recorded', beacon_id: input.beacon_id };
    }
  }

  // 1. Check duplicate & out-of-order
  const lastObs = db
    .prepare(
      `SELECT ts_utc, rssi_dbm FROM raw_ble_observations
       WHERE beacon_id = ? AND gateway_id = ? AND data_mode = ?
       ORDER BY ts_utc DESC LIMIT 1`
    )
    .get(input.beacon_id, effectiveGatewayId, dataMode) as { ts_utc: string; rssi_dbm: number } | undefined;

  let isDuplicate = 0;
  let isOutOfOrder = 0;
  let missingPacketsEst = 0;
  if (lastObs) {
    const diffMs = parsedTs.getTime() - new Date(lastObs.ts_utc).getTime();
    if (Math.abs(diffMs) <= dedupWindowMs && lastObs.rssi_dbm === input.rssi_dbm) {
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

  // Determine whether this observation represents fresh live gateway communication
  const globalOfflineSec = getSetting<number>('data.gatewayOfflineSec', 45);
  const newestObsMs = Math.max(parsedTs.getTime(), new Date(receivedAtUtc).getTime());
  const obsAgeSec = Math.max(0, (Date.now() - newestObsMs) / 1000);
  const isFreshLivePacket = !input.is_historical_backfill || obsAgeSec <= Math.max(60, globalOfflineSec * 2);
  const liveGwStatus = isFreshLivePacket ? 'ONLINE' : 'OFFLINE';

  // 2. Ensure gateway exists (for LIVE ingestion, auto-register on physical packets; never mark physical gateway ONLINE solely from a UI test packet)
  if (!gw && dataMode === 'LIVE' && !input.is_test_packet) {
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
        isFreshLivePacket ? nowUtc : receivedAtUtc,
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
            `SELECT COUNT(*) as c FROM raw_ble_observations WHERE gateway_id = ? AND data_mode = ? AND received_at_utc > ?`
          )
          .get(effectiveGatewayId, dataMode, oneMinAgo) as { c: number }
      ).c;
    }

    if (input.is_test_packet && dataMode === 'LIVE') {
      db.prepare(
        `UPDATE gateways SET received_packets = COALESCE(received_packets, 0) + 1, last_data_utc = ?, last_rssi = ?, obs_per_min = ?
         WHERE gateway_id = ? AND data_mode = 'LIVE'`
      ).run(tsUtc, input.rssi_dbm, obsCount, effectiveGatewayId);
      logGatewayEvent({
        gatewayId: effectiveGatewayId,
        eventType: 'TEST_PACKET',
        status: gw.status,
        message: `Diagnostic test packet processed (${input.beacon_id}, ${input.rssi_dbm} dBm) — physical status remains ${gw.status}`,
        dataMode: 'LIVE',
      });
    } else if (dataMode === 'LIVE') {
      if (isFreshLivePacket) {
        const prevUpper = gw.status.toUpperCase();
        db.prepare(
          `UPDATE gateways
           SET status = 'ONLINE',
               last_heartbeat_utc = ?,
               last_data_utc = CASE WHEN last_data_utc IS NULL OR last_data_utc < ? THEN ? ELSE last_data_utc END,
               last_success_utc = ?,
               last_rssi = ?,
               received_packets = COALESCE(received_packets, 0) + 1,
               obs_per_min = ?,
               connection_error = NULL
           WHERE gateway_id = ? AND data_mode = 'LIVE'`
        ).run(nowUtc, tsUtc, tsUtc, receivedAtUtc, input.rssi_dbm, obsCount, effectiveGatewayId);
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
  let beacon = db
    .prepare('SELECT * FROM beacons WHERE beacon_id = ? AND data_mode = ?')
    .get(input.beacon_id, dataMode) as { id: number; status: string; battery_level: number | null } | undefined;

  const signalStatus =
    input.rssi_dbm >= -65 ? 'Strong' : input.rssi_dbm >= -78 ? 'Moderate' : 'Weak';
  const imuAvailable =
    input.accel_x !== undefined && input.accel_x !== null ? 1 : 0;

  if (!beacon) {
    const res = db
      .prepare(
        `INSERT INTO beacons (beacon_id, device_model, battery_level, imu_available, status, last_seen_utc, signal_status, last_rssi, last_accel_x, last_accel_y, last_accel_z, last_temp_c, data_mode, created_at)
         VALUES (?, ?, ?, ?, 'Active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.beacon_id,
        dataMode === 'DEMO' ? 'Demo BLE-IMU Tag v2' : 'Live BLE Beacon',
        input.battery ?? null,
        imuAvailable,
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
    beacon = { id: Number(res.lastInsertRowid), status: 'Active', battery_level: input.battery ?? null };
  } else {
    const nextBattery = input.battery !== undefined && input.battery !== null ? input.battery : beacon.battery_level;
    const nextStatus =
      beacon.status === 'Maintenance' || beacon.status === 'Retired'
        ? beacon.status
        : nextBattery !== null && nextBattery < 20
        ? 'Low Battery'
        : 'Active';

    db.prepare(
      `UPDATE beacons SET battery_level = COALESCE(?, battery_level), status = ?, last_seen_utc = ?, signal_status = ?, last_rssi = ?,
       last_accel_x = COALESCE(?, last_accel_x), last_accel_y = COALESCE(?, last_accel_y), last_accel_z = COALESCE(?, last_accel_z),
       last_temp_c = COALESCE(?, last_temp_c)
       WHERE beacon_id = ? AND data_mode = ?`
    ).run(
      input.battery ?? null,
      nextStatus,
      tsUtc,
      signalStatus,
      input.rssi_dbm,
      input.accel_x ?? null,
      input.accel_y ?? null,
      input.accel_z ?? null,
      input.temp_c ?? null,
      input.beacon_id,
      dataMode
    );
  }

  // Low battery alert check
  if (input.battery !== undefined && input.battery !== null && input.battery < 20) {
    createAlertWithCooldown({
      alertType: 'Beacon Low Battery',
      severity: input.battery < 10 ? 'Critical' : 'High',
      title: `Low battery on ${input.beacon_id}`,
      message: `Beacon ${input.beacon_id} reported ${input.battery}% battery remaining. Schedule maintenance replacement.`,
      beaconId: input.beacon_id,
      cooldownKey: `low_battery:${input.beacon_id}`,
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
  const windowCutoff = new Date(parsedTs.getTime() - 15_000).toISOString();
  const recentRows = db
    .prepare(
      `SELECT r.gateway_id, AVG(r.rssi_dbm) as avg_rssi, MAX(r.ts_utc) as latest_ts, g.assigned_zone_id, g.status as gw_status
       FROM raw_ble_observations r
       JOIN gateways g ON g.gateway_id = r.gateway_id AND g.data_mode = r.data_mode
       WHERE r.beacon_id = ? AND r.data_mode = ? AND r.ts_utc >= ? AND r.is_duplicate = 0
       GROUP BY r.gateway_id`
    )
    .all(input.beacon_id, dataMode, windowCutoff) as Array<{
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
  const zoneProbs: Record<string, number> = {};

  if (activeSignals.length > 0) {
    // Softmax over RSSI with temperature scaling (tau = 6 dB), splitting weight across shared multi-zone gateways
    const maxRssi = Math.max(...activeSignals.map((s) => s.avg_rssi));
    const weights = activeSignals.map((s) => Math.exp((s.avg_rssi - maxRssi) / 6));
    const sumW = weights.reduce((a, b) => a + b, 0);

    const zoneProbById = new Map<number, { zone_name: string; prob: number }>();
    activeSignals.forEach((s, idx) => {
      const gwWeight = weights[idx] / sumW;
      const perZoneProb = gwWeight / s.zones.length;
      for (const z of s.zones) {
        const cur = zoneProbById.get(z.zone_id) || { zone_name: z.zone_name, prob: 0 };
        cur.prob += perZoneProb;
        zoneProbById.set(z.zone_id, cur);
      }
    });

    let bestZoneId: number | null = null;
    let bestProb = 0;
    for (const [zId, info] of zoneProbById.entries()) {
      const rounded = Number(info.prob.toFixed(3));
      zoneProbs[info.zone_name] = rounded;
      if (info.prob > bestProb) {
        bestProb = info.prob;
        bestZoneId = zId;
      }
    }

    estimatedZoneId = bestZoneId;
    confidence = Number(bestProb.toFixed(2));

    // Check shared single-gateway ambiguity or overlapping RSSI signals within 3.5 dB
    const sorted = [...activeSignals].sort((a, b) => b.avg_rssi - a.avg_rssi);
    if (activeSignals.length === 1 && activeSignals[0].zones.length > 1) {
      const n = activeSignals[0].zones.length;
      confidence = Math.min(confidence, Number((1 / n).toFixed(2)));
      uncertaintyReason = `Shared gateway (${activeSignals[0].gateway_id}) is mapped across ${n} zones (${activeSignals[0].zones.map((z) => z.zone_name).join(', ')}) — cannot isolate one sub-zone without per-zone gateways`;
    } else if (sorted.length >= 2 && sorted[0].avg_rssi - sorted[1].avg_rssi < 3.5) {
      confidence = Math.min(confidence, 0.58);
      const z0 = sorted[0].zones.map((z) => z.zone_name).join('/');
      const z1 = sorted[1].zones.map((z) => z.zone_name).join('/');
      uncertaintyReason = `Overlapping RSSI signals (${z0}: ${sorted[0].avg_rssi.toFixed(0)} dBm vs ${z1}: ${sorted[1].avg_rssi.toFixed(0)} dBm)`;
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
        : 'No active online gateway assigned to a zone has reported within 15s';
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
        | { id: number; name: string; zone_type: string }
        | undefined)
    : undefined;

  const isZoneChanged =
    estimatedZoneId !== null &&
    estimatedZoneId !== asset.current_zone_id &&
    confidence >= 0.52 &&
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
  }

  // Upsert asset_zone_states
  db.prepare(
    `INSERT INTO asset_zone_states (asset_id, current_zone_id, previous_zone_id, entered_at_utc, dwell_sec, zone_probabilities_json, confidence, uncertainty_reason, updated_at_utc, data_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_id, data_mode) DO UPDATE SET
       current_zone_id = excluded.current_zone_id,
       previous_zone_id = excluded.previous_zone_id,
       entered_at_utc = excluded.entered_at_utc,
       dwell_sec = excluded.dwell_sec,
       zone_probabilities_json = excluded.zone_probabilities_json,
       confidence = excluded.confidence,
       uncertainty_reason = excluded.uncertainty_reason,
       updated_at_utc = excluded.updated_at_utc`
  ).run(
    asset.asset_id,
    currentZoneId,
    prevZoneId,
    zoneEnteredAt,
    dwellSec,
    JSON.stringify(zoneProbs),
    confidence,
    uncertaintyReason,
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
  const anomalyThreshold = getSetting<number>('ai.anomalyThreshold', 60);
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
       ORDER BY m.transition_ts_utc ASC LIMIT 12`
    )
    .all(asset.asset_id, dataMode) as Array<{ zone_name: string | null }>;
  const actualRoute = recentMoves.map((m) => m.zone_name || 'Unknown');

  const assetObsCount = (
    db
      .prepare('SELECT COUNT(*) as c FROM raw_ble_observations WHERE beacon_id = ? AND data_mode = ? AND is_duplicate = 0')
      .get(input.beacon_id, dataMode) as { c: number }
  ).c;

  if (aiEnabled && nowZone && assetObsCount >= 2) {
    let detectedType: string | null = null;
    let detectedCategory = 'Route Sequence';
    let markovScore = 10;
    let rulesScore = 0;
    let explanation = '';
    let recommendedAction = 'Monitor asset telemetry.';
    let expectedZoneId: number | null = currentZoneId;

    if (isZoneChanged && prevZone) {
      const fromKey = MARKOV_PRIORS[prevZone.name] ? prevZone.name : 'Other';
      const toKey = MARKOV_PRIORS[fromKey][nowZone.name] !== undefined ? nowZone.name : 'Other';
      const pTransition = MARKOV_PRIORS[fromKey][toKey] ?? 0.01;
      // Surprisal scaled to 0-100 uncalibrated index
      markovScore = Math.min(98, Math.round((-Math.log2(pTransition) / 7) * 100));

      const prevIdx = expectedSeq.indexOf(prevZone.name);
      const currIdx = expectedSeq.indexOf(nowZone.name);

      if (currIdx !== -1 && prevIdx !== -1 && currIdx < prevIdx) {
        detectedType = 'Unexpected Return';
        detectedCategory = 'Sequence Regression';
        rulesScore = 90;
        explanation = `Asset returned backward from ${prevZone.name} to ${nowZone.name} (Markov transition prior p=${pTransition.toFixed(3)}).`;
        recommendedAction = 'Verify whether cart was rejected at inspection or diverted manually.';
        const nextExpName = expectedSeq[Math.min(prevIdx + 1, expectedSeq.length - 1)];
        const expRow = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(nextExpName, dataMode) as { id: number } | undefined;
        expectedZoneId = expRow?.id ?? null;
      } else if (currIdx !== -1 && prevIdx !== -1 && currIdx > prevIdx + 1) {
        detectedType = 'Out-of-Sequence Dispatch';
        detectedCategory = 'Skipped Stage';
        rulesScore = 88;
        explanation = `Asset moved directly from ${prevZone.name} to ${nowZone.name}, skipping intermediate stage(s) in ${expectedSeq.join(' → ')}.`;
        recommendedAction = 'Hold dispatch release and verify inventory scan completion.';
        const nextExpName = expectedSeq[prevIdx + 1];
        const expRow = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(nextExpName, dataMode) as { id: number } | undefined;
        expectedZoneId = expRow?.id ?? null;
      } else if (currIdx === -1) {
        detectedType = 'Route Deviation';
        detectedCategory = 'Unexpected Detour';
        rulesScore = 85;
        explanation = `Asset entered non-standard zone ${nowZone.name} outside configured workflow (${expectedSeq.join(' → ')}).`;
        recommendedAction = 'Inspect detour cause and redirect asset to Storage or Dispatch.';
      } else if (actualRoute.filter((z) => z === nowZone.name).length > 1) {
        detectedType = 'Repeated Zone Visit';
        detectedCategory = 'Looping';
        rulesScore = 76;
        explanation = `Asset visited ${nowZone.name} multiple times in current cycle (${actualRoute.join(' → ')}).`;
        recommendedAction = 'Confirm staging handoff and clear duplicate cart loop.';
      }
    } else if (dwellSec > nowZone.max_dwell_sec && nowZone.name !== 'Dispatch') {
      detectedType = 'Extended Dwell';
      detectedCategory = 'Dwell Overrun';
      markovScore = 58;
      rulesScore = Math.min(95, Math.round(65 + ((dwellSec - nowZone.max_dwell_sec) / nowZone.max_dwell_sec) * 30));
      explanation = `Asset has dwelled ${dwellSec}s in ${nowZone.name}, exceeding configured max dwell of ${nowZone.max_dwell_sec}s.`;
      recommendedAction = 'Check aisle congestion or assign operator to expedite transfer.';
    } else if (imuIrregular) {
      detectedType = 'Irregular Movement';
      detectedCategory = 'Sensor Telemetry';
      markovScore = 45;
      rulesScore = 78;
      explanation = `High dynamic accelerometer variance detected on ${input.beacon_id} (${dataMode === 'DEMO' ? 'Simulated IMU' : 'Measured IMU'}).`;
      recommendedAction = 'Inspect cart handling and confirm beacon mounting stability.';
    }

    if (detectedType) {
      const compositeScore = Math.round(0.55 * markovScore + 0.45 * rulesScore);
      assetAnomalyScore = Math.max(assetAnomalyScore, compositeScore);

      if (compositeScore >= anomalyThreshold) {
        const severity: 'Low' | 'Medium' | 'High' | 'Critical' =
          compositeScore >= 88 ? 'Critical' : compositeScore >= 75 ? 'High' : 'Medium';
        assetAnomalyStatus = severity === 'Critical' ? 'Critical' : 'Anomaly';

        // Deduplicate open anomalies of same type for same asset within 45s
        const recentAnomCutoff = new Date(Date.now() - 45_000).toISOString();
        const existingAnom = db
          .prepare(
            `SELECT id FROM anomalies WHERE asset_id = ? AND anomaly_type = ? AND data_mode = ? AND status IN ('Open', 'Acknowledged', 'Under Investigation') AND detection_ts_utc > ? LIMIT 1`
          )
          .get(asset.asset_id, detectedType, dataMode, recentAnomCutoff) as { id: number } | undefined;

        if (!existingAnom) {
          const anomUid = `ANM-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
          const res = db
            .prepare(
              `INSERT INTO anomalies (anomaly_uid, asset_id, anomaly_type, category, detection_ts_utc, current_zone_id, expected_zone_id, expected_route_json, actual_route_json, anomaly_score, markov_score, rules_score, severity, status, model_version, explanation, supporting_obs_json, uncertainty_note, recommended_action, data_mode)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', 'markov-seq-v1.2 + rules-v1.0', ?, ?, ?, ?, ?)`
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
              explanation,
              JSON.stringify([{ beacon_id: input.beacon_id, gateway_id: input.gateway_id, rssi_dbm: input.rssi_dbm, ts_utc: tsUtc }]),
              uncertaintyReason,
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
  const etaEnabled = getSetting<boolean>('ai.etaPredictionEnabled', true);
  let workflowStatus: string = nowZone ? `In ${nowZone.name}` : 'Idle';

  if (etaEnabled && (!nowZone || assetObsCount < 2)) {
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
      asset.asset_id,
      currentZoneId,
      receivedAtUtc,
      insuffReason,
      JSON.stringify({ dwellSec, assetObsCount, mappedZone: Boolean(nowZone) }),
      receivedAtUtc,
      dataMode
    );
  } else if (etaEnabled && nowZone) {
    const slaSec = workflow?.sla_threshold_sec ?? 720;
    const expectedDwellMap: Record<string, number> = workflow
      ? JSON.parse(workflow.expected_dwell_json)
      : { Receiving: 180, Storage: 300, Dispatch: 120 };

    const completedCyclesCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM movement_history WHERE data_mode = ? AND is_expected = 1")
        .get(dataMode) as { c: number }
    ).c;
    const isBaselineEstimate = completedCyclesCount < 20 ? 1 : 0;

    // Queue factor in current zone
    const zoneOccupancy = (
      db
        .prepare('SELECT COUNT(*) as c FROM assets WHERE current_zone_id = ? AND data_mode = ?')
        .get(currentZoneId, dataMode) as { c: number }
    ).c;
    const queueMultiplier = zoneOccupancy > 2 ? 1 + (zoneOccupancy - 2) * 0.14 : 1.0;

    const currentIdx = expectedSeq.indexOf(nowZone.name);
    let remainingSec = 0;
    let reason = '';

    if (nowZone.name === 'Dispatch') {
      remainingSec = 0;
      reason = 'Asset has reached Dispatch destination zone.';
    } else {
      const expectedCurrDwell = (expectedDwellMap[nowZone.name] ?? nowZone.expected_dwell_sec) * queueMultiplier;
      const remainingInCurrent = Math.max(25, Math.round(expectedCurrDwell - dwellSec));
      let downstreamSec = 0;
      const startIdx = currentIdx >= 0 ? currentIdx + 1 : 1;
      for (let i = startIdx; i < expectedSeq.length - 1; i++) {
        downstreamSec += expectedDwellMap[expectedSeq[i]] ?? 240;
      }
      remainingSec = remainingInCurrent + downstreamSec;

      if (dwellSec > nowZone.max_dwell_sec) {
        reason = `Longer-than-usual ${nowZone.name} dwell (${dwellSec}s vs ${nowZone.max_dwell_sec}s max).`;
      } else if (zoneOccupancy >= 3) {
        reason = `Zone queue load (${zoneOccupancy} assets in ${nowZone.name}) extending estimated turnaround.`;
      } else {
        reason = `Nominal progression in ${nowZone.name}; ${dwellSec}s elapsed.`;
      }
    }

    const totalElapsed = recentMoves.length > 0 ? dwellSec + (currentIdx > 0 ? 180 : 0) : dwellSec;
    const predictedTotal = totalElapsed + remainingSec;
    const delayRisk: 'Low' | 'Medium' | 'High' =
      remainingSec === 0
        ? 'Low'
        : dwellSec > nowZone.max_dwell_sec || predictedTotal > slaSec
        ? 'High'
        : predictedTotal > slaSec * 0.85 || zoneOccupancy >= 3
        ? 'Medium'
        : 'Low';

    const slaStatus: 'On Track' | 'At Risk' | 'Breached' =
      predictedTotal > slaSec * 1.15
        ? 'Breached'
        : delayRisk === 'High' || delayRisk === 'Medium'
        ? 'At Risk'
        : 'On Track';

    if (delayRisk === 'High' && assetAnomalyStatus === 'Normal') {
      workflowStatus = 'Delayed';
      createAlertWithCooldown({
        alertType: 'Potential Dispatch Delay',
        severity: slaStatus === 'Breached' ? 'Critical' : 'High',
        title: `Dispatch delay risk: ${asset.asset_id}`,
        message: `${asset.asset_id} in ${nowZone.name} has ${slaStatus} SLA status. ${reason}`,
        assetId: asset.asset_id,
        zoneId: currentZoneId,
        cooldownKey: `delay:${asset.asset_id}`,
        dataMode,
      });
    } else if (assetAnomalyStatus === 'Anomaly' || assetAnomalyStatus === 'Critical') {
      workflowStatus = 'Anomaly';
    }

    const intervalLow = Math.max(0, Math.round(remainingSec * 0.78));
    const intervalHigh = Math.round(remainingSec * 1.32 + (uncertaintyReason ? 60 : 0));
    const estArrival = new Date(parsedTs.getTime() + remainingSec * 1000).toISOString();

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
      asset.asset_id,
      currentZoneId,
      remainingSec,
      intervalLow,
      intervalHigh,
      estArrival,
      delayRisk,
      slaStatus,
      reason,
      isBaselineEstimate,
      JSON.stringify({ dwellSec, zoneOccupancy, queueMultiplier, completedCyclesCount }),
      receivedAtUtc,
      dataMode
    );
  }

  // 9. Update Asset Master Row
  db.prepare(
    `UPDATE assets SET
       current_zone_id = ?,
       previous_zone_id = ?,
       workflow_status = ?,
       battery_level = COALESCE(?, battery_level),
       zone_confidence = ?,
       uncertainty_reason = ?,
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
    uncertaintyReason,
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

export function updateCongestionSnapshot(dataMode: DataMode) {
  const enabled = getSetting<boolean>('ai.congestionForecastEnabled', true);
  if (!enabled) return;

  const zones = db.prepare('SELECT * FROM zones WHERE data_mode = ?').all(dataMode) as Array<{
    id: number;
    name: string;
    expected_dwell_sec: number;
  }>;
  const now = new Date().toISOString();
  const fifteenMinAgo = new Date(Date.now() - 15 * 60_000).toISOString();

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
        .prepare('SELECT COUNT(*) as c FROM movement_history WHERE to_zone_id = ? AND data_mode = ? AND transition_ts_utc > ?')
        .get(z.id, dataMode, fifteenMinAgo) as { c: number }
    ).c;
    const departures = (
      db
        .prepare('SELECT COUNT(*) as c FROM movement_history WHERE from_zone_id = ? AND data_mode = ? AND transition_ts_utc > ?')
        .get(z.id, dataMode, fifteenMinAgo) as { c: number }
    ).c;

    const arrivalRateHr = Number((arrivals * 4).toFixed(1));
    const departureRateHr = Number((departures * 4).toFixed(1));
    const netRatePerMin = (arrivalRateHr - departureRateHr) / 60;
    const forecast5m = Math.max(0, Math.round(occupancy + netRatePerMin * 5));
    const forecast10m = Math.max(0, Math.round(occupancy + netRatePerMin * 10));

    const risk: 'Low' | 'Moderate' | 'High' | 'Critical' =
      occupancy >= 4 || forecast10m >= 5
        ? 'Critical'
        : occupancy >= 3 || (avgDwell > z.expected_dwell_sec * 1.3 && occupancy >= 2)
        ? 'High'
        : occupancy >= 2
        ? 'Moderate'
        : 'Low';

    // Replace latest snapshot for this zone or keep rolling history (prune > 200 per zone)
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
