import net from 'net';
import mqtt, { type MqttClient } from 'mqtt';
import { WebSocket } from 'ws';
import { db } from './db.ts';
import { decryptCredential } from './crypto.ts';
import {
  processObservation,
  createAlertWithCooldown,
  touchLiveGatewayHeartbeat,
  logGatewayEvent,
  recordRejectedPacket,
} from './analytics.ts';
import { normalizeGaoIngestion } from './gaoAdapter.ts';
import { realtimeHub } from './realtime.ts';
import { getSystemStatusSummary } from './statusService.ts';
import { gatewayApiService } from './gatewayApiService.ts';
import { GATEWAY_OFFLINE_DEFAULT_SEC, getGatewayOfflineWindowSec } from '../lib/telemetryThresholds.ts';

interface LiveGatewayRow {
  id: number;
  gateway_id: string;
  name: string;
  location: string;
  ip_address: string;
  protocol: string;
  port: number;
  auth_type: string;
  auth_credentials_enc: string;
  mqtt_broker: string | null;
  mqtt_topic: string | null;
  http_endpoint: string | null;
  timeout_ms: number;
  refresh_interval_ms: number;
  heartbeat_interval_ms: number;
  status: string;
  last_heartbeat_utc: string | null;
  last_data_utc: string | null;
  last_success_utc: string | null;
  last_error_utc: string | null;
  firmware_version?: string | null;
  auto_reconnect: number;
}

class LiveGatewayManager {
  private mqttClients: Map<string, MqttClient> = new Map();
  private httpPollers: Map<string, NodeJS.Timeout> = new Map();
  private manualDisconnects: Set<string> = new Set();
  private reconnectPending: Set<string> = new Set();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastReconnectSweepMs = 0;

  startWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      this.checkStaleLiveDevices();
      if (Date.now() - this.lastReconnectSweepMs >= 15_000) {
        this.lastReconnectSweepMs = Date.now();
        this.attemptAutoReconnections().catch(() => {});
      }
    }, 5000);
  }

  stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const timer of this.httpPollers.values()) {
      clearInterval(timer);
    }
    this.httpPollers.clear();
    for (const client of this.mqttClients.values()) {
      try {
        client.end(true);
      } catch {
        // ignore
      }
    }
    this.mqttClients.clear();
  }

  private getSettingNumber(key: string, fallback: number): number {
    const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return fallback;
    try {
      const n = Number(JSON.parse(row.value_json));
      return Number.isFinite(n) ? n : fallback;
    } catch {
      return fallback;
    }
  }

  private isPrivateLanTarget(target: string): boolean {
    if (!target) return false;
    let host = target.trim();
    try {
      if (/^[a-zA-Z]+:\/\//.test(host)) {
        host = new URL(host).hostname;
      } else {
        host = host.split('/')[0].split(':')[0];
      }
    } catch {
      host = target.trim();
    }
    const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (!clean) return false;
    if (clean === 'localhost' || clean === '0.0.0.0' || clean.endsWith('.local') || clean.endsWith('.internal')) return true;
    if (
      clean === '::1' ||
      clean === '::' ||
      clean.startsWith('fe80:') ||
      clean.startsWith('fc00:') ||
      clean.startsWith('fd')
    ) {
      return true;
    }
    // Block loopback, RFC1918 private ranges, and cloud metadata link-local 169.254.0.0/16
    if (/^127\./.test(clean) || /^10\./.test(clean) || /^192\.168\./.test(clean) || /^169\.254\./.test(clean)) {
      return true;
    }
    const m172 = /^172\.(\d+)\./.exec(clean);
    if (m172) {
      const second = Number(m172[1]);
      if (second >= 16 && second <= 31) return true;
    }
    return false;
  }

  private checkStaleLiveDevices() {
    const globalStaleSec = this.getSettingNumber('data.staleThresholdSec', 30);
    const nowMs = Date.now();

    // Delegate gateway heartbeat timeout transitions and uptime alerts to the single
    // authoritative statusService so uptime alerts and the system badge never diverge.
    getSystemStatusSummary('LIVE', true, false);

    // Check stale live beacons
    const liveBeacons = db
      .prepare("SELECT beacon_id, last_seen_utc, status FROM beacons WHERE data_mode = 'LIVE'")
      .all() as Array<{ beacon_id: string; last_seen_utc: string | null; status: string }>;

    for (const b of liveBeacons) {
      if (!b.last_seen_utc || b.status === 'Retired' || b.status === 'Maintenance') continue;
      const ageSec = (nowMs - new Date(b.last_seen_utc).getTime()) / 1000;
      if (ageSec > globalStaleSec && b.status !== 'Stale') {
        db.prepare(
          "UPDATE beacons SET status = 'Stale', signal_status = 'Stale' WHERE beacon_id = ? AND data_mode = 'LIVE'"
        ).run(b.beacon_id);
        db.prepare(
          "UPDATE assets SET zone_confidence = MIN(zone_confidence, 0.35), confidence_category = 'Needs Check', uncertainty_reason = ? WHERE beacon_id = ? AND data_mode = 'LIVE'"
        ).run(`Stale beacon telemetry (${Math.round(ageSec)}s since last packet)`, b.beacon_id);
        createAlertWithCooldown({
          alertType: 'Stale Observations',
          severity: 'Medium',
          title: `Stale Beacon Data: ${b.beacon_id}`,
          message: `Beacon ${b.beacon_id} has not been observed for ${Math.round(ageSec)}s.`,
          triggerCondition: `Packet age ${Math.round(ageSec)}s > staleThreshold ${globalStaleSec}s`,
          beaconId: b.beacon_id,
          cooldownKey: `live_beacon_stale:${b.beacon_id}`,
          dataMode: 'LIVE',
        });
      }
    }
  }

  private async attemptAutoReconnections() {
    const candidates = db
      .prepare(
        `SELECT * FROM gateways
         WHERE data_mode = 'LIVE'
           AND auto_reconnect = 1
           AND UPPER(status) IN ('OFFLINE', 'ERROR')
           AND (protocol = 'MQTT' OR (protocol = 'HTTP_REST' AND http_endpoint IS NOT NULL AND http_endpoint != ''))`
      )
      .all() as LiveGatewayRow[];

    for (const gw of candidates) {
      if (this.manualDisconnects.has(gw.gateway_id)) continue;
      if (this.reconnectPending.has(gw.gateway_id)) continue;
      this.reconnectPending.add(gw.gateway_id);
      logGatewayEvent({
        gatewayId: gw.gateway_id,
        eventType: 'AUTO_RECONNECT_ATTEMPT',
        status: 'CONNECTING',
        message: `Attempting automatic reconnection for ${gw.protocol} gateway ${gw.gateway_id}`,
        dataMode: 'LIVE',
      });
      this.connectGateway(gw.gateway_id)
        .catch(() => {})
        .finally(() => {
          this.reconnectPending.delete(gw.gateway_id);
        });
    }
  }

  private buildHttpAuthHeaders(gw: LiveGatewayRow): Record<string, string> {
    const creds = decryptCredential(gw.auth_credentials_enc);
    const headers: Record<string, string> = {};
    if (!creds) return headers;
    if (gw.auth_type === 'bearer') headers['Authorization'] = `Bearer ${creds}`;
    else if (gw.auth_type === 'api_key') headers['x-api-key'] = creds;
    else if (gw.auth_type === 'basic') {
      headers['Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
    }
    return headers;
  }

  private isApiManagedGateway(gw: Pick<LiveGatewayRow, 'ip_address' | 'firmware_version'>): boolean {
    return gw.ip_address === 'gateway-api' || gw.firmware_version === 'gateway-rest-api';
  }

  private async verifyApiManagedGateway(
    gatewayId: string,
    gw: LiveGatewayRow,
    mode: 'test' | 'connect'
  ): Promise<{ ok: boolean; status: string; latencyMs: number; message: string }> {
    const start = Date.now();
    const apiResult = await gatewayApiService.fetchAndProcessEndpoint('ble_latest', { ingest: true });
    const refreshed = db
      .prepare(
        "SELECT status, last_heartbeat_utc, last_data_utc, heartbeat_interval_ms, connection_error FROM gateways WHERE gateway_id = ? AND data_mode = 'LIVE'"
      )
      .get(gatewayId) as
      | (Pick<LiveGatewayRow, 'status' | 'last_heartbeat_utc' | 'last_data_utc' | 'heartbeat_interval_ms'> & {
          connection_error: string | null;
        })
      | undefined;
    const latencyMs = apiResult.response_time_ms || Date.now() - start;
    const offlineWindowSec = getGatewayOfflineWindowSec(
      this.getSettingNumber('data.gatewayOfflineSec', GATEWAY_OFFLINE_DEFAULT_SEC),
      refreshed?.heartbeat_interval_ms ?? gw.heartbeat_interval_ms
    );
    const latestMs = Math.max(
      refreshed?.last_heartbeat_utc ? new Date(refreshed.last_heartbeat_utc).getTime() : 0,
      refreshed?.last_data_utc ? new Date(refreshed.last_data_utc).getTime() : 0
    );
    const ageSec = latestMs > 0 ? Math.max(0, Math.round((Date.now() - latestMs) / 1000)) : null;

    if (ageSec !== null && ageSec <= offlineWindowSec && refreshed?.status.toUpperCase() === 'ONLINE') {
      const msg =
        mode === 'connect'
          ? `Gateway ${gatewayId} ONLINE (fresh telemetry received via Gateway API ${ageSec}s ago).`
          : `Gateway API poll succeeded — fresh telemetry received ${ageSec}s ago.`;
      logGatewayEvent({
        gatewayId,
        eventType: mode === 'connect' ? 'GATEWAY_API_ONLINE' : 'TEST_CONNECTION',
        status: 'ONLINE',
        message: msg,
        latencyMs,
        dataMode: 'LIVE',
      });
      if (mode === 'connect') {
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ONLINE' }, 'LIVE');
      }
      return { ok: true, status: 'ONLINE', latencyMs, message: msg };
    }

    const nextStatus = apiResult.last_error ? 'ERROR' : 'OFFLINE';
    const msg =
      apiResult.last_error ||
      refreshed?.connection_error ||
      `Upstream Gateway API returned ${apiResult.status}, but no fresh telemetry is available for ${gatewayId}.`;
    if (mode === 'connect') {
      db.prepare("UPDATE gateways SET status = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'")
        .run(nextStatus, msg, gatewayId);
      realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: nextStatus }, 'LIVE');
    }
    logGatewayEvent({
      gatewayId,
      eventType: mode === 'connect' ? (apiResult.last_error ? 'GATEWAY_API_ERROR' : 'GATEWAY_API_STALE') : 'TEST_CONNECTION',
      status: mode === 'connect' ? nextStatus : refreshed?.status || nextStatus,
      message: msg,
      latencyMs,
      dataMode: 'LIVE',
    });
    return {
      ok: false,
      status: mode === 'connect' ? nextStatus : refreshed?.status || nextStatus,
      latencyMs,
      message: msg,
    };
  }

  async testConnection(gatewayId: string): Promise<{ ok: boolean; status: string; latencyMs: number; message: string }> {
    const gw = db
      .prepare("SELECT * FROM gateways WHERE gateway_id = ? AND data_mode = 'LIVE'")
      .get(gatewayId) as LiveGatewayRow | undefined;

    if (!gw) {
      return { ok: false, status: 'UNKNOWN', latencyMs: 0, message: `Gateway ${gatewayId} not found in LIVE registry.` };
    }

    const start = Date.now();
    const timeout = Math.min(10000, Math.max(1000, gw.timeout_ms || 5000));

    if (gw.protocol === 'VENDOR_SDK') {
      const msg = 'Vendor SDK adapter requires vendor-specific SDK driver package/credentials not installed on this host.';
      db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'")
        .run(new Date().toISOString(), msg, gatewayId);
      logGatewayEvent({ gatewayId, eventType: 'TEST_CONNECTION', status: 'ERROR', message: msg, latencyMs: 0, dataMode: 'LIVE' });
      return { ok: false, status: 'ERROR', latencyMs: 0, message: msg };
    }

    if (gw.protocol === 'HTTP_REST' && !gw.http_endpoint) {
      if (this.isApiManagedGateway(gw)) {
        return this.verifyApiManagedGateway(gatewayId, gw, 'test');
      }

      const latestMs = Math.max(
        gw.last_heartbeat_utc ? new Date(gw.last_heartbeat_utc).getTime() : 0,
        gw.last_data_utc ? new Date(gw.last_data_utc).getTime() : 0
      );
      const ageSec = latestMs > 0 ? Math.round((Date.now() - latestMs) / 1000) : null;
      if (ageSec !== null && ageSec <= 45) {
        const msg = `HTTP Push verified — real packet/heartbeat received ${ageSec}s ago at /api/live/gao/ingest/${gw.gateway_id}.`;
        logGatewayEvent({ gatewayId, eventType: 'TEST_CONNECTION', status: 'ONLINE', message: msg, latencyMs: 1, dataMode: 'LIVE' });
        return { ok: true, status: 'ONLINE', latencyMs: 1, message: msg };
      }
      const msg = `HTTP Push endpoint ready at POST /api/live/gao/ingest/${gw.gateway_id} — no physical gateway packet received yet.`;
      logGatewayEvent({ gatewayId, eventType: 'TEST_CONNECTION', status: gw.status, message: msg, latencyMs: 1, dataMode: 'LIVE' });
      return { ok: false, status: gw.status, latencyMs: 1, message: msg };
    }

    if (gw.protocol === 'HTTP_REST' && gw.http_endpoint) {
      if (this.isPrivateLanTarget(gw.http_endpoint)) {
        const msg = `Private LAN endpoint (${gw.http_endpoint}) cannot be pulled from the cloud container. Clear HTTP Pull Endpoint to use HTTP Push and point your GAO gateway to POST /api/live/gao/ingest/${gw.gateway_id}.`;
        db.prepare(
          "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(new Date().toISOString(), msg, gatewayId);
        logGatewayEvent({ gatewayId, eventType: 'TEST_HTTP', status: 'ERROR', message: msg, latencyMs: 0, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        return { ok: false, status: 'ERROR', latencyMs: 0, message: msg };
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        const headers = this.buildHttpAuthHeaders(gw);
        const resp = await fetch(gw.http_endpoint, { method: 'GET', headers, signal: controller.signal });
        clearTimeout(timer);
        const latencyMs = Date.now() - start;
        const now = new Date().toISOString();
        if (resp.ok) {
          db.prepare(
            "UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_success_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'"
          ).run(now, now, gatewayId);
          const msg = `HTTP endpoint responded ${resp.status} OK in ${latencyMs}ms.`;
          logGatewayEvent({ gatewayId, eventType: 'TEST_HTTP', status: 'ONLINE', message: msg, latencyMs, dataMode: 'LIVE' });
          realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ONLINE' }, 'LIVE');
          return { ok: true, status: 'ONLINE', latencyMs, message: msg };
        }
        const msg = `HTTP endpoint returned ${resp.status} ${resp.statusText}`;
        db.prepare(
          "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(now, msg, gatewayId);
        logGatewayEvent({ gatewayId, eventType: 'TEST_HTTP', status: 'ERROR', message: msg, latencyMs, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        return { ok: false, status: 'ERROR', latencyMs, message: msg };
      } catch (err) {
        const latencyMs = Date.now() - start;
        const msg = err instanceof Error ? err.message : 'HTTP connection failed';
        const now = new Date().toISOString();
        db.prepare(
          "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(now, msg, gatewayId);
        logGatewayEvent({ gatewayId, eventType: 'TEST_HTTP', status: 'ERROR', message: msg, latencyMs, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        return { ok: false, status: 'ERROR', latencyMs, message: `HTTP test failed: ${msg}` };
      }
    }

    if (gw.protocol === 'MQTT') {
      const brokerUrl = gw.mqtt_broker || `mqtt://${gw.ip_address}:${gw.port || 1883}`;
      if (this.isPrivateLanTarget(brokerUrl)) {
        const msg = `Private LAN MQTT broker (${brokerUrl}) is unreachable from this cloud server. Use a cloud-reachable MQTT broker or switch Protocol to HTTP_REST Push.`;
        db.prepare(
          "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
        ).run(new Date().toISOString(), msg, gatewayId);
        logGatewayEvent({ gatewayId, eventType: 'TEST_MQTT', status: 'ERROR', message: msg, latencyMs: 0, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        return { ok: false, status: 'ERROR', latencyMs: 0, message: msg };
      }
      const creds = decryptCredential(gw.auth_credentials_enc);
      let username: string | undefined;
      let password: string | undefined;
      if (gw.auth_type === 'basic' && creds.includes(':')) {
        const [u, ...rest] = creds.split(':');
        username = u;
        password = rest.join(':');
      }
      return new Promise((resolve) => {
        let settled = false;
        const client = mqtt.connect(brokerUrl, {
          connectTimeout: timeout,
          reconnectPeriod: 0,
          username,
          password,
        });
        const finish = (ok: boolean, status: string, msg: string) => {
          if (settled) return;
          settled = true;
          const latencyMs = Date.now() - start;
          client.end(true);
          const now = new Date().toISOString();
          if (ok) {
            db.prepare(
              "UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_success_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'"
            ).run(now, now, gatewayId);
          } else {
            db.prepare(
              "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
            ).run(now, msg, gatewayId);
          }
          logGatewayEvent({ gatewayId, eventType: 'TEST_MQTT', status, message: msg, latencyMs, dataMode: 'LIVE' });
          realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status }, 'LIVE');
          resolve({ ok, status, latencyMs, message: msg });
        };
        client.on('connect', () => {
          finish(true, 'ONLINE', `MQTT broker handshake succeeded (${brokerUrl}) in ${Date.now() - start}ms.`);
        });
        client.on('error', (err) => {
          finish(false, 'ERROR', `MQTT broker error (${brokerUrl}): ${err.message}`);
        });
        setTimeout(() => {
          finish(false, 'ERROR', `MQTT broker test timed out after ${timeout}ms (${brokerUrl}).`);
        }, timeout + 250);
      });
    }

    if (gw.protocol === 'WEBSOCKET') {
      if (gw.http_endpoint && /^wss?:\/\//i.test(gw.http_endpoint)) {
        return new Promise((resolve) => {
          let settled = false;
          const ws = new WebSocket(gw.http_endpoint!, { handshakeTimeout: timeout });
          const finish = (ok: boolean, status: string, msg: string) => {
            if (settled) return;
            settled = true;
            const latencyMs = Date.now() - start;
            try { ws.terminate(); } catch {}
            const now = new Date().toISOString();
            if (ok) {
              db.prepare(
                "UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_success_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'"
              ).run(now, now, gatewayId);
            } else {
              db.prepare(
                "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
              ).run(now, msg, gatewayId);
            }
            logGatewayEvent({ gatewayId, eventType: 'TEST_WEBSOCKET', status, message: msg, latencyMs, dataMode: 'LIVE' });
            realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status }, 'LIVE');
            resolve({ ok, status, latencyMs, message: msg });
          };
          ws.on('open', () => finish(true, 'ONLINE', `WebSocket handshake succeeded (${gw.http_endpoint}) in ${Date.now() - start}ms.`));
          ws.on('error', (err) => finish(false, 'ERROR', `WebSocket error (${gw.http_endpoint}): ${err.message}`));
        });
      }

      const latestMs = Math.max(
        gw.last_heartbeat_utc ? new Date(gw.last_heartbeat_utc).getTime() : 0,
        gw.last_data_utc ? new Date(gw.last_data_utc).getTime() : 0
      );
      const ageSec = latestMs > 0 ? Math.round((Date.now() - latestMs) / 1000) : null;
      if (ageSec !== null && ageSec <= 45) {
        const msg = `WebSocket /ws/ingest active — packet received ${ageSec}s ago.`;
        logGatewayEvent({ gatewayId, eventType: 'TEST_WEBSOCKET', status: 'ONLINE', message: msg, latencyMs: 1, dataMode: 'LIVE' });
        return { ok: true, status: 'ONLINE', latencyMs: 1, message: msg };
      }
      const msg = `WebSocket server listening on /ws/ingest — awaiting first inbound packet from ${gatewayId}.`;
      logGatewayEvent({ gatewayId, eventType: 'TEST_WEBSOCKET', status: gw.status, message: msg, latencyMs: 1, dataMode: 'LIVE' });
      return { ok: false, status: gw.status, latencyMs: 1, message: msg };
    }

    // Fallback TCP reachability check
    const targetHost = gw.ip_address;
    const targetPort = gw.port || 80;
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const done = (ok: boolean, msg: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const latencyMs = Date.now() - start;
        const status = ok ? 'ONLINE' : 'ERROR';
        const now = new Date().toISOString();
        if (ok) {
          db.prepare(
            "UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_success_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'"
          ).run(now, now, gatewayId);
        } else {
          db.prepare(
            "UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'"
          ).run(now, msg, gatewayId);
        }
        logGatewayEvent({ gatewayId, eventType: 'TEST_TCP', status, message: msg, latencyMs, dataMode: 'LIVE' });
        resolve({ ok, status, latencyMs, message: msg });
      };
      socket.setTimeout(timeout);
      socket.connect(targetPort, targetHost, () => {
        done(true, `TCP socket connected to ${targetHost}:${targetPort} in ${Date.now() - start}ms.`);
      });
      socket.on('timeout', () => done(false, `Connection timed out after ${timeout}ms to ${targetHost}:${targetPort}.`));
      socket.on('error', (err) => done(false, `TCP connection error (${targetHost}:${targetPort}): ${err.message}`));
    });
  }

  async connectGateway(gatewayId: string): Promise<{ status: string; message: string }> {
    const gw = db
      .prepare("SELECT * FROM gateways WHERE gateway_id = ? AND data_mode = 'LIVE'")
      .get(gatewayId) as LiveGatewayRow | undefined;
    if (!gw) {
      throw new Error(`Gateway ${gatewayId} not found`);
    }

    this.manualDisconnects.delete(gatewayId);
    this.cleanupConnectionHandles(gatewayId);

    if (gw.protocol === 'MQTT') {
      const brokerUrl = gw.mqtt_broker || `mqtt://${gw.ip_address}:${gw.port || 1883}`;
      if (this.isPrivateLanTarget(brokerUrl)) {
        const msg = `Private LAN MQTT broker (${brokerUrl}) is unreachable from this cloud server. Use a cloud-reachable MQTT broker or switch Protocol to HTTP_REST Push.`;
        db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'")
          .run(new Date().toISOString(), msg, gatewayId);
        logGatewayEvent({ gatewayId, eventType: 'MQTT_ERROR', status: 'ERROR', message: msg, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        return { status: 'ERROR', message: msg };
      }
      const topic = gw.mqtt_topic || `ble/gateways/${gw.gateway_id}/#`;
      const creds = decryptCredential(gw.auth_credentials_enc);
      let username: string | undefined;
      let password: string | undefined;
      if (gw.auth_type === 'basic' && creds.includes(':')) {
        const [u, ...rest] = creds.split(':');
        username = u;
        password = rest.join(':');
      }

      db.prepare("UPDATE gateways SET status = 'CONNECTING', connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'").run(gatewayId);
      realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'CONNECTING' }, 'LIVE');
      logGatewayEvent({
        gatewayId,
        eventType: 'CONNECT_ATTEMPT',
        status: 'CONNECTING',
        message: `Connecting to MQTT broker ${brokerUrl} (topic: ${topic})`,
        dataMode: 'LIVE',
      });

      return new Promise((resolve) => {
        let settled = false;
        const client = mqtt.connect(brokerUrl, {
          connectTimeout: gw.timeout_ms || 5000,
          reconnectPeriod: gw.auto_reconnect ? 5000 : 0,
          username,
          password,
        });

        // Track even a failed initial dial so switching protocols cancels its reconnect loop.
        this.mqttClients.set(gatewayId, client);
        const isCurrent = () => this.mqttClients.get(gatewayId) === client;
        const finish = (status: string, message: string) => {
          if (settled) return;
          settled = true;
          resolve({ status, message });
        };

        client.on('connect', () => {
          if (!isCurrent()) return;
          client.subscribe(topic, (err) => {
            if (!isCurrent()) return;
            const now = new Date().toISOString();
            if (err) {
              db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'").run(now, err.message, gatewayId);
              logGatewayEvent({ gatewayId, eventType: 'MQTT_SUBSCRIBE_ERROR', status: 'ERROR', message: err.message, dataMode: 'LIVE' });
              realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
              finish('ERROR', `Connected to broker but topic subscribe failed: ${err.message}`);
            } else {
              db.prepare("UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_success_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'").run(now, now, gatewayId);
              const msg = `Connected to MQTT broker ${brokerUrl} and subscribed to ${topic}`;
              logGatewayEvent({ gatewayId, eventType: 'MQTT_CONNECTED', status: 'ONLINE', message: msg, dataMode: 'LIVE' });
              realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ONLINE' }, 'LIVE');
              finish('ONLINE', msg);
            }
          });
        });

        client.on('message', async (t, payload) => {
          if (!isCurrent()) return;
          try {
            const rawStr = payload.toString();
            const batch = normalizeGaoIngestion(rawStr, {
              defaultGatewayId: gatewayId,
              topic: t,
            });
            if (batch.observations.length === 0 && !batch.isHeartbeat) {
              recordRejectedPacket({
                gatewayId,
                reason: `MQTT payload on topic ${t} missing required MAC/beacon_id or numeric RSSI`,
                rawSnippet: rawStr,
                dataMode: 'LIVE',
              });
              return;
            }
            if (batch.isHeartbeat && batch.observations.length === 0) {
              for (const gwId of batch.gatewayIds) {
                touchLiveGatewayHeartbeat(gwId);
              }
            }
            for (const obs of batch.observations) {
              await processObservation(obs, 'LIVE');
            }
          } catch (err) {
            recordRejectedPacket({
              gatewayId,
              reason: err instanceof Error ? err.message : 'MQTT payload parse error',
              rawSnippet: payload.toString(),
              dataMode: 'LIVE',
            });
          }
        });

        client.on('error', (err) => {
          if (!isCurrent()) return;
          const now = new Date().toISOString();
          db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'").run(now, err.message, gatewayId);
          logGatewayEvent({ gatewayId, eventType: 'MQTT_ERROR', status: 'ERROR', message: err.message, dataMode: 'LIVE' });
          realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
          if (!gw.auto_reconnect) this.cleanupConnectionHandles(gatewayId);
          finish('ERROR', `MQTT connection failed: ${err.message}`);
        });

        setTimeout(() => {
          if (!isCurrent()) {
            finish('OFFLINE', 'MQTT connection was superseded.');
            return;
          }
          if (!settled) {
            const msg = `MQTT connection timed out after ${gw.timeout_ms || 5000}ms`;
            db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'").run(new Date().toISOString(), msg, gatewayId);
            logGatewayEvent({ gatewayId, eventType: 'MQTT_TIMEOUT', status: 'ERROR', message: msg, dataMode: 'LIVE' });
            realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
            if (!gw.auto_reconnect) this.cleanupConnectionHandles(gatewayId);
            finish('ERROR', msg);
          }
        }, (gw.timeout_ms || 5000) + 500);
      });
    }

    if (gw.protocol === 'HTTP_REST') {
      if (!gw.http_endpoint) {
        if (this.isApiManagedGateway(gw)) {
          const outcome = await this.verifyApiManagedGateway(gatewayId, gw, 'connect');
          return { status: outcome.status, message: outcome.message };
        }

        // Honest state: HTTP Push listener is active, but stays CONNECTING until physical gateway sends real packet/heartbeat
        const latestMs = Math.max(
          gw.last_heartbeat_utc ? new Date(gw.last_heartbeat_utc).getTime() : 0,
          gw.last_data_utc ? new Date(gw.last_data_utc).getTime() : 0
        );
        const recentlySeen = latestMs > 0 && Date.now() - latestMs <= 45_000;
        const nextStatus = recentlySeen ? 'ONLINE' : 'CONNECTING';
        db.prepare("UPDATE gateways SET status = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'").run(nextStatus, gatewayId);
        const msg = recentlySeen
          ? `Gateway ${gatewayId} ONLINE (recent GAO HTTP push telemetry verified)`
          : `Gateway ${gatewayId} listening at POST /api/live/gao/ingest/${gatewayId} — status will switch to ONLINE on first physical packet.`;
        logGatewayEvent({ gatewayId, eventType: 'HTTP_PUSH_LISTENER', status: nextStatus, message: msg, dataMode: 'LIVE' });
        realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: nextStatus }, 'LIVE');
        return { status: nextStatus, message: msg };
      }

      const test = await this.testConnection(gatewayId);
      if (!test.ok) {
        return { status: test.status, message: test.message };
      }
      const headers = this.buildHttpAuthHeaders(gw);
      const poller = setInterval(async () => {
        try {
          const resp = await fetch(gw.http_endpoint!, { headers });
          if (!resp.ok) {
            recordRejectedPacket({
              gatewayId,
              reason: `HTTP poll returned ${resp.status} ${resp.statusText}`,
              dataMode: 'LIVE',
            });
            return;
          }
          const body = await resp.text();
          const batch = normalizeGaoIngestion(body, { defaultGatewayId: gatewayId });
          if (batch.isHeartbeat && batch.observations.length === 0) {
            for (const gwId of batch.gatewayIds) {
              touchLiveGatewayHeartbeat(gwId);
            }
          }
          for (const obs of batch.observations) {
            await processObservation(obs, 'LIVE');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'HTTP polling error';
          db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'")
            .run(new Date().toISOString(), msg, gatewayId);
          realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'ERROR' }, 'LIVE');
        }
      }, Math.max(1000, gw.refresh_interval_ms || 3000));
      this.httpPollers.set(gatewayId, poller);
      return { status: 'ONLINE', message: `Polling HTTP gateway ${gw.http_endpoint}` };
    }

    if (gw.protocol === 'WEBSOCKET') {
      db.prepare("UPDATE gateways SET status = 'CONNECTING', connection_error = NULL WHERE gateway_id = ? AND data_mode = 'LIVE'").run(gatewayId);
      const msg = `WebSocket ingest channel active at /ws/ingest. Awaiting first packet from ${gatewayId}.`;
      logGatewayEvent({ gatewayId, eventType: 'WS_LISTENER', status: 'CONNECTING', message: msg, dataMode: 'LIVE' });
      realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'CONNECTING' }, 'LIVE');
      return { status: 'CONNECTING', message: msg };
    }

    const msg = 'Vendor SDK integration requires vendor driver configuration.';
    db.prepare("UPDATE gateways SET status = 'ERROR', last_error_utc = ?, connection_error = ? WHERE gateway_id = ? AND data_mode = 'LIVE'").run(new Date().toISOString(), msg, gatewayId);
    logGatewayEvent({ gatewayId, eventType: 'VENDOR_SDK_ERROR', status: 'ERROR', message: msg, dataMode: 'LIVE' });
    return { status: 'ERROR', message: msg };
  }

  stopPreviousTransport(gatewayId: string) {
    this.cleanupConnectionHandles(gatewayId);
  }

  private cleanupConnectionHandles(gatewayId: string) {
    const client = this.mqttClients.get(gatewayId);
    if (client) {
      this.mqttClients.delete(gatewayId);
      client.end(true);
    }
    const poller = this.httpPollers.get(gatewayId);
    if (poller) {
      clearInterval(poller);
      this.httpPollers.delete(gatewayId);
    }
  }

  disconnectGateway(gatewayId: string) {
    this.manualDisconnects.add(gatewayId);
    this.cleanupConnectionHandles(gatewayId);
    db.prepare("UPDATE gateways SET status = 'OFFLINE' WHERE gateway_id = ? AND data_mode = 'LIVE'").run(gatewayId);
    logGatewayEvent({
      gatewayId,
      eventType: 'MANUAL_DISCONNECT',
      status: 'OFFLINE',
      message: `Gateway ${gatewayId} manually disconnected by operator`,
      dataMode: 'LIVE',
    });
    createAlertWithCooldown({
      alertType: 'Gateway Disconnected',
      severity: 'High',
      title: `Gateway Disconnected: ${gatewayId}`,
      message: `Gateway ${gatewayId} transitioned to OFFLINE while monitoring.`,
      triggerCondition: `Gateway ${gatewayId} disconnected or connection closed`,
      confidenceCategory: 'High',
      gatewayId,
      cooldownKey: `gw_offline:${gatewayId}`,
      dataMode: 'LIVE',
    });
    realtimeHub.broadcast('gateway:status', { gateway_id: gatewayId, status: 'OFFLINE' }, 'LIVE');
  }
}

export const liveManager = new LiveGatewayManager();
