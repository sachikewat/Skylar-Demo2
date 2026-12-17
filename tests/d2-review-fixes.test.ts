import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';
import { getReportAnalytics } from '../src/lib/reportCharts.ts';
import { defaultPresentation, presentationKey } from '../src/lib/presentation.ts';

const ROOT_DIR = process.cwd();
const STRONG_JWT_SECRET = 'f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f00';
const STRONG_CRED_SECRET = '1029384756abcdef1029384756abcdef1029384756abcdef1029384756abcdef';
const STRONG_INGEST_KEY = 'ingest_d2_review_fix_key_9876543210abcdef9876543210';

const tempDirs: string[] = [];
const activeProcs: ChildProcess[] = [];

function createTempDataDir(prefix = 'ble-d2-review-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startTestServer(dataDir: string) {
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    DATA_DIR: dataDir,
    JWT_SECRET: STRONG_JWT_SECRET,
    CREDENTIALS_SECRET: STRONG_CRED_SECRET,
    LIVE_INGEST_API_KEY: STRONG_INGEST_KEY,
    BOOTSTRAP_ADMIN_USERNAME: 'revadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'revadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'RevAdmin!2026Strong',
  };

  const child = spawn(process.execPath, ['server.ts'], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeProcs.push(child);

  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 12000;
  let exitedEarly = false;
  child.once('exit', () => {
    exitedEarly = true;
  });

  while (Date.now() < deadline) {
    if (exitedEarly) {
      throw new Error(`Test server exited early:\n${logs}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        return {
          port,
          baseUrl,
          stop: async () => {
            if (child.exitCode !== null || child.killed) return;
            await new Promise<void>((resStop) => {
              const timer = setTimeout(() => {
                child.kill('SIGKILL');
                resStop();
              }, 3000);
              child.once('exit', () => {
                clearTimeout(timer);
                resStop();
              });
              child.kill('SIGTERM');
            });
          },
        };
      }
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for test server startup:\n${logs}`);
}

async function loginAs(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  const body = (await res.json()) as { token: string };
  assert.ok(body.token);
  return body.token;
}

after(() => {
  for (const proc of activeProcs) {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill('SIGKILL');
    }
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Workspace branding validates saved settings and retention previews and deletes only the selected dataset', async () => {
  const dir = createTempDataDir();
  const srv = await startTestServer(dir);
  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Data-Mode': 'DEMO' };
    const presentation = { ...defaultPresentation, name: 'Test Warehouse', accent: '#344155' };
    const save = (value: unknown) => fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ settings: { [presentationKey]: value } }),
    });
    assert.equal((await save({ ...presentation, accent: 'invalid' })).status, 400);
    assert.equal((await save(presentation)).status, 200);
    assert.deepEqual(await fetch(`${srv.baseUrl}/api/settings/presentation`, { headers }).then(r => r.json()), { presentation });

    const sqlite = new Database(path.join(dir, 'ble_analytics.db'));
    try {
      const insert = sqlite.prepare(`INSERT INTO raw_ble_observations
        (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, payload_json, data_mode)
        VALUES ('RETENTION-TEST', 'GW-TEST', ?, ?, -45, '{}', ?)`);
      const old = '2000-01-01T00:00:00.000Z';
      const current = new Date().toISOString();
      insert.run(old, old, 'DEMO');
      insert.run(old, old, 'LIVE');
      insert.run(current, current, 'DEMO');
      const retention = (body: object) => fetch(`${srv.baseUrl}/api/settings/retention`, {
        method: 'POST', headers, body: JSON.stringify({ days: 7, mode: 'DEMO', ...body }),
      });
      const selected = () => sqlite.prepare("SELECT data_mode FROM raw_ble_observations WHERE beacon_id = 'RETENTION-TEST' ORDER BY id").all();
      assert.equal((await retention({ confirm: true })).status, 400);
      assert.equal((await retention({ confirm: false, mode: 'LIVE' })).status, 400);
      const preview = await retention({ confirm: false });
      assert.equal(preview.status, 200);
      const { counts, cutoff } = await preview.json();
      assert.equal(counts.raw_ble_observations, 1);
      assert.equal(selected().length, 3);
      assert.equal((await retention({ confirm: true, cutoff })).status, 200);
      assert.deepEqual(selected(), [{ data_mode: 'LIVE' }, { data_mode: 'DEMO' }]);
      const audit = sqlite.prepare("SELECT data_mode FROM audit_logs WHERE action = 'DELETE_OLD_DATA'").get();
      assert.deepEqual(audit, { data_mode: 'DEMO' });
    } finally {
      sqlite.close();
    }
  } finally {
    await srv.stop();
  }
});

test('Demo 2 shows effective gateway thresholds and escalates battery below 10% in both modes', async () => {
  const srv = await startTestServer(createTempDataDir('ble-d2-thresholds-'));
  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const liveHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };
    const demoHeaders = { ...liveHeaders, 'X-Data-Mode': 'DEMO' };
    const { zones } = await fetch(`${srv.baseUrl}/api/zones`, { headers: liveHeaders }).then((res) => res.json());
    const gateway = await fetch(`${srv.baseUrl}/api/gateways`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        gateway_id: 'GW-D2-THRESHOLDS',
        name: 'Demo 2 threshold test',
        ip_address: 'gao-http-push',
        protocol: 'HTTP_REST',
        port: 443,
        heartbeat_interval_ms: 30000,
        assigned_zone_ids: [zones[0].id],
      }),
    });
    assert.equal(gateway.status, 201, await gateway.text());

    for (const [index, battery] of [10, 9.5, 9].entries()) {
      const res = await fetch(`${srv.baseUrl}/api/live/gao/ingest/GW-D2-THRESHOLDS`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
        body: JSON.stringify({
          gateway_id: 'GW-D2-THRESHOLDS',
          beacon_id: 'AA:BB:CC:00:01:44',
          ts_utc: new Date(Date.now() - (3 - index) * 1000).toISOString(),
          rssi_dbm: -58,
          battery,
        }),
      });
      assert.equal(res.status, 202);
    }

    const { alerts } = await fetch(`${srv.baseUrl}/api/alerts`, { headers: liveHeaders }).then((res) => res.json());
    const batteryAlerts = alerts.filter((alert: { alert_type: string }) => alert.alert_type.startsWith('Beacon'));
    assert.equal(batteryAlerts.length, 2);
    assert.equal(batteryAlerts.find((alert: { alert_type: string }) => alert.alert_type === 'Beacon Low Battery')?.severity, 'Medium');
    const critical = batteryAlerts.find((alert: { severity: string }) => alert.severity === 'Critical');
    assert.equal(critical?.alert_type, 'Beacon Critical Battery');
    assert.match(critical?.trigger_condition ?? '', /9\.5%.*10%/);

    const status = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders }).then((res) => res.json());
    assert.equal(status.gateways[0].offline_threshold_sec, 90);
    const query = new URLSearchParams({ zoneName: zones[0].name });
    const { rows } = await fetch(`${srv.baseUrl}/api/reports/gateway-health?${query}`, { headers: liveHeaders }).then((res) => res.json());
    assert.equal(rows.length, 1);
    assert.equal(rows[0].offline_threshold_sec, 90);

    const scenario = await fetch(`${srv.baseUrl}/api/simulator/inject`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({ scenario: 'low_beacon_battery' }),
    });
    assert.equal(scenario.status, 200);
    const demo = await fetch(`${srv.baseUrl}/api/alerts`, { headers: demoHeaders }).then((res) => res.json());
    assert.ok(demo.alerts.some((alert: { severity: string; trigger_condition: string }) =>
      alert.severity === 'Critical' && /8%.*10%/.test(alert.trigger_condition)));

    const saveBatterySettings = async (critical: number, low: number) => fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: liveHeaders,
      body: JSON.stringify({ settings: { 'alerts.criticalBatteryPercent': critical, 'alerts.lowBatteryPercent': low } }),
    });
    assert.equal((await saveBatterySettings(15, 10)).status, 400);
    assert.equal((await saveBatterySettings(15, 25)).status, 200);

    const customReading = await fetch(`${srv.baseUrl}/api/live/gao/ingest/GW-D2-THRESHOLDS`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
      body: JSON.stringify({
        gateway_id: 'GW-D2-THRESHOLDS',
        beacon_id: 'AA:BB:CC:00:01:45',
        ts_utc: new Date().toISOString(),
        rssi_dbm: -58,
        battery: 12,
      }),
    });
    assert.equal(customReading.status, 202);
    const customAlerts = await fetch(`${srv.baseUrl}/api/alerts`, { headers: liveHeaders }).then((res) => res.json());
    assert.ok(customAlerts.alerts.some((alert: { severity: string; trigger_condition: string }) =>
      alert.severity === 'Critical' && /12%.*15%/.test(alert.trigger_condition)));

    const beacons = await fetch(`${srv.baseUrl}/api/beacons`, { headers: liveHeaders }).then((res) => res.json());
    const report = await fetch(`${srv.baseUrl}/api/reports/beacon-battery`, { headers: liveHeaders }).then((res) => res.json());
    assert.deepEqual(beacons.batteryThresholds, { critical: 15, low: 25 });
    assert.deepEqual(report.batteryThresholds, beacons.batteryThresholds);
    const batteryChart = getReportAnalytics('beacon-battery', report.rows, report.batteryThresholds).primary;
    assert.deepEqual(batteryChart?.points, [{ label: 'Critical (<15%)', value: 2 }]);

    const anomaly = await fetch(`${srv.baseUrl}/api/anomalies`, { headers: demoHeaders }).then((res) => res.json());
    assert.deepEqual(anomaly.methodology, { enabled: true, threshold: 60 });
  } finally {
    await srv.stop();
  }
});

test('Fix 1: Truthful system status badge across no gateways, no observations, fresh, one stale/degraded, one offline, all offline + uptime alerts, recovery, and Demo', async () => {
  const dataDir = createTempDataDir('ble-fix1-badge-');
  const srv = await startTestServer(dataDir);
  const dbPath = path.join(dataDir, 'ble_analytics.db');

  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const liveHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };
    const demoHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'DEMO',
    };

    // 1. No gateways configured -> OFFLINE
    let res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    assert.equal(res.status, 200);
    let st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'OFFLINE');
    assert.equal(st.total_gateways, 0);

    // Demo mode is always SIMULATED even when LIVE is OFFLINE
    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: demoHeaders });
    assert.equal(res.status, 200);
    const demoSt = (await res.json()) as Record<string, unknown>;
    assert.equal(demoSt.system_status, 'SIMULATED');
    assert.equal(demoSt.data_mode, 'DEMO');

    // Look up LIVE zones so we can map 2 gateways
    const zRes = await fetch(`${srv.baseUrl}/api/zones`, { headers: liveHeaders });
    const { zones } = (await zRes.json()) as { zones: Array<{ id: number; name: string }> };
    assert.ok(zones.length >= 2);

    // Register 2 LIVE gateways
    for (const [gwId, gwName, zoneId] of [
      ['GW-REV-01', 'Receiving Gateway', zones[0].id],
      ['GW-REV-02', 'Storage Gateway', zones[1].id],
    ] as const) {
      const addGw = await fetch(`${srv.baseUrl}/api/gateways`, {
        method: 'POST',
        headers: liveHeaders,
        body: JSON.stringify({
          gateway_id: gwId,
          name: gwName,
          ip_address: 'gao-http-push',
          protocol: 'HTTP_REST',
          port: 443,
          assigned_zone_ids: [zoneId],
        }),
      });
      assert.equal(addGw.status, 201);
    }

    // 2. Heartbeat only, 0 observations -> DEGRADED (not LIVE)
    const hb1 = await fetch(`${srv.baseUrl}/api/live/gao/heartbeat/GW-REV-01`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
      body: JSON.stringify({ gateway_id: 'GW-REV-01' }),
    });
    assert.equal(hb1.status, 200);

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'DEGRADED', 'Connected gateway with 0 observations must be DEGRADED');
    assert.equal(st.fresh_data_gateways, 0);

    // 3. Both gateways ingest fresh packets -> LIVE
    const sendPacket = async (gwId: string, beaconId: string, rssi = -58) => {
      const ingest = await fetch(`${srv.baseUrl}/api/live/gao/ingest/${gwId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
        body: JSON.stringify({
          gateway_id: gwId,
          beacon_id: beaconId,
          ts_utc: new Date().toISOString(),
          rssi_dbm: rssi,
          battery: 95,
          temp: 22.4,
        }),
      });
      assert.equal(ingest.status, 202);
    };

    await sendPacket('GW-REV-01', 'AA:BB:CC:00:01:01');
    await sendPacket('GW-REV-02', 'AA:BB:CC:00:01:02');

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'LIVE', 'All enabled gateways fresh must produce LIVE');
    assert.equal(st.fresh_data_gateways, 2);
    assert.equal(st.degraded_gateways, 0);
    assert.equal(st.offline_gateways, 0);

    // 4. One gateway fresh, second gateway connected (fresh heartbeat) but stale data (Degraded) -> DEGRADED
    const db = new Database(dbPath);
    const staleDataIso = new Date(Date.now() - 120_000).toISOString();
    const freshHbIso = new Date().toISOString();
    db.prepare(
      `UPDATE gateways SET status = 'Online', last_heartbeat_utc = ?, last_data_utc = ? WHERE gateway_id = 'GW-REV-02' AND data_mode = 'LIVE'`
    ).run(freshHbIso, staleDataIso);

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(
      st.system_status,
      'DEGRADED',
      'One fresh gateway + one Degraded gateway must report DEGRADED, never LIVE'
    );
    assert.equal(st.fresh_data_gateways, 1);
    assert.equal(st.degraded_gateways, 1);

    // 5. One gateway fresh, second gateway offline -> DEGRADED
    const expiredIso = new Date(Date.now() - 300_000).toISOString();
    db.prepare(
      `UPDATE gateways SET status = 'Offline', last_heartbeat_utc = ?, last_data_utc = ? WHERE gateway_id = 'GW-REV-02' AND data_mode = 'LIVE'`
    ).run(expiredIso, expiredIso);

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'DEGRADED', 'One fresh + one offline gateway must report DEGRADED');
    assert.equal(st.fresh_data_gateways, 1);
    assert.equal(st.offline_gateways, 1);

    // 6. All gateways offline (heartbeat timeout) -> OFFLINE + consistent Gateway Disconnected alert (no duplicate Live Gateway Offline alert)
    db.prepare(
      `UPDATE gateways SET status = 'Online', last_heartbeat_utc = ?, last_data_utc = ? WHERE gateway_id IN ('GW-REV-01', 'GW-REV-02') AND data_mode = 'LIVE'`
    ).run(expiredIso, expiredIso);
    db.close();

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'OFFLINE', 'All timed-out gateways must report OFFLINE');
    assert.equal(st.offline_gateways, 2);

    const alertsRes = await fetch(`${srv.baseUrl}/api/alerts`, { headers: liveHeaders });
    assert.equal(alertsRes.status, 200);
    const { alerts } = (await alertsRes.json()) as {
      alerts: Array<{ title: string; gateway_id: string | null; alert_type: string; status: string }>;
    };
    const gw1Disconnected = alerts.filter(
      (a) => a.gateway_id === 'GW-REV-01' && a.title.includes('Gateway Disconnected') && a.status === 'Active'
    );
    const duplicateLegacy = alerts.filter((a) => a.title.includes('Live Gateway Offline'));
    assert.ok(gw1Disconnected.length >= 1, 'Expected Gateway Disconnected uptime alert for timed-out gateway');
    assert.equal(duplicateLegacy.length, 0, 'Must not emit duplicate Live Gateway Offline alerts');

    // 7. Recovery: both gateways resume fresh packets -> LIVE
    await sendPacket('GW-REV-01', 'AA:BB:CC:00:01:01', -54);
    await sendPacket('GW-REV-02', 'AA:BB:CC:00:01:02', -53);

    res = await fetch(`${srv.baseUrl}/api/system/status`, { headers: liveHeaders });
    st = (await res.json()) as Record<string, unknown>;
    assert.equal(st.system_status, 'LIVE', 'Recovery of all enabled gateways must restore LIVE');
    assert.equal(st.fresh_data_gateways, 2);
    assert.equal(st.degraded_gateways, 0);
    assert.equal(st.offline_gateways, 0);
  } finally {
    await srv.stop();
  }
});

test('Fix 2 & Fix 3: Fresh installation onboarding state, explicit unavailable provenance, and computed SQLite provenance + confidence category', async () => {
  const dataDir = createTempDataDir('ble-fix23-provenance-');
  const srv = await startTestServer(dataDir);

  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const liveHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };
    const demoHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'DEMO',
    };

    // Fresh LIVE installation: onboarding incomplete, analytics provenance explicitly unavailable
    const freshOv = await fetch(`${srv.baseUrl}/api/overview`, { headers: liveHeaders });
    assert.equal(freshOv.status, 200);
    const freshBody = (await freshOv.json()) as {
      onboarding: { all_completed: boolean; steps: Array<{ completed: boolean }> };
      analyticsMeta: {
        overall: { source: string; available: boolean; sampleSize: number; unavailableReason?: string };
        dwell: { available: boolean };
        movements: { available: boolean };
      };
    };
    assert.equal(freshBody.onboarding.all_completed, false);
    assert.equal(freshBody.analyticsMeta.overall.source, 'REAL');
    assert.equal(freshBody.analyticsMeta.overall.available, false);
    assert.equal(freshBody.analyticsMeta.overall.sampleSize, 0);
    assert.ok(freshBody.analyticsMeta.overall.unavailableReason);

    const freshEta = await fetch(`${srv.baseUrl}/api/eta`, { headers: liveHeaders });
    const freshEtaBody = (await freshEta.json()) as {
      analyticsMeta: { source: string; available: boolean; sampleSize: number };
    };
    assert.equal(freshEtaBody.analyticsMeta.source, 'REAL');
    assert.equal(freshEtaBody.analyticsMeta.available, false);

    const freshCong = await fetch(`${srv.baseUrl}/api/congestion`, { headers: liveHeaders });
    const freshCongBody = (await freshCong.json()) as {
      analyticsMeta: { source: string; available: boolean; sampleSize: number };
    };
    assert.equal(freshCongBody.analyticsMeta.source, 'REAL');
    assert.equal(freshCongBody.analyticsMeta.available, false);

    // Map gateway, bind asset, ingest real packets -> provenance becomes available with exact source & timestamps
    const { zones } = (await (await fetch(`${srv.baseUrl}/api/zones`, { headers: liveHeaders })).json()) as {
      zones: Array<{ id: number; name: string }>;
    };
    await fetch(`${srv.baseUrl}/api/gateways`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        gateway_id: 'GW-PROV-01',
        name: 'Receiving Prov GW',
        ip_address: 'gao-http-push',
        protocol: 'HTTP_REST',
        port: 443,
        assigned_zone_ids: [zones[0].id],
      }),
    });
    await fetch(`${srv.baseUrl}/api/gateways`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        gateway_id: 'GW-PROV-02',
        name: 'Storage Prov GW',
        ip_address: 'gao-http-push',
        protocol: 'HTTP_REST',
        port: 443,
        assigned_zone_ids: [zones[1].id],
      }),
    });
    await fetch(`${srv.baseUrl}/api/beacons`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({ beacon_id: 'AABBCCDD0001', device_model: 'BLE-Tag' }),
    });
    await fetch(`${srv.baseUrl}/api/assets`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        asset_id: 'CART-PROV-01',
        name: 'Provenance Cart 01',
        asset_type: 'Material Cart',
        beacon_id: 'AABBCCDD0001',
      }),
    });

    const ingestAt = async (gwId: string, rssi: number) => {
      const r = await fetch(`${srv.baseUrl}/api/live/gao/ingest/${gwId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
        body: JSON.stringify({
          gateway_id: gwId,
          timestamp: Math.floor(Date.now() / 1000),
          data: [{ mac: 'AA:BB:CC:DD:00:01', rssi, battery: 88 }],
        }),
      });
      assert.equal(r.status, 202);
    };

    await ingestAt('GW-PROV-01', -55);
    await new Promise((r) => setTimeout(r, 650));
    await ingestAt('GW-PROV-02', -52);

    const activeOv = await fetch(`${srv.baseUrl}/api/overview`, { headers: liveHeaders });
    assert.equal(activeOv.status, 200);
    const activeBody = (await activeOv.json()) as {
      kpis: { totalAssets: number; activeAssets: number };
      analyticsMeta: {
        overall: { source: string; available: boolean; sampleSize: number; windowStartUtc: string | null; windowEndUtc: string | null; calculatedAtUtc: string };
        movements: { source: string; available: boolean; sampleSize: number };
      };
      recentActivity: Array<{ confidence_category?: string; zone_confidence?: number }>;
      managerKpis: { gatewayAvailabilityPct: number | null; freshGateways: number; totalGateways: number };
    };
    assert.equal(activeBody.analyticsMeta.overall.source, 'REAL');
    assert.equal(activeBody.analyticsMeta.overall.available, true);
    assert.ok(activeBody.analyticsMeta.overall.sampleSize >= 2);
    assert.ok(activeBody.analyticsMeta.overall.windowStartUtc);
    assert.ok(activeBody.analyticsMeta.overall.windowEndUtc);
    assert.ok(activeBody.analyticsMeta.overall.calculatedAtUtc);
    assert.ok(activeBody.kpis.totalAssets >= 1);
    assert.equal(activeBody.managerKpis.gatewayAvailabilityPct, 100);
    if (activeBody.recentActivity.length > 0) {
      assert.ok(
        ['High', 'Medium', 'Needs Check'].includes(String(activeBody.recentActivity[0].confidence_category)),
        'Movement rows must expose accessible confidence_category'
      );
    }

    // Demo mode reports SIMULATED source
    const demoOv = await fetch(`${srv.baseUrl}/api/overview`, { headers: demoHeaders });
    const demoBody = (await demoOv.json()) as { analyticsMeta: { overall: { source: string } } };
    assert.equal(demoBody.analyticsMeta.overall.source, 'SIMULATED');
  } finally {
    await srv.stop();
  }
});

test('Fix 4: Forecast Performance evaluation endpoint, Wilson CI metrics, rules comparison, truthful Validation Status, and REAL/SIMULATED isolation', async () => {
  const dataDir = createTempDataDir('ble-fix4-validation-');
  const srv = await startTestServer(dataDir);

  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const liveHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };
    const demoHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'DEMO',
    };

    // Initial state: insufficient data, truthful Not Verified checklist items
    const initRes = await fetch(`${srv.baseUrl}/api/model-performance`, { headers: liveHeaders });
    assert.equal(initRes.status, 200);
    const initBody = (await initRes.json()) as {
      display_name: string;
      baseline_display_name: string;
      latest_evaluation: unknown;
      module_readiness: Array<{ key: string; display_name: string }>;
      validation_checklist: Array<{ key: string; status: string }>;
      model_card: { intended_use: string };
    };
    assert.equal(initBody.display_name, 'Route Anomaly Detection');
    assert.equal(initBody.baseline_display_name, 'Workflow Rules');
    assert.equal(initBody.latest_evaluation, null);
    assert.equal(initBody.module_readiness.length, 4);
    assert.ok(initBody.model_card.intended_use.length > 10);

    const checklistMap = new Map(initBody.validation_checklist.map((c) => [c.key, c.status]));
    for (const unverifiedKey of [
      'physical_protocol',
      'production_performance',
      'human_override_monitoring',
      'statistical_significance',
      'robustness_slicing',
      'scheduled_monitoring',
    ]) {
      assert.equal(
        checklistMap.get(unverifiedKey),
        'Not Verified',
        `Checklist item ${unverifiedKey} must remain Not Verified without real-world evidence`
      );
    }

    // Cross-mode provenance guard must reject SIMULATED source in LIVE mode
    const crossModeRes = await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({ split_by: 'day', dataset_source: 'SIMULATED' }),
    });
    assert.equal(crossModeRes.status, 400);

    // Record REAL ground-truth verification sessions across 3 days / 2 sites (18 labelled observations)
    const observations: Array<Record<string, unknown>> = [];
    const days = ['2026-12-01', '2026-12-02', '2026-12-03'];
    for (let d = 0; d < days.length; d += 1) {
      for (let i = 0; i < 6; i += 1) {
        const isAnom = i % 2 === 1;
        observations.push({
          asset_id: `CART-VAL-${i + 1}`,
          from_zone_name: isAnom ? 'Dispatch' : 'Receiving',
          true_zone_name: isAnom ? 'Receiving' : 'Storage',
          predicted_zone_name: isAnom ? 'Receiving' : 'Storage',
          predicted_confidence: isAnom ? 0.86 : 0.91,
          is_anomaly: isAnom,
          dwell_sec: isAnom ? 950 : 120,
          observed_at_utc: `${days[d]}T${String(8 + i).padStart(2, '0')}:00:00.000Z`,
          site_name: d === 2 ? 'Site-B' : 'Site-A',
          location_name: i < 3 ? 'Dock-1' : 'Aisle-2',
        });
      }
    }

    const sessRes = await fetch(`${srv.baseUrl}/api/validation/sessions`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        session_name: 'Scratch REAL Validation Run',
        dataset_source: 'REAL',
        site_name: 'Site-A',
        operator_name: 'qa_observer',
        observations,
      }),
    });
    assert.equal(sessRes.status, 201);

    // Run held-out evaluation by day
    const evalDayRes = await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({ split_by: 'day', dataset_source: 'REAL' }),
    });
    assert.equal(evalDayRes.status, 200);
    const evalDayBody = (await evalDayRes.json()) as {
      metrics_sufficient: boolean;
      eval_size: number;
      accuracy: number | null;
      precision_score: number | null;
      recall_score: number | null;
      f1_score: number | null;
      baseline_f1: number | null;
      ci: { accuracy?: { low: number; high: number } };
    };
    assert.equal(evalDayBody.metrics_sufficient, true);
    assert.ok(evalDayBody.eval_size >= 5);
    assert.notEqual(evalDayBody.accuracy, null);
    assert.notEqual(evalDayBody.f1_score, null);
    assert.notEqual(evalDayBody.baseline_f1, null);
    assert.ok(evalDayBody.ci?.accuracy);

    // Run held-out evaluation by site as well
    const evalSiteRes = await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({ split_by: 'site', dataset_source: 'REAL' }),
    });
    assert.equal(evalSiteRes.status, 200);

    // Verify /api/model-performance returns persisted REAL evaluation (fixing prior $.assessment.packets bug)
    const perfLiveRes = await fetch(`${srv.baseUrl}/api/model-performance`, { headers: liveHeaders });
    assert.equal(perfLiveRes.status, 200);
    const perfLiveBody = (await perfLiveRes.json()) as {
      dataset_source: string;
      latest_evaluation: { eval_size: number; metrics_sufficient: boolean; dataset_source: string } | null;
      evaluation_history: Array<{ id: number }>;
      validation_checklist: Array<{ key: string; status: string }>;
    };
    assert.equal(perfLiveBody.dataset_source, 'REAL');
    assert.ok(perfLiveBody.latest_evaluation, 'Persisted evaluation run must appear in /api/model-performance');
    assert.equal(perfLiveBody.latest_evaluation?.metrics_sufficient, true);
    assert.equal(perfLiveBody.latest_evaluation?.dataset_source, 'REAL');
    assert.ok(perfLiveBody.evaluation_history.length >= 2);

    // Confirm DEMO mode stays completely isolated from REAL evaluation runs
    const perfDemoRes = await fetch(`${srv.baseUrl}/api/model-performance`, { headers: demoHeaders });
    assert.equal(perfDemoRes.status, 200);
    const perfDemoBody = (await perfDemoRes.json()) as {
      dataset_source: string;
      latest_evaluation: unknown;
      total_ground_truth_observations: number;
    };
    assert.equal(perfDemoBody.dataset_source, 'SIMULATED');
    assert.equal(perfDemoBody.latest_evaluation, null);
    assert.equal(perfDemoBody.total_ground_truth_observations, 0);
  } finally {
    await srv.stop();
  }
});

test('Fix 5: RBAC role workflows (Administrator, Warehouse Manager, Operator, Viewer) enforced server-side', async () => {
  const dataDir = createTempDataDir('ble-fix5-rbac-');
  const srv = await startTestServer(dataDir);

  try {
    const adminToken = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };

    // Fetch roles from scratch DB
    const rolesRes = await fetch(`${srv.baseUrl}/api/users`, { headers: adminHeaders });
    assert.equal(rolesRes.status, 200);
    const { roles } = (await rolesRes.json()) as { roles: Array<{ id: number; name: string }> };
    const roleId = (name: string) => {
      const found = roles.find((r) => r.name === name);
      assert.ok(found, `Missing role ${name}`);
      return found.id;
    };

    // Create scratch Warehouse Manager, Operator, and Viewer users
    const createUser = async (username: string, roleName: string, password: string) => {
      const res = await fetch(`${srv.baseUrl}/api/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          username,
          email: `${username}@example.com`,
          full_name: `${roleName} Test`,
          password,
          role_id: roleId(roleName),
        }),
      });
      assert.equal(res.status, 201, `Failed creating ${username}`);
    };

    await createUser('mgr_scratch', 'Warehouse Manager', 'Manager!2026Strong');
    await createUser('op_scratch', 'Operator', 'Operator!2026Strong');
    await createUser('view_scratch', 'Viewer', 'Viewer!2026Strong');

    const mgrToken = await loginAs(srv.baseUrl, 'mgr_scratch', 'Manager!2026Strong');
    const opToken = await loginAs(srv.baseUrl, 'op_scratch', 'Operator!2026Strong');
    const viewToken = await loginAs(srv.baseUrl, 'view_scratch', 'Viewer!2026Strong');

    const headersFor = (tok: string) => ({
      Authorization: `Bearer ${tok}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    });

    // Seed an active alert in scratch LIVE DB via timed-out gateway so Operator/Manager can acknowledge it
    const db = new Database(path.join(dataDir, 'ble_analytics.db'));
    db.prepare(
      `INSERT INTO alerts (alert_uid, alert_type, severity, title, message, status, created_at_utc, data_mode)
       VALUES ('ALT-RBAC-01', 'Gateway', 'High', 'Scratch RBAC Alert', 'Test alert for RBAC action', 'Active', ?, 'LIVE')`
    ).run(new Date().toISOString());
    db.close();

    // Warehouse Manager: can read overview/model-performance, create asset, but blocked from settings/users/gateways/evaluate
    assert.equal((await fetch(`${srv.baseUrl}/api/overview`, { headers: headersFor(mgrToken) })).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/model-performance`, { headers: headersFor(mgrToken) })).status, 200);
    const mgrAsset = await fetch(`${srv.baseUrl}/api/assets`, {
      method: 'POST',
      headers: headersFor(mgrToken),
      body: JSON.stringify({ asset_id: 'CART-MGR-01', name: 'Manager Cart', asset_type: 'Material Cart' }),
    });
    assert.equal(mgrAsset.status, 201);
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/settings`, {
          method: 'PUT',
          headers: headersFor(mgrToken),
          body: JSON.stringify({ settings: { 'general.appName': 'Blocked' } }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/gateways`, {
          method: 'POST',
          headers: headersFor(mgrToken),
          body: JSON.stringify({ gateway_id: 'GW-BLOCKED', name: 'Blocked', ip_address: '10.0.0.1' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
          method: 'POST',
          headers: headersFor(mgrToken),
          body: JSON.stringify({ split_by: 'day', dataset_source: 'REAL' }),
        })
      ).status,
      403
    );

    // Operator: can read overview/alerts, acknowledge alert, but blocked from assets/gateways/settings/users
    assert.equal((await fetch(`${srv.baseUrl}/api/overview`, { headers: headersFor(opToken) })).status, 200);
    const opAck = await fetch(`${srv.baseUrl}/api/alerts/ALT-RBAC-01/action`, {
      method: 'POST',
      headers: headersFor(opToken),
      body: JSON.stringify({ action: 'acknowledge' }),
    });
    assert.equal(opAck.status, 200);
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/assets`, {
          method: 'POST',
          headers: headersFor(opToken),
          body: JSON.stringify({ asset_id: 'CART-OP-BLOCK', name: 'Blocked', asset_type: 'Material Cart' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/settings`, {
          method: 'PUT',
          headers: headersFor(opToken),
          body: JSON.stringify({ settings: { 'general.appName': 'Blocked' } }),
        })
      ).status,
      403
    );

    // Viewer: can read overview & model-performance, blocked from acknowledging alerts, assets, gateways, settings, users
    assert.equal((await fetch(`${srv.baseUrl}/api/overview`, { headers: headersFor(viewToken) })).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/model-performance`, { headers: headersFor(viewToken) })).status, 200);
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/alerts/ALT-RBAC-01/action`, {
          method: 'POST',
          headers: headersFor(viewToken),
          body: JSON.stringify({ action: 'resolve' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/users`, {
          method: 'POST',
          headers: headersFor(viewToken),
          body: JSON.stringify({
            username: 'nope',
            email: 'nope@example.com',
            full_name: 'Nope',
            password: 'StrongPassword!2026',
            role_id: 1,
          }),
        })
      ).status,
      403
    );
  } finally {
    await srv.stop();
  }
});

test('Follow-up 1: Anomalies keyboard isolation, native detail button, ConfidenceBadge Escape/Enter/Space isolation, and table headers', () => {
  const anomaliesSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/pages/AnomaliesPage.tsx'), 'utf8');
  const badgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/components/StatusBadge.tsx'), 'utf8');

  // Row must NOT be keyboard-focusable or handle row-level Enter/Space keydown (prevents nested button bubbling bug)
  assert.equal(/<tr[^>]*tabIndex=\{0\}/.test(anomaliesSrc), false, 'Anomaly table <tr> must not have tabIndex={0}');
  assert.equal(/<tr[^>]*onKeyDown=/.test(anomaliesSrc), false, 'Anomaly table <tr> must not intercept nested onKeyDown');

  // Native descriptively named button inside <th scope="row"> for incident selection
  assert.match(anomaliesSrc, /<caption className="sr-only">/);
  assert.match(anomaliesSrc, /<th scope="col"/);
  assert.match(anomaliesSrc, /<th scope="row"/);
  assert.match(anomaliesSrc, /aria-label=\{`Inspect anomaly \$\{an\.anomaly_uid\}/);
  assert.match(anomaliesSrc, /aria-expanded=\{isSelected\}/);

  // Pointer row click must isolate nested controls including data-row-isolate
  assert.match(anomaliesSrc, /handleRowPointerClick/);
  assert.match(anomaliesSrc, /\[data-row-isolate="true"\]/);

  // ConfidenceBadge opens on focus or activation, closes on Escape, and stops propagation on Enter/Space without preventing native activation
  assert.match(badgeSrc, /data-row-isolate="true"/);
  assert.match(badgeSrc, /onFocus=\{\(\) => \{[\s\S]*?setOpen\(true\);[\s\S]*?\}\}/);
  assert.match(badgeSrc, /if \(e\.key === 'Escape'\) \{[\s\S]*?e\.preventDefault\(\);[\s\S]*?e\.stopPropagation\(\);[\s\S]*?setOpen\(false\);[\s\S]*?\}/);
  const enterBranch = badgeSrc.match(/else if \(e\.key === 'Enter' \|\| e\.key === ' '\) \{([\s\S]*?)\}/);
  assert.ok(enterBranch, 'ConfidenceBadge must explicitly handle Enter/Space isolation');
  assert.match(enterBranch[1], /e\.stopPropagation\(\);/);
  assert.equal(/preventDefault/.test(enterBranch[1]), false, 'ConfidenceBadge must preserve native Enter/Space button activation');
});

test('Follow-up 2: Measurable WCAG 2.1 contrast ratios for light & opt-in dark display tokens and appearance persistence', () => {
  const hexToRgb = (hex: string): [number, number, number] => {
    const clean = hex.replace('#', '');
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  };
  const relativeLuminance = (hex: string): number => {
    const [r, g, b] = hexToRgb(hex).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (fg: string, bg: string): number => {
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bg);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  };

  // Light appearance pairs (GAO Tek logo blue default)
  const lightTextPairs: Array<[string, string, string, number]> = [
    ['Light primary text on white panel', '#0F172A', '#FFFFFF', 4.5],
    ['Light secondary text on white panel', '#334155', '#FFFFFF', 4.5],
    ['Light muted text (slate-600) on white panel', '#475569', '#FFFFFF', 4.5],
    ['Light muted text (slate-600) on canvas', '#475569', '#F4F6FA', 4.5],
    ['Light primary CTA white on #0D597C', '#FFFFFF', '#0D597C', 4.5],
    ['Light active nav #09415B on #EBF6FB', '#09415B', '#EBF6FB', 4.5],
    ['Light accent #0D597C on white', '#0D597C', '#FFFFFF', 4.5],
    ['Light focus ring #0D597C on white', '#0D597C', '#FFFFFF', 3.0],
  ];

  // Dark appearance pairs (opt-in persistent)
  const darkTextPairs: Array<[string, string, string, number]> = [
    ['Dark primary text on panel', '#F8FAFC', '#131C2E', 4.5],
    ['Dark secondary text on subtle card', '#E2E8F0', '#1C273D', 4.5],
    ['Dark muted text on panel', '#B6C3D6', '#131C2E', 4.5],
    ['Dark muted text on subtle card', '#B6C3D6', '#1C273D', 4.5],
    ['Dark GAO Tek cyan accent on panel', '#4DC0EB', '#131C2E', 4.5],
    ['Dark GAO Tek cyan accent on tinted nav', '#4DC0EB', '#0D2535', 4.5],
    ['Dark emerald status badge', '#6EE7B7', '#062C22', 4.5],
    ['Dark amber status badge', '#FCD34D', '#2E1D07', 4.5],
    ['Dark red status badge', '#FCA5A5', '#331015', 4.5],
    ['Dark focus ring #4DC0EB on panel', '#4DC0EB', '#131C2E', 3.0],
  ];

  for (const [label, fg, bg, minRatio] of [...lightTextPairs, ...darkTextPairs]) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= minRatio, `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)}:1 < ${minRatio}:1`);
  }

  const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/index.css'), 'utf8');
  const ctxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/context/AppContext.tsx'), 'utf8');
  const layoutSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/components/Layout.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/pages/SettingsPage.tsx'), 'utf8');

  assert.match(cssSrc, /html\.dark\s*\{/);
  assert.match(cssSrc, /:focus-visible/);
  assert.match(ctxSrc, /ble_appearance/);
  assert.match(ctxSrc, /return 'light';/);
  assert.match(layoutSrc, /toggleAppearance/);
  assert.match(settingsSrc, /Display Appearance \(Personal Browser Preference\)/);
});

test('Follow-up 3: Exact paired McNemar p-value & guardrails (zero-evidence, zero-discordant, underpowered, simulated-only) and scratch API persistence', async () => {
  // 1. Unit-check exact paired McNemar calculation in an isolated scratch DATA_DIR child process (never touching live DB)
  const unitDataDir = createTempDataDir('ble-mcnemar-unit-');
  const script = `
    import assert from 'node:assert/strict';
    import { computeMcNemarComparison, exactMcNemarTwoSidedPValue } from './src/server/validation.ts';

    // Exact binomial p-values:
    // b=9, c=1 -> n=10, k=1 -> 2 * (1 + 10) / 1024 = 22/1024 = 0.021484
    assert.equal(exactMcNemarTwoSidedPValue(9, 1), 0.021484);
    // b=10, c=0 -> 2 / 1024 = 0.001953
    assert.equal(exactMcNemarTwoSidedPValue(10, 0), 0.001953);
    // b=5, c=5 -> 1.0
    assert.equal(exactMcNemarTwoSidedPValue(5, 5), 1);
    // b=0, c=0 -> null
    assert.equal(exactMcNemarTwoSidedPValue(0, 0), null);

    // Zero-evidence state
    const empty = computeMcNemarComparison([], [], 'REAL');
    assert.equal(empty.status, 'insufficient_data');
    assert.equal(empty.exact_two_sided_p_value, null);
    assert.equal(empty.statistically_significant, false);

    // Zero discordant pairs (both agree on all items)
    const agreed = computeMcNemarComparison(
      Array.from({ length: 12 }, () => ({ predicted: true, actual: true })),
      Array.from({ length: 12 }, () => ({ predicted: true, actual: true })),
      'REAL'
    );
    assert.equal(agreed.both_correct, 12);
    assert.equal(agreed.discordant_pairs, 0);
    assert.equal(agreed.status, 'no_discordant_pairs');
    assert.equal(agreed.statistically_significant, false);

    // Underpowered tiny discordant sample (b=6, c=0 => n=6 < 10) must NOT be flagged statistically_significant
    const tinyModel = [
      ...Array.from({ length: 6 }, () => ({ predicted: true, actual: true })),
      ...Array.from({ length: 4 }, () => ({ predicted: false, actual: false })),
    ];
    const tinyRules = [
      ...Array.from({ length: 6 }, () => ({ predicted: false, actual: true })),
      ...Array.from({ length: 4 }, () => ({ predicted: false, actual: false })),
    ];
    const tiny = computeMcNemarComparison(tinyModel, tinyRules, 'REAL');
    assert.equal(tiny.model_only_correct, 6);
    assert.equal(tiny.baseline_only_correct, 0);
    assert.equal(tiny.both_correct, 4);
    assert.equal(tiny.status, 'underpowered');
    assert.equal(tiny.statistically_significant, false);

    // Large discordant sample (b=11, c=1) in SIMULATED mode must NEVER claim real-world statistical significance
    const bigModel = [
      ...Array.from({ length: 11 }, () => ({ predicted: true, actual: true })),
      { predicted: false, actual: true },
      ...Array.from({ length: 8 }, () => ({ predicted: false, actual: false })),
    ];
    const bigRules = [
      ...Array.from({ length: 11 }, () => ({ predicted: false, actual: true })),
      { predicted: true, actual: true },
      ...Array.from({ length: 8 }, () => ({ predicted: false, actual: false })),
    ];
    const simRes = computeMcNemarComparison(bigModel, bigRules, 'SIMULATED');
    assert.equal(simRes.discordant_pairs, 12);
    assert.equal(simRes.status, 'simulated_only');
    assert.equal(simRes.statistically_significant, false);

    // Same large discordant sample in REAL mode reports evaluated exact p-value
    const realRes = computeMcNemarComparison(bigModel, bigRules, 'REAL');
    assert.equal(realRes.discordant_pairs, 12);
    assert.equal(realRes.status, 'evaluated');
    assert.equal(realRes.statistically_significant, true);
    assert.ok(realRes.exact_two_sided_p_value !== null && realRes.exact_two_sided_p_value < 0.01);
  `;

  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      DATA_DIR: unitDataDir,
      JWT_SECRET: STRONG_JWT_SECRET,
      CREDENTIALS_SECRET: STRONG_CRED_SECRET,
    },
    stdio: 'pipe',
  });

  // 2. End-to-end scratch API verification for paired McNemar + truthful Validation Status + Runbook presence
  const dataDir = createTempDataDir('ble-mcnemar-api-');
  const srv = await startTestServer(dataDir);
  try {
    const token = await loginAs(srv.baseUrl, 'revadmin', 'RevAdmin!2026Strong');
    const liveHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'LIVE',
    };
    const demoHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Data-Mode': 'DEMO',
    };

    // Record REAL sessions across 2 days so held-out evaluation runs on day 2 with paired predictions
    const makeObs = (day: string, idx: number, prev: string, curr: string, isAnom: boolean) => ({
      asset_id: `CART-MC-${idx + 1}`,
      previous_zone_name: prev,
      true_zone_name: curr,
      observed_at_utc: `${day}T${String(8 + (idx % 12)).padStart(2, '0')}:${String((idx * 5) % 60).padStart(2, '0')}:00.000Z`,
      site_name: 'Main Warehouse',
      is_anomaly: isAnom,
      severity: isAnom ? 'High' : 'Low',
    });

    const realObs = [
      // Train day (normal transitions build route history)
      ...Array.from({ length: 12 }, (_, i) => makeObs('2026-12-01', i, 'Receiving', 'Storage', false)),
      // Held-out day (mix of normal, backward, and rare transitions)
      ...Array.from({ length: 5 }, (_, i) => makeObs('2026-12-02', i, 'Receiving', 'Storage', false)),
      ...Array.from({ length: 5 }, (_, i) => makeObs('2026-12-02', i + 5, 'Dispatch', 'Receiving', true)),
    ];

    const realSess = await fetch(`${srv.baseUrl}/api/validation/sessions`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        session_name: 'Scratch McNemar REAL Session',
        dataset_source: 'REAL',
        site_name: 'Main Warehouse',
        operator_name: 'independent_observer',
        observations: realObs,
      }),
    });
    assert.equal(realSess.status, 201);

    const evalRes = await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({ split_by: 'day', dataset_source: 'REAL' }),
    });
    assert.equal(evalRes.status, 200);
    const evalBody = (await evalRes.json()) as {
      eval_size: number;
      mcnemar: {
        total_paired: number;
        both_correct: number;
        model_only_correct: number;
        baseline_only_correct: number;
        both_wrong: number;
        discordant_pairs: number;
        statistically_significant: boolean;
      };
    };
    assert.equal(evalBody.mcnemar.total_paired, evalBody.eval_size);
    assert.equal(
      evalBody.mcnemar.both_correct +
        evalBody.mcnemar.model_only_correct +
        evalBody.mcnemar.baseline_only_correct +
        evalBody.mcnemar.both_wrong,
      evalBody.eval_size
    );
    assert.equal(
      evalBody.mcnemar.discordant_pairs,
      evalBody.mcnemar.model_only_correct + evalBody.mcnemar.baseline_only_correct
    );

    // Persisted in /api/model-performance with truthful Not Verified checklist
    const perfRes = await fetch(`${srv.baseUrl}/api/model-performance`, { headers: liveHeaders });
    assert.equal(perfRes.status, 200);
    const perfBody = (await perfRes.json()) as {
      latest_evaluation: { mcnemar?: { total_paired: number } | null } | null;
      validation_checklist: Array<{ key: string; status: string }>;
    };
    assert.equal(perfBody.latest_evaluation?.mcnemar?.total_paired, evalBody.eval_size);
    const statItem = perfBody.validation_checklist.find((i) => i.key === 'statistical_significance');
    assert.equal(statItem?.status, 'Not Verified');

    // SIMULATED session in DEMO mode must report simulated_only and never statistically_significant
    const simSess = await fetch(`${srv.baseUrl}/api/validation/sessions`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({
        session_name: 'Scratch McNemar DEMO Session',
        dataset_source: 'SIMULATED',
        site_name: 'Demo Site',
        operator_name: 'sim_runner',
        observations: realObs,
      }),
    });
    assert.equal(simSess.status, 201);
    const simEval = await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({ split_by: 'day', dataset_source: 'SIMULATED' }),
    });
    assert.equal(simEval.status, 200);
    const simEvalBody = (await simEval.json()) as {
      mcnemar: { dataset_source: string; statistically_significant: boolean };
    };
    assert.equal(simEvalBody.mcnemar.dataset_source, 'SIMULATED');
    assert.equal(simEvalBody.mcnemar.statistically_significant, false);
  } finally {
    await srv.stop();
  }

  // 3. Confirm ForecastPerformancePage renders the expandable Physical Verification Protocol & paired McNemar section
  const pageSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/pages/ForecastPerformancePage.tsx'), 'utf8');
  assert.match(pageSrc, /Physical Verification Protocol \(Field Runbook\)/);
  assert.match(pageSrc, /POST \/api\/validation\/sessions/);
  assert.match(pageSrc, /Paired McNemar Test/);
  assert.match(pageSrc, /aria-expanded=\{runbookOpen\}/);
});

test('Gateway polling deduplicates multi-block responses and restores missing beacon entries', () => {
  const dataDir = createTempDataDir('ble-polling-blocks-');
  const script = `
    import assert from 'node:assert/strict';
    import { db, runMigrations, addIgnoredGatewayId } from './src/server/db.ts';
    import { gatewayApiService } from './src/server/gatewayApiService.ts';

    runMigrations();
    const timestamp = new Date().toISOString();
    const tags = Array.from({ length: 120 }, (_, i) => ({
      dmac: 'D2BEE0' + i.toString(16).toUpperCase().padStart(6, '0'),
      rssi: -55,
      time: timestamp,
      battery: 87,
    }));
    addIgnoredGatewayId('D2AA00000002');
    globalThis.fetch = async () => Response.json({
      data: [
        { received_at: timestamp, data: { gmac: 'D2AA00000001', obj: [...tags, tags[0]] } },
        { received_at: timestamp, data: { gmac: 'D2AA00000002', obj: [tags[0]] } },
      ],
    });
    const first = await gatewayApiService.fetchAndProcessEndpoint('ble_latest', { ingest: true });
    assert.equal(first.status, 'CONNECTED', first.last_error ?? '');
    assert.equal(first.ingested_new_count, 120);
    assert.equal(first.dedup_skipped_count, 1);

    db.prepare("DELETE FROM beacons WHERE beacon_id = ? AND data_mode = 'LIVE'").run(tags[0].dmac);
    let duplicateChecks = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.startsWith('WITH incoming(')) duplicateChecks += 1;
      return prepare(sql);
    };
    const repeat = await gatewayApiService.fetchAndProcessEndpoint('ble_latest', { ingest: true });
    assert.equal(repeat.status, 'CONNECTED', repeat.last_error ?? '');
    assert.equal(repeat.ingested_new_count, 0);
    assert.equal(repeat.dedup_skipped_count, 121);
    assert.equal(duplicateChecks, 2, '120 records should require two lookup blocks');
    assert.equal(prepare("SELECT COUNT(*) AS n FROM raw_ble_observations WHERE data_mode = 'LIVE'").get().n, 120);
    assert.ok(prepare("SELECT 1 FROM beacons WHERE beacon_id = ? AND data_mode = 'LIVE'").get(tags[0].dmac));
    db.close();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, DATA_DIR: dataDir, DATABASE_URL: '' },
    timeout: 10_000,
  });
});

test('Observed BLE envelope preserves sensor data, rejects malformed packets, and retains distinct frame types', () => {
  const dataDir = createTempDataDir('ble-api-mapping-');
  const script = `
    import assert from 'node:assert/strict';
    import { db, runMigrations } from './src/server/db.ts';
    import { gatewayApiService } from './src/server/gatewayApiService.ts';

    runMigrations();
    const time = '2026-12-17 02:35:27.516';
    const receipt = '2026-12-17T02:35:28+00:00';
    const sensor = { type: 1, vbatt: 3552, temp: 23.24, x0: -61, y0: -980, z0: 122, alarm: 0,
      dmac: 'BC57291F63BC', rssi: -74, time };
    const identity = { dmac: sensor.dmac, rssi: sensor.rssi, time };
    let response = { success: true, data: { received_at: receipt,
      data: { msg: 'advData', gmac: '4CA38FACA720', seq: 93100, obj: [
        sensor, { ...sensor }, { ...identity, type: 4, majorID: 0, minorID: 0, refpower: -59 },
        { ...identity, time: 'invalid' },
      ] } } };
    globalThis.fetch = async () => Response.json(response);
    const first = await gatewayApiService.refreshAllEndpoints();
    assert.equal(first.results[0].records_received, 3);
    assert.equal(first.results[0].ingested_new_count, 2);
    const rows = db.prepare("SELECT * FROM raw_ble_observations WHERE data_mode = 'LIVE' ORDER BY id").all();
    assert.deepEqual(rows.map(row => row.tag_type), [1, 4]);
    assert.equal(rows[0].ts_utc, '2026-12-17T02:35:27.516Z');
    assert.equal(rows[0].received_at_utc, '2026-12-17T02:35:28.000Z');
    assert.equal(rows[0].battery, null);
    assert.equal(rows[0].temp_c, 23.24);
    assert.ok(Math.abs(rows[0].accel_y + 9.610517) < 0.000001);
    assert.equal(rows[1].accel_y, null);
    const original = JSON.parse(rows[0].payload_json).raw_payload;
    assert.equal(original.received_at, receipt);
    assert.equal(original.vbatt, 3552);
    assert.equal(original.alarm, 0);
    assert.equal(original.seq, 93100);
    assert.equal((await gatewayApiService.refreshAllEndpoints()).results[0].ingested_new_count, 0);
    response = { success: false, data: response.data };
    assert.equal((await gatewayApiService.refreshAllEndpoints()).results[0].status, 'ERROR');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM raw_ble_observations WHERE data_mode = 'LIVE'").get().n, 2);
    db.close();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, DATA_DIR: dataDir, DATABASE_URL: '' },
    timeout: 10_000,
  });
});

test('API-managed gateways reject stale upstream snapshots as ONLINE and connect once fresh data resumes', () => {
  const dataDir = createTempDataDir('ble-api-stale-diag-');
  const script = `
    import assert from 'node:assert/strict';
    import { db, runMigrations } from './src/server/db.ts';
    import { gatewayApiService } from './src/server/gatewayApiService.ts';
    import { liveManager } from './src/server/liveManager.ts';

    runMigrations();
    const staleTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    globalThis.fetch = async () => Response.json({
      data: {
        received_at: staleTs,
        data: {
          gmac: 'D2AA00000099',
          obj: [{ dmac: 'D2BEEF000001', rssi: -62, time: staleTs, battery: 88 }],
        },
      },
    });

    const stalePoll = await gatewayApiService.fetchAndProcessEndpoint('ble_latest', { ingest: true });
    assert.equal(stalePoll.status, 'CONNECTED');
    let gw = db.prepare("SELECT status, connection_error FROM gateways WHERE gateway_id = 'D2AA00000099' AND data_mode = 'LIVE'").get();
    assert.equal(gw.status, 'OFFLINE');
    assert.match(gw.connection_error || '', /stale/i);

    const staleConnect = await liveManager.connectGateway('D2AA00000099');
    assert.equal(staleConnect.status, 'OFFLINE');
    assert.match(staleConnect.message, /stale/i);

    const freshTs = new Date().toISOString();
    globalThis.fetch = async () => Response.json({
      data: {
        received_at: freshTs,
        data: {
          gmac: 'D2AA00000099',
          obj: [{ dmac: 'D2BEEF000001', rssi: -58, time: freshTs, battery: 88 }],
        },
      },
    });

    const liveConnect = await liveManager.connectGateway('D2AA00000099');
    assert.equal(liveConnect.status, 'ONLINE');
    gw = db.prepare("SELECT status, connection_error FROM gateways WHERE gateway_id = 'D2AA00000099' AND data_mode = 'LIVE'").get();
    assert.equal(gw.status, 'ONLINE');
    assert.equal(gw.connection_error, null);
    db.close();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, DATA_DIR: dataDir, DATABASE_URL: '' },
    timeout: 10_000,
  });
});
