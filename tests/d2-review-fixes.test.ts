import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';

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
