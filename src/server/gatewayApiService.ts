const yieldToRequests = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
import {
  db,
  getGatewayZonesMap,
  getIgnoredGatewayIds,
  isGatewayIgnored,
  getLatestLiveTagSnapshots,
  saveLatestLiveTagSnapshots,
  getLatestLiveTagIds,
  getLatestLiveTelemetrySummary,
  pruneStaleUnassignedLiveBeacons,
  type LatestLiveGatewaySnapshot,
} from './db.ts';
import { encryptCredential, decryptCredential } from './crypto.ts';
import {
  processObservationSync,
  getBatteryThresholds,
  isFreshGatewayApiPacket,
  touchLiveGatewayHeartbeat,
  updateCongestionSnapshot,
  logGatewayEvent,
  type BleObservationInput,
} from './analytics.ts';
import { normalizeHardwareId, parseGaoTimestamp, parseGaoTimestampOrNull } from './gaoAdapter.ts';
import { realtimeHub } from './realtime.ts';
import { classifyBleSignal, GATEWAY_OFFLINE_DEFAULT_SEC, getGatewayOfflineWindowSec } from '../lib/telemetryThresholds.ts';
import type { DataMode } from '../types/index.ts';

export type GatewayApiEndpointKey = 'ble_latest' | 'ble_history' | 'uhf_latest' | 'uhf_history';
export type GatewayApiStatus = 'CONNECTED' | 'ERROR' | 'UNAUTHORIZED' | 'NO DATA' | 'NOT TESTED';

export interface GatewayApiConfigRow {
  id: number;
  base_url: string;
  timeout_ms: number;
  poll_interval_ms: number;
  auto_poll_enabled: number;
  auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
  auth_header_name: string;
  auth_credentials_enc: string;
  query_params_json: string;
  updated_at_utc: string;
}

export interface GatewayApiEndpointRow {
  endpoint_key: GatewayApiEndpointKey;
  label: string;
  path: string;
  status: GatewayApiStatus;
  http_status: number | null;
  response_time_ms: number | null;
  records_received: number;
  last_success_utc: string | null;
  last_attempt_utc: string | null;
  last_error: string | null;
  raw_response_json: string | null;
  normalized_preview_json: string | null;
}

export interface NormalizedBleObservation {
  tag_id: string;
  raw_tag_id: string;
  gateway_id: string;
  raw_gateway_id: string;
  rssi_dbm: number;
  timestamp: string;
  raw_timestamp: string;
  received_at_utc: string;
  raw_payload: Record<string, unknown>;
  type?: number;
  vbatt_mv?: number;
  battery_pct?: number;
  temp_c?: number;
  uuid?: string;
  major_id?: number;
  minor_id?: number;
  refpower?: number;
  adv_cnt?: number;
  sec_cnt?: number;
  data1?: string;
  nid?: string;
  sid?: string;
  url?: string;
  humidity?: number;
  alarm?: number;
  x0?: number;
  y0?: number;
  z0?: number;
  accel_x?: number;
  accel_y?: number;
  accel_z?: number;
}

export interface NormalizedUhfObservation {
  epc: string;
  serialno: string;
  antenna: number | null;
  read_count: number | null;
  rssi: number | null;
  customcode: string;
  reader_timestamp: string;
  received_at_utc: string;
  raw_payload: Record<string, unknown>;
}

const ENDPOINT_PATHS: Record<GatewayApiEndpointKey, string> = {
  ble_latest: '/ble/telemetry/latest',
  ble_history: '/ble/telemetry/history',
  uhf_latest: '/uhfrfid/telemetry/latest',
  uhf_history: '/uhfrfid/telemetry/history',
};

function isBlockedInternalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h === '0.0.0.0' || h === '::1') return true;
  if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return true;
  if (h.startsWith('fe80:') || h.startsWith('fc00:') || h.startsWith('fd00:')) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

const ENDPOINT_SUFFIXES = [
  '/ble/telemetry/latest',
  '/ble/telemetry/history',
  '/uhfrfid/telemetry/latest',
  '/uhfrfid/telemetry/history',
  '/ble/telemetry',
  '/uhfrfid/telemetry',
];

function stripEndpointPathSuffix(rawUrl: string): string {
  let clean = rawUrl.trim().replace(/\/+$/, '');
  let changed = true;
  while (changed) {
    changed = false;
    const lower = clean.toLowerCase();
    for (const suffix of ENDPOINT_SUFFIXES) {
      if (lower.endsWith(suffix)) {
        clean = clean.slice(0, clean.length - suffix.length).replace(/\/+$/, '');
        changed = true;
        break;
      }
    }
  }
  return clean;
}

export function validateGatewayApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Gateway API Base URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Gateway API Base URL must use http:// or https://');
  }
  if (isBlockedInternalHost(parsed.hostname)) {
    throw new Error(`Blocked internal/private host "${parsed.hostname}" for SSRF protection`);
  }
  const normalized = parsed.toString().replace(/\/+$/, '');
  // Verify stripping known endpoint suffixes still yields a valid root URL
  const root = stripEndpointPathSuffix(normalized);
  if (!root) {
    throw new Error('Invalid Gateway API Base URL');
  }
  return normalized;
}

function optNum(v: unknown): number | undefined {
  if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// KSensor acceleration is reported in milligravity. The analytics engine uses m/s².
const MS2_PER_MG = 9.80665 / 1000;

function parseBleFrame(
  frameData: Record<string, unknown>,
  receivedAtUtc: string | null
): {
  observations: NormalizedBleObservation[];
  aliveGatewayId: string | null;
  invalidRecords: number;
} {
  const gateway = frameData.gmac ?? frameData.mac ?? frameData.gateway_id;
  const rawGmac = typeof gateway === 'string' ? gateway.trim() : '';
  const gatewayId = normalizeHardwareId(rawGmac);
  const msg = String(frameData.msg ?? '').toLowerCase();
  const items = Array.isArray(frameData.obj) ? frameData.obj : [];
  const receipt = parseGaoTimestampOrNull(receivedAtUtc);
  const now = Date.now();
  if (frameData.is_test_packet || !gatewayId || !receipt || Date.parse(receipt) > now) {
    return { observations: [], aliveGatewayId: null, invalidRecords: Math.max(1, items.length) };
  }

  const observations: NormalizedBleObservation[] = [];
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    if (item.is_test_packet) continue;
    const tag = item.dmac ?? item.mac ?? item.beacon_id ?? item.tag_id;
    const rawDmac = typeof tag === 'string' ? tag.trim() : '';
    const tagId = normalizeHardwareId(rawDmac);
    const rssi = optNum(item.rssi ?? item.rssi_dbm);
    if (!tagId || rssi === undefined || rssi < -120 || rssi > 20) continue;

    const rawTime = item.time ?? item.timestamp ?? item.ts_utc;
    const isoTs = parseGaoTimestampOrNull(rawTime);
    if (!isoTs || Date.parse(isoTs) > now) continue;

    const vbattMv = optNum(item.vbatt);
    const explicitBat = optNum(item.battery ?? item.battery_level);

    const obs: NormalizedBleObservation = {
      tag_id: tagId,
      raw_tag_id: rawDmac || tagId,
      gateway_id: gatewayId,
      raw_gateway_id: rawGmac || gatewayId,
      rssi_dbm: rssi,
      timestamp: isoTs,
      raw_timestamp: String(rawTime).trim(),
      received_at_utc: receipt,
      raw_payload: {
        ...item,
        gmac: rawGmac,
        msg: frameData.msg ?? null,
        ...(frameData.seq !== undefined ? { seq: frameData.seq } : {}),
        ...(receivedAtUtc ? { received_at: receivedAtUtc } : {}),
      },
    };

    const t = optNum(item.type);
    if (t !== undefined) obs.type = t;
    if (vbattMv !== undefined) obs.vbatt_mv = vbattMv;
    if (explicitBat !== undefined && explicitBat >= 0 && explicitBat <= 100) obs.battery_pct = explicitBat;
    const temp = optNum(item.temp ?? item.temp_c);
    if (temp !== undefined) obs.temp_c = temp;
    if (typeof item.uuid === 'string' && item.uuid.trim()) obs.uuid = item.uuid.trim();
    const major = optNum(item.majorID ?? item.major);
    if (major !== undefined) obs.major_id = major;
    const minor = optNum(item.minorID ?? item.minor);
    if (minor !== undefined) obs.minor_id = minor;
    const refpower = optNum(item.refpower ?? item.txPower);
    if (refpower !== undefined) obs.refpower = refpower;
    const advCnt = optNum(item.advCnt);
    if (advCnt !== undefined) obs.adv_cnt = advCnt;
    const secCnt = optNum(item.secCnt);
    if (secCnt !== undefined) obs.sec_cnt = secCnt;
    if (typeof item.data1 === 'string' && item.data1.trim()) obs.data1 = item.data1.trim();
    if (typeof item.nid === 'string' && item.nid.trim()) obs.nid = item.nid.trim();
    if (typeof item.sid === 'string' && item.sid.trim()) obs.sid = item.sid.trim();
    if (typeof item.url === 'string' && item.url.trim()) obs.url = item.url.trim();
    for (const field of ['humidity', 'alarm', 'x0', 'y0', 'z0'] as const) {
      const value = optNum(item[field]);
      if (value !== undefined) obs[field] = value;
    }
    if (obs.type === 1 && obs.x0 !== undefined && obs.y0 !== undefined && obs.z0 !== undefined) {
      obs.accel_x = obs.x0 * MS2_PER_MG;
      obs.accel_y = obs.y0 * MS2_PER_MG;
      obs.accel_z = obs.z0 * MS2_PER_MG;
    }

    observations.push(obs);
  }

  return { observations, aliveGatewayId: msg === 'alive' ? gatewayId : null, invalidRecords: items.length - observations.length };
}

function parseBleApiResponse(json: unknown) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Unexpected BLE API response');
  }
  const root = json as Record<string, unknown>;
  if (root.success === false) throw new Error('Upstream BLE API reported an unsuccessful response');
  if (!Object.hasOwn(root, 'data')) throw new Error('BLE API response is missing its data envelope');

  const observations: NormalizedBleObservation[] = [];
  const heartbeatReceipts = new Map<string, string>();
  let invalidRecords = 0;
  for (const entry of Array.isArray(root.data) ? root.data : root.data == null ? [] : [root.data]) {
    if (!entry || typeof entry !== 'object') {
      invalidRecords += 1;
      continue;
    }
    const envelope = entry as Record<string, unknown>;
    const receipt = parseGaoTimestampOrNull(envelope.received_at);
    if (envelope.is_test_packet || !receipt || !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
      invalidRecords += 1;
      continue;
    }
    const parsed = parseBleFrame(envelope.data as Record<string, unknown>, String(envelope.received_at));
    observations.push(...parsed.observations);
    invalidRecords += parsed.invalidRecords;
    const gateway = parsed.aliveGatewayId;
    if (gateway && receipt > (heartbeatReceipts.get(gateway) ?? '')) heartbeatReceipts.set(gateway, receipt);
  }

  return { observations, heartbeatReceipts, invalidRecords };
}

function parseUhfApiResponse(
  endpointKey: 'uhf_latest' | 'uhf_history',
  json: unknown
): NormalizedUhfObservation[] {
  if (!json || typeof json !== 'object') {
    throw new Error('Unexpected non-object JSON response');
  }
  const root = json as Record<string, unknown>;
  const results: NormalizedUhfObservation[] = [];

  const extractBatch = (batchObj: Record<string, unknown>) => {
    const recAt =
      typeof batchObj.received_at === 'string'
        ? parseGaoTimestamp(batchObj.received_at)
        : new Date().toISOString();
    const list = Array.isArray(batchObj.data) ? batchObj.data : [];
    for (const rawItem of list) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const epc = String(item.epc ?? '').trim();
      const serialno = String(item.serialno ?? '').trim();
      if (!epc || !serialno) continue;

      results.push({
        epc,
        serialno,
        antenna: optNum(item.ant) ?? null,
        read_count: optNum(item.count) ?? null,
        rssi: optNum(item.rssi) ?? null,
        customcode: String(item.customcode ?? ''),
        reader_timestamp: String(item.timestamp ?? ''),
        received_at_utc: recAt,
        raw_payload: { ...item, received_at: batchObj.received_at ?? recAt },
      });
    }
  };

  if (endpointKey === 'uhf_latest') {
    if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
      extractBatch(root.data as Record<string, unknown>);
    }
  } else {
    const batches = Array.isArray(root.data) ? root.data : [];
    for (const b of batches) {
      if (b && typeof b === 'object') {
        extractBatch(b as Record<string, unknown>);
      }
    }
  }

  return results;
}

class GatewayApiService {
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<GatewayApiEndpointKey, Promise<Awaited<ReturnType<GatewayApiService['fetchAndProcessEndpoint']>>>>();
  private initialPollTimer: ReturnType<typeof setTimeout> | null = null;

  getConfig(): GatewayApiConfigRow {
    const row = db.prepare('SELECT * FROM gateway_api_config WHERE id = 1').get() as GatewayApiConfigRow | undefined;
    if (row) return row;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO gateway_api_config (id, base_url, timeout_ms, poll_interval_ms, auto_poll_enabled, auth_type, auth_header_name, auth_credentials_enc, query_params_json, updated_at_utc)
       VALUES (1, 'https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest', 10000, 5000, 1, 'none', 'Authorization', '', '{}', ?)`
    ).run(now);
    return db.prepare('SELECT * FROM gateway_api_config WHERE id = 1').get() as GatewayApiConfigRow;
  }

  getSafeConfig() {
    const cfg = this.getConfig();
    let queryParams: Record<string, string> = {};
    try {
      queryParams = JSON.parse(cfg.query_params_json || '{}');
    } catch {
      queryParams = {};
    }
    return {
      base_url: cfg.base_url,
      timeout_ms: cfg.timeout_ms,
      poll_interval_ms: cfg.poll_interval_ms,
      auto_poll_enabled: Boolean(cfg.auto_poll_enabled),
      auth_type: cfg.auth_type,
      auth_header_name: cfg.auth_header_name,
      has_credentials: Boolean(cfg.auth_credentials_enc),
      query_params: queryParams,
      updated_at_utc: cfg.updated_at_utc,
    };
  }

  updateConfig(input: {
    base_url?: string;
    timeout_ms?: number;
    poll_interval_ms?: number;
    auto_poll_enabled?: boolean;
    auth_type?: 'none' | 'bearer' | 'api_key' | 'basic';
    auth_header_name?: string;
    credentials?: string;
    clear_credentials?: boolean;
    query_params?: Record<string, string>;
  }) {
    const current = this.getConfig();
    const nextBaseUrl = input.base_url ? validateGatewayApiBaseUrl(input.base_url) : current.base_url;
    const nextTimeout =
      input.timeout_ms !== undefined ? Math.min(30000, Math.max(1500, Number(input.timeout_ms))) : current.timeout_ms;
    const nextInterval =
      input.poll_interval_ms !== undefined
        ? Math.min(120000, Math.max(5000, Number(input.poll_interval_ms)))
        : current.poll_interval_ms;
    const nextAutoPoll =
      input.auto_poll_enabled !== undefined ? (input.auto_poll_enabled ? 1 : 0) : current.auto_poll_enabled;
    const nextAuthType = input.auth_type || current.auth_type;
    const nextHeaderName = input.auth_header_name?.trim() || current.auth_header_name || 'Authorization';
    let nextCredsEnc = current.auth_credentials_enc;
    if (input.clear_credentials) {
      nextCredsEnc = '';
    } else if (input.credentials !== undefined && input.credentials.trim() !== '') {
      nextCredsEnc = encryptCredential(input.credentials.trim());
    }
    const nextQueryParams =
      input.query_params !== undefined ? JSON.stringify(input.query_params) : current.query_params_json;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE gateway_api_config
       SET base_url = ?, timeout_ms = ?, poll_interval_ms = ?, auto_poll_enabled = ?,
           auth_type = ?, auth_header_name = ?, auth_credentials_enc = ?, query_params_json = ?, updated_at_utc = ?
       WHERE id = 1`
    ).run(
      nextBaseUrl,
      nextTimeout,
      nextInterval,
      nextAutoPoll,
      nextAuthType,
      nextHeaderName,
      nextCredsEnc,
      nextQueryParams,
      now
    );

    this.restartPolling();
    return this.getSafeConfig();
  }

  getAllEndpointStatuses() {
    const cfg = this.getConfig();
    const rows = db
      .prepare("SELECT * FROM gateway_api_endpoints WHERE endpoint_key IN ('ble_latest', 'ble_history') ORDER BY endpoint_key DESC")
      .all() as GatewayApiEndpointRow[];

    return rows.map((r) => {
      let rawPreview: string | null = null;
      let isTruncated = false;
      if (r.raw_response_json) {
        if (r.raw_response_json.length > 24000) {
          rawPreview = r.raw_response_json.slice(0, 24000);
          isTruncated = true;
        } else {
          rawPreview = r.raw_response_json;
        }
      }
      const rootBase = stripEndpointPathSuffix(cfg.base_url);
      return {
        endpoint_key: r.endpoint_key,
        label: r.label,
        path: r.path,
        full_url: `${rootBase}${r.path}`,
        status: r.status,
        http_status: r.http_status,
        response_time_ms: r.response_time_ms,
        records_received: r.records_received,
        last_success_utc: r.last_success_utc,
        last_attempt_utc: r.last_attempt_utc,
        last_error: r.last_error,
        raw_response_preview: rawPreview,
        raw_response_bytes: r.raw_response_json ? r.raw_response_json.length : 0,
        raw_is_truncated: isTruncated,
        normalized_preview: r.normalized_preview_json ? JSON.parse(r.normalized_preview_json) : [],
      };
    });
  }

  getRawEndpointResponse(endpointKey: GatewayApiEndpointKey): string | null {
    const row = db
      .prepare('SELECT raw_response_json FROM gateway_api_endpoints WHERE endpoint_key = ?')
      .get(endpointKey) as { raw_response_json: string | null } | undefined;
    return row?.raw_response_json ?? null;
  }

  private buildRequestUrl(baseUrl: string, path: string, queryParamsJson: string): string {
    const cleanBase = stripEndpointPathSuffix(baseUrl);
    const url = new URL(`${cleanBase}${path}`);
    try {
      const params = JSON.parse(queryParamsJson || '{}') as Record<string, string>;
      for (const [k, v] of Object.entries(params)) {
        if (k.trim() && v !== undefined && v !== null && String(v) !== '') {
          url.searchParams.set(k.trim(), String(v));
        }
      }
    } catch {
      // ignore malformed saved params
    }
    return url.toString();
  }

  private buildAuthHeaders(cfg: GatewayApiConfigRow): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (cfg.auth_type === 'none' || !cfg.auth_credentials_enc) return headers;
    const secret = decryptCredential(cfg.auth_credentials_enc);
    if (!secret) return headers;
    if (cfg.auth_type === 'bearer') {
      headers[cfg.auth_header_name || 'Authorization'] = secret.startsWith('Bearer ') ? secret : `Bearer ${secret}`;
    } else if (cfg.auth_type === 'api_key') {
      headers[cfg.auth_header_name || 'x-api-key'] = secret;
    } else if (cfg.auth_type === 'basic') {
      const encoded = Buffer.from(secret).toString('base64');
      headers[cfg.auth_header_name || 'Authorization'] = `Basic ${encoded}`;
    }
    return headers;
  }

  async fetchAndProcessEndpoint(
    endpointKey: GatewayApiEndpointKey,
    opts?: { ingest?: boolean }
  ): Promise<{
    endpoint_key: GatewayApiEndpointKey;
    status: GatewayApiStatus;
    http_status: number | null;
    response_time_ms: number;
    records_received: number;
    ingested_new_count: number;
    dedup_skipped_count: number;
    last_error: string | null;
  }> {
    if (!endpointKey.startsWith('ble_')) {
      return {
        endpoint_key: endpointKey,
        status: 'NOT TESTED',
        http_status: null,
        response_time_ms: 0,
        records_received: 0,
        ingested_new_count: 0,
        dedup_skipped_count: 0,
        last_error: 'Only BLE telemetry endpoints are enabled.',
      };
    }

    const cfg = this.getConfig();
    const path = ENDPOINT_PATHS[endpointKey];
    const url = this.buildRequestUrl(cfg.base_url, path, cfg.query_params_json);
    const headers = this.buildAuthHeaders(cfg);
    const attemptUtc = new Date().toISOString();
    const startMs = Date.now();

    let status: GatewayApiStatus = 'ERROR';
    let httpStatus: number | null = null;
    let lastError: string | null = null;
    let rawText: string | null = null;
    let recordsReceived = 0;
    let ingestedNew = 0;
    let dedupSkipped = 0;
    let normalizedPreview: unknown[] = [];

    try {
      let resp: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        resp = await fetch(url, {
          method: 'GET',
          headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(Math.min(30000, Math.max(1500, cfg.timeout_ms || 10000))),
        });
        httpStatus = resp.status;
        rawText = await resp.text();
        const isTransient = resp.status === 404 || resp.status === 502 || resp.status === 503 || resp.status === 504;
        if (isTransient && attempt === 0) {
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        break;
      }

      if (!resp || rawText === null) {
        throw new Error('No response received from gateway API');
      }

      if (resp.status === 401 || resp.status === 403) {
        status = 'UNAUTHORIZED';
        lastError = `HTTP ${resp.status} ${resp.statusText || 'Unauthorized'}`;
      } else if (!resp.ok) {
        status = 'ERROR';
        const trimmed = rawText.trim();
        const looksHtml = trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.startsWith('<HTML');
        if (looksHtml) {
          lastError = `HTTP ${resp.status} ${resp.statusText || 'Error'} — remote endpoint (${url}) returned an HTML ${resp.status} page. Verify the Base URL or click Manual Test API to retry.`;
        } else {
          lastError = `HTTP ${resp.status} ${resp.statusText}: ${trimmed.slice(0, 180)}`;
        }
      } else {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          status = 'ERROR';
          lastError = 'Invalid JSON response returned by gateway API';
          parsedJson = null;
        }

        if (parsedJson !== null) {
          if (endpointKey === 'ble_latest' || endpointKey === 'ble_history') {
            // A gateway clock slightly ahead of this host can otherwise fail the future-date check.
            if (endpointKey === 'ble_latest') {
              const receipt = (parsedJson as {data?: {received_at?: string}}).data?.received_at;
              const waitMs = Date.parse(receipt ?? '') - Date.now();
              if (waitMs > 0 && waitMs <= 2500) await new Promise(resolve => setTimeout(resolve, waitMs));
            }
            const parsed = parseBleApiResponse(parsedJson);
            if (parsed.invalidRecords > 0 && !parsed.observations.length && !parsed.heartbeatReceipts.size) {
              throw new Error('BLE API returned packets without valid identifiers, RSSI, or timestamps');
            }
            const ignoredGateways = new Set(getIgnoredGatewayIds());
            const activeObservations = parsed.observations.filter((o) => !isGatewayIgnored(o.gateway_id, ignoredGateways));
            const activeAliveGateways = [...parsed.heartbeatReceipts].filter(([gw]) => !isGatewayIgnored(gw, ignoredGateways));
            recordsReceived = activeObservations.length;
            const latestFirst = [...activeObservations].sort((a, b) =>
              b.received_at_utc.localeCompare(a.received_at_utc) || b.timestamp.localeCompare(a.timestamp)
            );
            normalizedPreview = latestFirst.slice(0, 5).map(({ raw_payload, ...packet }) => packet);

            if (recordsReceived === 0 && activeAliveGateways.length === 0) {
              status = 'NO DATA';
            } else {
              status = 'CONNECTED';
            }

            if (opts?.ingest) {
              for (const [gateway, receipt] of endpointKey === 'ble_latest' ? activeAliveGateways : []) {
                touchLiveGatewayHeartbeat(gateway, 'gateway-rest-api', receipt);
              }
              const ingestStats = await this.ingestBleObservations(
                activeObservations,
                endpointKey
              );
              ingestedNew = ingestStats.inserted;
              dedupSkipped = ingestStats.skipped;

              if (endpointKey === 'ble_latest' && activeObservations.length > 0) {
                const byGw = new Map<string, { recAt: string; rawCount: number; tags: Set<string> }>();
                for (const obs of activeObservations) {
                  const recAtIso = obs.received_at_utc;
                  let entry = byGw.get(obs.gateway_id);
                  if (!entry) {
                    entry = { recAt: recAtIso, rawCount: 0, tags: new Set<string>() };
                    byGw.set(obs.gateway_id, entry);
                  } else if (recAtIso > entry.recAt) {
                    entry.recAt = recAtIso;
                  }
                  entry.rawCount += 1;
                  entry.tags.add(obs.tag_id);
                }
                const previous = getLatestLiveTagSnapshots();
                const updates: Record<string, LatestLiveGatewaySnapshot> = {};
                for (const [gwId, entry] of byGw.entries()) {
                  if (previous[gwId]?.received_at_utc > entry.recAt) continue;
                  updates[gwId] = {
                    received_at_utc: entry.recAt,
                    updated_at_utc: attemptUtc,
                    raw_dmac_count: entry.rawCount,
                    tag_ids: Array.from(entry.tags),
                  };
                }
                if (Object.keys(updates).length) {
                  const hasFreshData = activeObservations.some((obs) =>
                    isFreshGatewayApiPacket(obs.timestamp, obs.received_at_utc)
                  );
                  saveLatestLiveTagSnapshots(updates, hasFreshData && Object.keys(updates).length === byGw.size);
                  if (hasFreshData && Object.keys(updates).length === byGw.size) {
                    pruneStaleUnassignedLiveBeacons(getLatestLiveTagIds('LIVE'));
                  }
                }
                this.updateStaleApiGatewayDiagnostics(byGw, attemptUtc);
              } else if (endpointKey === 'ble_latest') {
                this.updateStaleApiGatewayDiagnostics(new Map(), attemptUtc);
              }
            }
          } else {
            const uhfItems = parseUhfApiResponse(endpointKey, parsedJson);
            recordsReceived = uhfItems.length;
            normalizedPreview = uhfItems.slice(0, 5);
            status = recordsReceived > 0 ? 'CONNECTED' : 'NO DATA';

            if (opts?.ingest && uhfItems.length > 0) {
              const ingestStats = this.ingestUhfObservations(uhfItems);
              ingestedNew = ingestStats.inserted;
              dedupSkipped = ingestStats.skipped;
            }
          }
        }
      }
    } catch (err) {
      status = 'ERROR';
      if (err instanceof Error && err.name === 'TimeoutError') {
        lastError = `Request timed out after ${cfg.timeout_ms}ms`;
      } else {
        lastError = err instanceof Error ? err.message : 'Network connection failure';
      }
    }

    const responseTimeMs = Date.now() - startMs;
    const isSuccess = status === 'CONNECTED' || status === 'NO DATA';
    const trimmedRaw = rawText ? rawText.trim() : '';
    const isHtmlErrorBody =
      !isSuccess &&
      (trimmedRaw.startsWith('<!DOCTYPE') ||
        trimmedRaw.startsWith('<html') ||
        trimmedRaw.startsWith('<HTML'));
    const storedRawText = isHtmlErrorBody ? null : rawText;

    db.prepare(
      `UPDATE gateway_api_endpoints
       SET status = ?,
           http_status = ?,
           response_time_ms = ?,
           records_received = ?,
           last_success_utc = CASE WHEN ? = 1 THEN ? ELSE last_success_utc END,
           last_attempt_utc = ?,
           last_error = ?,
           raw_response_json = CASE WHEN ? IS NOT NULL AND COALESCE(raw_response_json, '') <> ? THEN ? ELSE raw_response_json END,
           normalized_preview_json = ?
       WHERE endpoint_key = ?`
    ).run(
      status,
      httpStatus,
      responseTimeMs,
      recordsReceived,
      isSuccess ? 1 : 0,
      attemptUtc,
      attemptUtc,
      lastError,
      storedRawText,
      storedRawText ?? '',
      storedRawText,
      JSON.stringify(normalizedPreview),
      endpointKey
    );

    if (!isSuccess && lastError) {
      logGatewayEvent({
        gatewayId: 'GATEWAY-API',
        eventType: 'API_FETCH_ERROR',
        status,
        message: `${endpointKey} failed (${lastError})`,
        latencyMs: responseTimeMs,
        dataMode: 'LIVE',
      });
    }

    realtimeHub.broadcast(
      'gateway:status',
      { source: 'gateway_api', endpoint_key: endpointKey, status, records_received: recordsReceived },
      'LIVE'
    );

    return {
      endpoint_key: endpointKey,
      status,
      http_status: httpStatus,
      response_time_ms: responseTimeMs,
      records_received: recordsReceived,
      ingested_new_count: ingestedNew,
      dedup_skipped_count: dedupSkipped,
      last_error: lastError,
    };
  }

  /**
   * Annotates cloud-polled gateways whose upstream API feed is reachable (HTTP 200)
   * but returning stale hardware timestamps beyond the offline threshold.
   */
  private updateStaleApiGatewayDiagnostics(
    latestBatchByGw: Map<string, { recAt: string; rawCount: number; tags: Set<string> }>,
    nowIso: string
  ): void {
    const settingRow = db
      .prepare("SELECT value_json FROM system_settings WHERE key = 'data.gatewayOfflineSec'")
      .get() as { value_json: string } | undefined;
    let globalOfflineSec = GATEWAY_OFFLINE_DEFAULT_SEC;
    if (settingRow) {
      try {
        const parsed = Number(JSON.parse(settingRow.value_json));
        if (Number.isFinite(parsed) && parsed > 0) globalOfflineSec = parsed;
      } catch {
        // use default
      }
    }

    const nowMs = Date.parse(nowIso) || Date.now();
    const apiGateways = db
      .prepare(
        `SELECT gateway_id, status, last_data_utc, last_heartbeat_utc, heartbeat_interval_ms
         FROM gateways
         WHERE data_mode = 'LIVE'
           AND UPPER(TRIM(COALESCE(status, ''))) <> 'DISABLED'
           AND http_endpoint IS NULL
           AND (ip_address = 'gateway-api' OR firmware_version = 'gateway-rest-api')`
      )
      .all() as Array<{
      gateway_id: string;
      status: string;
      last_data_utc: string | null;
      last_heartbeat_utc: string | null;
      heartbeat_interval_ms: number | null;
    }>;

    for (const gw of apiGateways) {
      const upper = (gw.status || '').trim().toUpperCase();
      if (upper === 'ONLINE') continue;
      const batchRecAt = latestBatchByGw.get(gw.gateway_id)?.recAt ?? null;
      const candidates = [batchRecAt, gw.last_data_utc, gw.last_heartbeat_utc]
        .map((ts) => (ts ? Date.parse(ts) : 0))
        .filter((ms) => Number.isFinite(ms) && ms > 0 && ms <= nowMs);
      const newestMs = candidates.length > 0 ? Math.max(...candidates) : 0;
      const offlineWindowSec = getGatewayOfflineWindowSec(globalOfflineSec, gw.heartbeat_interval_ms);
      if (newestMs === 0) {
        const msg = `Upstream Gateway API reachable (HTTP 200), but no recent packets have been received for ${gw.gateway_id}.`;
        db.prepare(
          "UPDATE gateways SET status = 'OFFLINE', connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(msg, gw.gateway_id);
        continue;
      }
      const ageSec = Math.max(0, Math.round((nowMs - newestMs) / 1000));
      if (ageSec > offlineWindowSec) {
        const newestIso = new Date(newestMs).toISOString();
        const msg = `Upstream Gateway API reachable (HTTP 200), but latest packet for ${gw.gateway_id} is stale (${ageSec}s old, last data ${newestIso} > ${offlineWindowSec}s threshold). Check physical gateway power/network.`;
        db.prepare(
          "UPDATE gateways SET status = 'OFFLINE', connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(msg, gw.gateway_id);
      }
    }
  }

  private async ingestBleObservations(
    observations: NormalizedBleObservation[],
    endpointKey: 'ble_latest' | 'ble_history'
  ): Promise<{ inserted: number; skipped: number }> {
    if (observations.length === 0) return { inserted: 0, skipped: 0 };

    const isBackfill = endpointKey === 'ble_history';
    // Sort chronologically so movement & out-of-order tracking stay consistent
    const sorted = [...observations].sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    let inserted = 0;
    let skipped = 0;
    let hasCurrentObservations = false;
    const seenInBatch = new Set<string>();
    const ignoredGateways = new Set(getIgnoredGatewayIds());
    const distinct = sorted.filter((obs) => {
      const key = JSON.stringify([obs.tag_id, obs.gateway_id, obs.timestamp, obs.rssi_dbm, obs.type ?? null]);
      if (isGatewayIgnored(obs.gateway_id, ignoredGateways) || seenInBatch.has(key)) {
        skipped += 1;
        return false;
      }
      seenInBatch.add(key);
      return true;
    });

    // Keep SQL parameter counts bounded and resolve exact duplicates in one query per block.
    const blockSize = 100;
    const ingestSlice = db.transaction((inputs: BleObservationInput[], startAt: number) => {
      const deadline = performance.now() + 25;
      let index = startAt;
      do {
        const result = processObservationSync(inputs[index], 'LIVE');
        if (result.status === 'already_recorded' || result.status === 'deduplicated' || result.status === 'ignored_gateway') {
          skipped += 1;
        } else {
          inserted += 1;
          if (result.status !== 'historical_observation') hasCurrentObservations = true;
        }
        index += 1;
      } while (index < inputs.length && performance.now() < deadline);
      return index;
    });

    for (let offset = 0; offset < distinct.length; offset += blockSize) {
      const block = distinct.slice(offset, offset + blockSize);
      const values = block.map((_, index) => `(${index}, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS DOUBLE PRECISION), CAST(? AS INTEGER))`).join(', ');
      const recorded = db.prepare(
        `WITH incoming(packet_index, beacon_id, gateway_id, ts_utc, rssi_dbm, tag_type) AS (VALUES ${values})
         SELECT packet_index FROM incoming i WHERE EXISTS (
           SELECT 1 FROM telemetry_ble_observations r WHERE r.data_mode = 'LIVE'
             AND r.beacon_id = i.beacon_id AND r.gateway_id = i.gateway_id
             AND r.ts_utc = i.ts_utc AND r.rssi_dbm = i.rssi_dbm
             AND (r.tag_type = i.tag_type OR (r.tag_type IS NULL AND i.tag_type IS NULL))
         )`
      ).all(...block.flatMap((obs) => [obs.tag_id, obs.gateway_id, obs.timestamp, obs.rssi_dbm, obs.type ?? null])) as Array<{ packet_index: number }>;
      const alreadyRecorded = new Set(recorded.map((row) => row.packet_index));

      if (recorded.length > 0) {
        // Restore a registry entry if its packet still exists but the beacon was pruned.
        const duplicates = block.filter((_, index) => alreadyRecorded.has(index));
        const placeholders = duplicates.map(() => "(?, 'Live BLE Beacon', ?, 0, ?, ?, ?, ?, ?, 'LIVE', ?)").join(', ');
        db.prepare(
          `INSERT OR IGNORE INTO beacons (beacon_id, device_model, battery_level, imu_available, status,
             last_seen_utc, signal_status, last_rssi, last_temp_c, data_mode, created_at)
           VALUES ${placeholders}`
        ).run(...duplicates.flatMap((obs) => [
          obs.tag_id,
          obs.battery_pct ?? null,
          obs.battery_pct !== undefined && obs.battery_pct < getBatteryThresholds().low ? 'Low Battery' : 'Active',
          obs.timestamp,
          classifyBleSignal(obs.rssi_dbm),
          obs.rssi_dbm,
          obs.temp_c ?? null,
          obs.received_at_utc || new Date().toISOString(),
        ]));
        skipped += duplicates.length;
      }

      const pendingInputs: BleObservationInput[] = block
        .filter((_, index) => !alreadyRecorded.has(index))
        .map((obs) => ({
          beacon_id: obs.tag_id,
          gateway_id: obs.gateway_id,
          ts_utc: obs.timestamp,
          raw_timestamp: obs.raw_timestamp,
          rssi_dbm: obs.rssi_dbm,
          temp_c: obs.temp_c ?? null,
          accel_x: obs.accel_x ?? null,
          accel_y: obs.accel_y ?? null,
          accel_z: obs.accel_z ?? null,
          battery: obs.battery_pct ?? null,
          uuid: obs.uuid ?? null,
          major: obs.major_id ?? null,
          minor: obs.minor_id ?? null,
          tx_power: obs.refpower ?? null,
          tag_type: obs.type ?? null,
          raw_payload: obs.raw_payload,
          source_endpoint: endpointKey,
          received_at_utc: obs.received_at_utc,
          skip_exact_duplicate: true,
          skip_congestion_update: true,
          skip_ws_broadcast: true,
          is_historical_backfill: isBackfill,
          source: 'gateway-rest-api',
        }));

      for (let index = 0; index < pendingInputs.length;) {
        index = ingestSlice(pendingInputs, index);
        // Yield only after committing the slice so reads never see a half-written packet.
        if (index < pendingInputs.length) await yieldToRequests();
      }
      if (offset + blockSize < distinct.length) await yieldToRequests();
    }

    if (inserted > 0) {
      if (hasCurrentObservations) updateCongestionSnapshot('LIVE');
      realtimeHub.broadcast(
        'telemetry:updated',
        { source: endpointKey, inserted, skipped },
        'LIVE'
      );
    }

    return { inserted, skipped };
  }

  private ingestUhfObservations(items: NormalizedUhfObservation[]): { inserted: number; skipped: number } {
    if (items.length === 0) return { inserted: 0, skipped: 0 };
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO uhf_rfid_observations
       (epc, serialno, antenna, read_count, rssi, customcode, reader_timestamp, received_at_utc, raw_payload_json, data_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'LIVE')`
    );

    let inserted = 0;
    const tx = db.transaction((rows: NormalizedUhfObservation[]) => {
      for (const item of rows) {
        const res = stmt.run(
          item.epc,
          item.serialno,
          item.antenna,
          item.read_count,
          item.rssi,
          item.customcode,
          item.reader_timestamp,
          item.received_at_utc,
          JSON.stringify(item.raw_payload)
        );
        if (res.changes > 0) inserted += 1;
      }
    });
    tx(items);
    return { inserted, skipped: items.length - inserted };
  }

  async refreshAllEndpoints(includeHistory = true) {
    const keys: GatewayApiEndpointKey[] = includeHistory ? ['ble_latest', 'ble_history'] : ['ble_latest'];
    const results = await Promise.all(keys.map(key => {
      const existing = this.pending.get(key);
      if (existing) return existing;
      const request = this.fetchAndProcessEndpoint(key, { ingest: true })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, request);
      return request;
    }));
    return { skipped: false, results };
  }

  startPolling() {
    this.stopPolling();
    const cfg = this.getConfig();
    if (!cfg.auto_poll_enabled) return;

    // Poll only ble_latest in the background to prevent multi-thousand-row ble_history loops from blocking the server.
    this.initialPollTimer = setTimeout(() => {
      this.initialPollTimer = null;
      this.refreshAllEndpoints(false).catch(() => {});
    }, 1500);

    const intervalMs = Math.min(120000, Math.max(5000, cfg.poll_interval_ms || 5000));
    this.pollTimer = setInterval(() => {
      if (!this.getConfig().auto_poll_enabled) return;
      this.refreshAllEndpoints(false).catch(() => {});
    }, intervalMs);
  }

  stopPolling() {
    if (this.initialPollTimer) {
      clearTimeout(this.initialPollTimer);
      this.initialPollTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  restartPolling() {
    this.startPolling();
  }

  getLiveObservedTags(limit = 300) {
    const summary = getLatestLiveTelemetrySummary('LIVE');
    const hasSnapshot = summary.tagIds.size > 0 && Boolean(summary.gatewayId);
    const latestPairs = new Map<string, Set<string>>();
    if (summary.gatewayId && summary.tagIds.size > 0) {
      latestPairs.set(summary.gatewayId, summary.tagIds);
    }

    let allRows: Array<Record<string, unknown>> = [];
    if (hasSnapshot && summary.gatewayId && !isGatewayIgnored(summary.gatewayId)) {
      const tagList = Array.from(summary.tagIds);
      const blockSize = 300;
      for (let i = 0; i < tagList.length; i += blockSize) {
        const chunk = tagList.slice(i, i + blockSize);
        const valueList = chunk.map(() => '(CAST(? AS TEXT))').join(', ');
        const rowsChunk = db
          .prepare(
            `WITH snapshot_tags(beacon_id) AS (VALUES ${valueList})
             SELECT r.id, r.beacon_id as tag_id, r.gateway_id, r.ts_utc as timestamp, r.raw_timestamp,
                    r.received_at_utc, r.rssi_dbm, r.temp_c, r.battery, r.tag_type, r.source_endpoint,
                    r.payload_json,
                    g.status as gateway_status, g.name as gateway_name, g.assigned_zone_id,
                    z.name as assigned_zone_name, z.zone_code as assigned_zone_code,
                    a.asset_id as bound_asset_id, a.name as bound_asset_name, a.asset_type as bound_asset_type,
                    a.workflow_status, a.zone_confidence
             FROM raw_ble_observations r
             INNER JOIN (
               SELECT (
                 SELECT r2.id
                 FROM raw_ble_observations r2
                 WHERE r2.data_mode = 'LIVE'
                   AND r2.is_duplicate = 0
                   AND r2.is_test_packet = 0
                   AND r2.beacon_id = t.beacon_id
                   AND r2.gateway_id = ?
                 ORDER BY r2.id DESC
                 LIMIT 1
               ) AS max_id
               FROM snapshot_tags t
             ) latest ON latest.max_id = r.id
             LEFT JOIN gateways g ON g.gateway_id = r.gateway_id AND g.data_mode = 'LIVE'
             LEFT JOIN zones z ON z.id = g.assigned_zone_id
             LEFT JOIN assets a ON a.beacon_id = r.beacon_id AND a.data_mode = 'LIVE'`
          )
          .all(...chunk, summary.gatewayId) as Array<Record<string, unknown>>;
        allRows.push(...rowsChunk);
      }
      allRows.sort((a, b) => {
        const tsCmp = String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
        return tsCmp !== 0 ? tsCmp : Number(b.rssi_dbm || -120) - Number(a.rssi_dbm || -120);
      });
    } else if (!hasSnapshot) {
      allRows = db
        .prepare(
          `SELECT r.id, r.beacon_id as tag_id, r.gateway_id, r.ts_utc as timestamp, r.raw_timestamp,
                  r.received_at_utc, r.rssi_dbm, r.temp_c, r.battery, r.tag_type, r.source_endpoint,
                  r.payload_json,
                  g.status as gateway_status, g.name as gateway_name, g.assigned_zone_id,
                  z.name as assigned_zone_name, z.zone_code as assigned_zone_code,
                  a.asset_id as bound_asset_id, a.name as bound_asset_name, a.asset_type as bound_asset_type,
                  a.workflow_status, a.zone_confidence
           FROM telemetry_ble_observations r
           INNER JOIN (
             SELECT gateway_id, MAX(received_at_utc) as max_rec
             FROM telemetry_ble_observations
             WHERE data_mode = 'LIVE' AND is_duplicate = 0
             GROUP BY gateway_id
           ) gw_latest ON gw_latest.gateway_id = r.gateway_id AND gw_latest.max_rec = r.received_at_utc
           INNER JOIN (
             SELECT beacon_id, gateway_id, received_at_utc, MAX(id) as max_id
             FROM telemetry_ble_observations
             WHERE data_mode = 'LIVE' AND is_duplicate = 0
             GROUP BY beacon_id, gateway_id, received_at_utc
           ) latest ON latest.max_id = r.id
           LEFT JOIN gateways g ON g.gateway_id = r.gateway_id AND g.data_mode = 'LIVE'
           LEFT JOIN zones z ON z.id = g.assigned_zone_id
           LEFT JOIN assets a ON a.beacon_id = r.beacon_id AND a.data_mode = 'LIVE'
           ORDER BY r.ts_utc DESC, r.rssi_dbm DESC`
        )
        .all() as Array<Record<string, unknown>>;
    }

    const rows = allRows
      .filter((r) => {
        const gwId = String(r.gateway_id);
        if (isGatewayIgnored(gwId)) return false;
        if (!hasSnapshot) return true;
        const allowedTags = latestPairs.get(gwId);
        return Boolean(allowedTags && allowedTags.has(String(r.tag_id)));
      })
      .slice(0, limit);

    const gwZonesMap = getGatewayZonesMap('LIVE');
    const nowMs = Date.now();
    return rows.map((r) => {
      const tsMs = r.timestamp ? new Date(String(r.timestamp)).getTime() : 0;
      const ageSec = tsMs > 0 ? Math.max(0, Math.round((nowMs - tsMs) / 1000)) : null;
      const gwOnline = String(r.gateway_status || '').toUpperCase() === 'ONLINE';
      const mappedZones = gwZonesMap.get(String(r.gateway_id)) || [];
      const hasMappedZone = mappedZones.length > 0 || (r.assigned_zone_id !== null && r.assigned_zone_id !== undefined);
      const zoneLabel =
        mappedZones.length > 0
          ? mappedZones.map((z) => z.zone_name).join(', ')
          : r.assigned_zone_name
          ? String(r.assigned_zone_name)
          : null;
      const estimatedZone = hasMappedZone && gwOnline ? zoneLabel : null;

      let parsedPayload: Record<string, unknown> = {};
      try {
        parsedPayload = JSON.parse(String(r.payload_json || '{}'));
      } catch {
        parsedPayload = {};
      }
      const norm = (parsedPayload.normalized || {}) as Record<string, unknown>;

      return {
        tag_id: String(r.tag_id),
        gateway_id: String(r.gateway_id),
        gateway_name: r.gateway_name ? String(r.gateway_name) : String(r.gateway_id),
        gateway_status: String(r.gateway_status || 'UNKNOWN'),
        rssi_dbm: Number(r.rssi_dbm),
        timestamp: String(r.timestamp),
        raw_timestamp: r.raw_timestamp ? String(r.raw_timestamp) : String(r.timestamp),
        received_at_utc: String(r.received_at_utc),
        data_freshness_sec: ageSec,
        estimated_zone: estimatedZone,
        zone_estimation_status: !hasMappedZone
          ? 'Unmapped Gateway'
          : !gwOnline
          ? 'Gateway Offline'
          : 'Mapped Zone',
        bound_asset_id: r.bound_asset_id ? String(r.bound_asset_id) : null,
        bound_asset_name: r.bound_asset_name ? String(r.bound_asset_name) : null,
        battery_pct: r.battery !== null ? Number(r.battery) : null,
        temp_c: r.temp_c !== null ? Number(r.temp_c) : null,
        tag_type: r.tag_type !== null ? Number(r.tag_type) : null,
        uuid: typeof norm.uuid === 'string' ? norm.uuid : null,
        major_id: typeof norm.major_id === 'number' ? norm.major_id : null,
        minor_id: typeof norm.minor_id === 'number' ? norm.minor_id : null,
        source_endpoint: r.source_endpoint ? String(r.source_endpoint) : null,
        raw_payload: parsedPayload.raw_payload ?? parsedPayload,
      };
    });
  }

  getDataSufficiencyReport(mode: DataMode, knownTotalObs?: number) {
    const totalObs =
      knownTotalObs !== undefined
        ? knownTotalObs
        : (
            db.prepare('SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE data_mode = ? AND is_duplicate = 0').get(mode) as {
              c: number;
            }
          ).c;
    const totalGateways = (
      db.prepare('SELECT COUNT(*) as c FROM gateways WHERE data_mode = ?').get(mode) as { c: number }
    ).c;
    const mappedGateways = (
      db
        .prepare(
          `SELECT COUNT(DISTINCT g.gateway_id) as c
           FROM gateways g
           WHERE g.data_mode = ?
             AND (
               g.assigned_zone_id IS NOT NULL
               OR EXISTS (SELECT 1 FROM gateway_zones gz WHERE gz.gateway_id = g.gateway_id AND gz.data_mode = g.data_mode)
             )`
        )
        .get(mode) as {
        c: number;
      }
    ).c;
    const boundAssets = (
      db.prepare("SELECT COUNT(*) as c FROM assets WHERE data_mode = ? AND beacon_id IS NOT NULL AND beacon_id != ''").get(mode) as {
        c: number;
      }
    ).c;
    const assetsInMappedZones = (
      db.prepare('SELECT COUNT(*) as c FROM assets WHERE data_mode = ? AND current_zone_id IS NOT NULL').get(mode) as {
        c: number;
      }
    ).c;
    const totalTransitions = (
      db.prepare('SELECT COUNT(*) as c FROM movement_history WHERE data_mode = ?').get(mode) as { c: number }
    ).c;

    const issues: string[] = [];
    if (totalObs === 0) {
      issues.push('No BLE telemetry observations have been ingested yet.');
    }
    if (totalGateways > 0 && mappedGateways === 0) {
      issues.push(
        `${totalGateways} gateway(s) detected, but none are assigned to warehouse zones (Receiving / Storage / Dispatch).`
      );
    }
    if (boundAssets === 0) {
      issues.push('No assets (carts/totes) are bound to observed BLE tag IDs yet.');
    } else if (assetsInMappedZones === 0) {
      issues.push('Registered assets do not yet have confirmed mapped-zone observations.');
    }

    const sufficientForEta = assetsInMappedZones > 0 && totalObs >= 2;
    const sufficientForSequenceAnomaly = totalTransitions >= 2 || (assetsInMappedZones > 0 && totalObs >= 2);

    return {
      data_mode: mode,
      total_observations: totalObs,
      total_gateways: totalGateways,
      mapped_gateways: mappedGateways,
      unmapped_gateways: Math.max(0, totalGateways - mappedGateways),
      bound_assets: boundAssets,
      assets_in_mapped_zones: assetsInMappedZones,
      total_transitions: totalTransitions,
      sufficient_for_eta: sufficientForEta,
      sufficient_for_anomaly: sufficientForSequenceAnomaly,
      status: issues.length === 0 && sufficientForEta ? ('Sufficient' as const) : ('Data Insufficient' as const),
      reasons: issues,
    };
  }
}

export const gatewayApiService = new GatewayApiService();
