import type { BleObservationInput } from './analytics.ts';

export interface NormalizedGaoBatch {
  observations: BleObservationInput[];
  gatewayIds: string[];
  isHeartbeat: boolean;
}

const MAC_12_HEX_RE = /^[0-9a-fA-F]{12}$/;
const MAC_DELIM_RE = /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/;

/**
 * Preserves the exact hardware ID string from the API/device (e.g. 0BB73B25696D, 4CA38FACA720, GW-GAO-01)
 * without inserting colons.
 */
export function normalizeHardwareId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return s || '';
}

export function stripMacDelimiters(id: string): string {
  return id.replace(/[:-]/g, '').toUpperCase();
}

export function parseGaoTimestamp(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return new Date().toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Unix seconds (< 1e12) vs milliseconds (>= 1e12)
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const num = Number(s);
    const ms = num < 1e12 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  // Handle "YYYY-MM-DD HH:mm:ss" without explicit timezone by treating as UTC
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function parseOptionalNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseBatteryPercent(item: Record<string, unknown>, env?: Record<string, unknown>): number | null {
  const pctRaw =
    item.battery ??
    item.battery_level ??
    item.batt ??
    item.batteryPercent ??
    env?.battery;
  const pct = parseOptionalNumber(pctRaw);
  if (pct !== null) {
    // If value looks like millivolts (e.g., 2100..3600 mV on CR2032 coin cells), convert to %
    if (pct > 100 && pct <= 5000) {
      return Math.max(0, Math.min(100, Math.round(((pct - 2000) / 1100) * 100)));
    }
    return Math.max(0, Math.min(100, Math.round(pct)));
  }

  const mvRaw = item.vbatt ?? item.batt_mv ?? item.voltage_mv ?? item.battery_mv;
  const mv = parseOptionalNumber(mvRaw);
  if (mv !== null) {
    if (mv <= 100) return Math.max(0, Math.min(100, Math.round(mv)));
    // Convert voltage in V (e.g. 2.95) or mV (2950)
    const normalizedMv = mv < 10 ? mv * 1000 : mv;
    return Math.max(0, Math.min(100, Math.round(((normalizedMv - 2000) / 1100) * 100)));
  }

  return null;
}

function extractGatewayFromTopic(topic?: string): string {
  if (!topic) return '';
  const segments = topic.split('/').filter(Boolean);
  for (const seg of segments) {
    if (MAC_12_HEX_RE.test(seg) || MAC_DELIM_RE.test(seg)) {
      return normalizeHardwareId(seg);
    }
  }
  return '';
}

function parseRawBody(raw: unknown): unknown[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      return [JSON.parse(trimmed)];
    } catch {
      // Try NDJSON (line-delimited JSON objects from TCP/HTTP stream gateways)
      const lines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedLines: unknown[] = [];
      for (const line of lines) {
        try {
          parsedLines.push(JSON.parse(line));
        } catch {
          // Ignore malformed partial line
        }
      }
      if (parsedLines.length > 0) return parsedLines;
      throw new Error('Malformed JSON/NDJSON telemetry payload');
    }
  }
  return Array.isArray(raw) ? raw : [raw];
}

export function estimateRssiProximity(rssi: number, txPower = -59): {
  proximityBand: 'Immediate (<1m)' | 'Near (1-3m)' | 'Far (>3m)';
  estimatedDistanceM: number;
} {
  const pathLossExp = 2.4;
  const dist = Number(Math.max(0.2, Math.min(40, Math.pow(10, (txPower - rssi) / (10 * pathLossExp)))).toFixed(2));
  const proximityBand =
    rssi >= -55 ? 'Immediate (<1m)' : rssi >= -72 ? 'Near (1-3m)' : 'Far (>3m)';
  return { proximityBand, estimatedDistanceM: dist };
}

/**
 * Normalizes standard internal BLE packets as well as GAO RFID / GAO Tek BLE Gateway
 * payloads (HTTP POST, MQTT JSON, WebSocket, MKGW/nRF52 nested arrays, and heartbeats).
 */
export function normalizeGaoIngestion(
  rawBody: unknown,
  opts?: { defaultGatewayId?: string; topic?: string; isTestPacket?: boolean }
): NormalizedGaoBatch {
  const topItems = parseRawBody(rawBody);
  const observations: BleObservationInput[] = [];
  const gatewayIdSet = new Set<string>();
  let isHeartbeat = false;

  const fallbackGwId =
    normalizeHardwareId(opts?.defaultGatewayId) ||
    extractGatewayFromTopic(opts?.topic);

  const resolveEnvelopeGateway = (obj: Record<string, unknown>): string => {
    const candidate =
      obj.gateway_id ??
      obj.gatewayId ??
      obj.gateway_mac ??
      obj.gw_mac ??
      obj.gwMac ??
      obj.gmac ??
      obj.deviceId ??
      obj.gateway ??
      // In envelope objects with nested device arrays, top-level "mac" is the gateway MAC
      (Array.isArray(obj.data) ||
      Array.isArray(obj.devices) ||
      Array.isArray(obj.tags) ||
      Array.isArray(obj.obj) ||
      Array.isArray(obj.beacons) ||
      Array.isArray(obj.scans)
        ? obj.mac
        : undefined);
    return fallbackGwId || normalizeHardwareId(candidate);
  };

  const pushNormalizedItem = (
    item: Record<string, unknown>,
    env?: Record<string, unknown>
  ) => {
    // Allow explicit forced gateway override via URL/query param if provided
    const itemGw = normalizeHardwareId(
      item.gateway_id ??
        item.gatewayId ??
        item.gateway_mac ??
        item.gw_mac ??
        item.gwMac ??
        item.gmac
    );
    const envGw = env ? resolveEnvelopeGateway(env) : '';
    const gatewayId = fallbackGwId || itemGw || envGw;

    const beaconRaw =
      item.beacon_id ??
      item.beaconId ??
      item.dmac ??
      item.bmac ??
      item.beacon_mac ??
      item.device_mac ??
      item.tag_id ??
      item.mac ??
      item.id ??
      item.ibeaconUuid;
    const beaconId = normalizeHardwareId(beaconRaw);

    const rssi = parseOptionalNumber(
      item.rssi_dbm ?? item.rssi ?? item.RSSI ?? item.signal ?? item.rssiDbm
    );

    if (!beaconId || !gatewayId || rssi === null) {
      return;
    }

    // Validate reasonable physical BLE RSSI bounds (-120 to +20 dBm)
    if (rssi < -120 || rssi > 20) {
      return;
    }

    gatewayIdSet.add(gatewayId);

    const tsRaw =
      item.ts_utc ??
      item.timestamp ??
      item.ts ??
      item.time ??
      item.utc ??
      env?.ts_utc ??
      env?.timestamp ??
      env?.ts ??
      env?.time ??
      env?.received_at;
    const tsUtc = parseGaoTimestamp(tsRaw);
    const rawTimestamp = tsRaw !== undefined && tsRaw !== null ? String(tsRaw) : tsUtc;

    const accelX = parseOptionalNumber(item.accel_x ?? item.ax ?? item.x);
    const accelY = parseOptionalNumber(item.accel_y ?? item.ay ?? item.y);
    const accelZ = parseOptionalNumber(item.accel_z ?? item.az ?? item.z);
    const tempC = parseOptionalNumber(item.temp_c ?? item.temperature ?? item.temp);
    const battery = parseBatteryPercent(item, env);

    const uuid =
      typeof (item.ibeaconUuid ?? item.uuid) === 'string'
        ? String(item.ibeaconUuid ?? item.uuid).trim()
        : null;
    const major = parseOptionalNumber(item.ibeaconMajor ?? item.majorID ?? item.major);
    const minor = parseOptionalNumber(item.ibeaconMinor ?? item.minorID ?? item.minor);
    const txPowerSupplied = parseOptionalNumber(item.txPower ?? item.tx_power ?? item.refpower ?? item.rssi_1m);
    const { proximityBand, estimatedDistanceM } = estimateRssiProximity(rssi, txPowerSupplied ?? -59);
    const isTest = Boolean(opts?.isTestPacket || item.is_test_packet || env?.is_test_packet);
    const tagType = parseOptionalNumber(item.type);

    const rawPayload: Record<string, unknown> = { ...item };
    if (env) {
      if (env.gmac !== undefined) rawPayload._gateway_gmac = env.gmac;
      if (env.msg !== undefined) rawPayload._gateway_msg = env.msg;
      if (env.seq !== undefined) rawPayload._gateway_seq = env.seq;
      if (env.received_at !== undefined) rawPayload._received_at = env.received_at;
    }

    observations.push({
      beacon_id: beaconId,
      gateway_id: gatewayId,
      ts_utc: tsUtc,
      raw_timestamp: rawTimestamp,
      rssi_dbm: rssi,
      accel_x: accelX,
      accel_y: accelY,
      accel_z: accelZ,
      temp_c: tempC,
      battery,
      uuid,
      major,
      minor,
      tx_power: txPowerSupplied,
      tag_type: tagType,
      proximity_band: proximityBand,
      estimated_distance_m: estimatedDistanceM,
      raw_payload: rawPayload,
      is_test_packet: isTest,
      source: isTest
        ? 'DIAGNOSTIC_TEST_PACKET'
        : typeof item.source === 'string'
        ? item.source
        : 'gao-ble-gateway',
    });
  };

  const processEntry = (entry: unknown, inheritedReceivedAt?: string) => {
    if (!entry || typeof entry !== 'object') return;
    const record = entry as Record<string, unknown>;

    // Unwrap Gateway API wrapper: { success, data: { received_at, data: { msg, gmac, obj } } }
    if (record.data && !Array.isArray(record.data) && typeof record.data === 'object') {
      const inner = record.data as Record<string, unknown>;
      const recAt = typeof record.received_at === 'string' ? record.received_at : inheritedReceivedAt;
      if (inner.data && typeof inner.data === 'object' && !Array.isArray(inner.data)) {
        processEntry({ ...inner.data, received_at: inner.received_at ?? recAt }, typeof inner.received_at === 'string' ? inner.received_at : recAt);
        return;
      }
      processEntry({ ...inner, received_at: recAt }, recAt);
      return;
    }

    const enrichedRecord =
      inheritedReceivedAt && record.received_at === undefined
        ? { ...record, received_at: inheritedReceivedAt }
        : record;

    const nestedArray =
      (Array.isArray(enrichedRecord.data) && enrichedRecord.data) ||
      (Array.isArray(enrichedRecord.devices) && enrichedRecord.devices) ||
      (Array.isArray(enrichedRecord.tags) && enrichedRecord.tags) ||
      (Array.isArray(enrichedRecord.obj) && enrichedRecord.obj) ||
      (Array.isArray(enrichedRecord.beacons) && enrichedRecord.beacons) ||
      (Array.isArray(enrichedRecord.scans) && enrichedRecord.scans) ||
      (Array.isArray(enrichedRecord.records) && enrichedRecord.records) ||
      null;

    if (nestedArray) {
      // Handle /ble/telemetry/history where record.data is an array of { received_at, data: { msg, gmac, obj } }
      if (
        nestedArray.length > 0 &&
        nestedArray[0] &&
        typeof nestedArray[0] === 'object' &&
        ('data' in (nestedArray[0] as Record<string, unknown>) || 'obj' in (nestedArray[0] as Record<string, unknown>))
      ) {
        for (const sub of nestedArray) {
          processEntry(sub, inheritedReceivedAt);
        }
        return;
      }

      const envGw = resolveEnvelopeGateway(enrichedRecord);
      if (envGw) gatewayIdSet.add(envGw);

      if (nestedArray.length === 0) {
        isHeartbeat = true;
      } else {
        for (const sub of nestedArray) {
          if (sub && typeof sub === 'object') {
            pushNormalizedItem(sub as Record<string, unknown>, enrichedRecord);
          }
        }
      }
      return;
    }

    // Check explicit GAO heartbeat/keepalive packet (e.g. { msg: 'alive', gmac: '...' })
    const msgType = String(enrichedRecord.msg ?? enrichedRecord.type ?? enrichedRecord.event ?? '').toLowerCase();
    if (
      (msgType === 'alive' || msgType === 'heartbeat' || msgType === 'status') &&
      enrichedRecord.rssi === undefined &&
      enrichedRecord.rssi_dbm === undefined
    ) {
      const gw = resolveEnvelopeGateway(enrichedRecord);
      if (gw) {
        gatewayIdSet.add(gw);
        isHeartbeat = true;
      }
      return;
    }

    pushNormalizedItem(enrichedRecord);
  };

  for (const entry of topItems) {
    processEntry(entry);
  }

  return {
    observations,
    gatewayIds: Array.from(gatewayIdSet),
    isHeartbeat,
  };
}
