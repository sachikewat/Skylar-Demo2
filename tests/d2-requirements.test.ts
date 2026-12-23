import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';

const ROOT_DIR = process.cwd();
const STRONG_JWT_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const STRONG_CRED_SECRET = '09f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a';
const STRONG_INGEST_KEY = 'ingest_d2_test_key_1234567890abcdef1234567890abcdef';

const tempDirs: string[] = [];
const activeProcs: ChildProcess[] = [];

function createTempDataDir(prefix = 'ble-d2-test-'): string {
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

async function startTestServer(envOverrides: Record<string, string | undefined>) {
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    JWT_SECRET: STRONG_JWT_SECRET,
    CREDENTIALS_SECRET: STRONG_CRED_SECRET,
    LIVE_INGEST_API_KEY: STRONG_INGEST_KEY,
    BOOTSTRAP_ADMIN_USERNAME: 'd2admin',
    BOOTSTRAP_ADMIN_EMAIL: 'd2admin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'D2Admin!2026Strong',
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
  }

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
      throw new Error(`Server exited early during startup:\n${logs}`);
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
      // Wait for socket bind
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  child.kill('SIGKILL');
  throw new Error(`Timed out waiting for server at ${baseUrl}:\n${logs}`);
}

async function loginAdmin(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'd2admin', password: 'D2Admin!2026Strong' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

test('Receiving-to-Storage model is persisted for Live, while Dispatch and Demo keep their own forecasts', async () => {
  const dataDir = createTempDataDir();
  const server = await startTestServer({ DATA_DIR: dataDir });
  try {
    const token = await loginAdmin(server.baseUrl);
    const entered = new Date().toISOString();
    const sqlite = new Database(path.join(dataDir, 'ble_analytics.db'));
    try {
      sqlite.prepare(`
        INSERT INTO assets (asset_id, name, asset_type, beacon_id, current_zone_id, zone_entered_at_utc, data_mode, created_at)
        SELECT 'STAGE-FIXTURE', 'Test asset', 'Cart', 'STAGE-BEACON', id, ?, 'LIVE', ?
        FROM zones WHERE name = 'Receiving' AND data_mode = 'LIVE'
      `).run(entered, entered);
      const addPacket = sqlite.prepare(`
        INSERT INTO raw_ble_observations (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, payload_json, data_mode)
        VALUES ('STAGE-BEACON', 'STAGE-GATEWAY', ?, ?, -60, '{}', 'LIVE')
      `);
      addPacket.run(entered, entered);
      addPacket.run(entered, entered);
      sqlite.prepare("UPDATE assets SET last_seen_utc = ?, zone_confidence = 0.42 WHERE asset_id = 'STAGE-FIXTURE'").run(entered);
    } finally {
      sqlite.close();
    }

    const headers = { Authorization: `Bearer ${token}`, 'x-data-mode': 'LIVE' };
    const recompute = await fetch(`${server.baseUrl}/api/models/recompute`, { method: 'POST', headers });
    assert.equal(recompute.status, 200);
    const live = await (await fetch(`${server.baseUrl}/api/eta`, { headers })).json();
    const prediction = live.predictions.find((item: { asset_id: string }) => item.asset_id === 'STAGE-FIXTURE');
    assert.ok(prediction.predicted_dispatch_sec >= prediction.receiving_stage_forecast.remaining_seconds);
    assert.equal(prediction.receiving_stage_forecast.model_version, 'receiving-to-storage-v1');
    assert.ok(prediction.receiving_stage_forecast.comparable_samples >= 10);
    assert.equal(prediction.is_baseline_estimate, true);
    assert.equal(prediction.conditional_on_zone, true);

    const details = await (await fetch(server.baseUrl + '/api/demo2/intelligence', { headers })).json();
    const cart = details.assets.find((item: { asset_id: string }) => item.asset_id === 'STAGE-FIXTURE');
    assert.equal(cart.confident, false);
    assert.equal(cart.zone_confidence, 0.42);
    assert.equal(cart.dispatchConditional, true);
    assert.ok(cart.dispatchSeconds > 0);
    assert.equal(cart.delayRisk, prediction.delay_risk);
    assert.equal(cart.receivingStage, null);

    const staleDb = new Database(path.join(dataDir, 'ble_analytics.db'));
    try {
      staleDb.prepare("UPDATE assets SET last_seen_utc = '2000-01-01T00:00:00.000Z' WHERE asset_id = 'STAGE-FIXTURE'").run();
    } finally {
      staleDb.close();
    }
    const stale = await (await fetch(server.baseUrl + '/api/demo2/intelligence', { headers })).json();
    assert.equal(stale.assets.find((item: { asset_id: string }) => item.asset_id === 'STAGE-FIXTURE').dispatchSeconds, null);

    const demo = await (await fetch(`${server.baseUrl}/api/eta`, {
      headers: { ...headers, 'x-data-mode': 'DEMO' },
    })).json();
    assert.ok(demo.predictions.length > 0);
    assert.ok(demo.predictions.every((item: { receiving_stage_forecast: unknown }) => item.receiving_stage_forecast === null));
  } finally {
    await server.stop();
  }
});

test('raw telemetry time range reads historical packets and preserves data-mode isolation', async () => {
  const dataDir = createTempDataDir();
  const server = await startTestServer({ DATA_DIR: dataDir });
  try {
    const token = await loginAdmin(server.baseUrl);
    const database = new Database(path.join(dataDir, 'ble_analytics.db'));
    try {
      const insert = database.prepare(`
        INSERT INTO raw_ble_observations (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, payload_json, data_mode, is_test_packet)
        VALUES (?, 'TEST-GATEWAY', ?, ?, -60, '{}', ?, ?)
      `);
      for (const [id, time, mode, testPacket = 0] of [
        ['OLD', '2026-12-07T03:04:05.000Z', 'LIVE'],
        ['BOUNDARY', '2026-12-07T03:04:06.000Z', 'LIVE'],
        ['DEMO', '2026-12-07T03:04:05.000Z', 'DEMO'],
        ['LEGACY_DIAGNOSTIC', '2026-12-07T03:04:05.000Z', 'LIVE', 1],
      ]) {
        insert.run(id, time, time, mode, testPacket);
      }
    } finally {
      database.close();
    }
    const headers = { Authorization: `Bearer ${token}` };
    const diagnostic = await fetch(`${server.baseUrl}/api/gateways/gao/test-packet?mode=LIVE`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: {
        beacon_id: 'NEW_DIAGNOSTIC', gateway_id: 'TEST-GATEWAY', rssi_dbm: -45,
        ts_utc: '2026-12-07T03:04:05.000Z',
      } }),
    });
    assert.equal(diagnostic.status, 202);
    assert.equal((await diagnostic.json()).results[0].status, 'test_packet_validated');
    const persisted = new Database(path.join(dataDir, 'ble_analytics.db'), { readonly: true });
    try {
      assert.equal(persisted.prepare("SELECT id FROM raw_ble_observations WHERE beacon_id = 'NEW_DIAGNOSTIC'").get(), undefined);
      assert.equal(persisted.prepare("SELECT id FROM beacons WHERE beacon_id = 'NEW_DIAGNOSTIC'").get(), undefined);
    } finally {
      persisted.close();
    }
    const query = new URLSearchParams({ rawFrom: '2026-12-07T03:04:05Z', rawBefore: '2026-12-07T03:04:06Z' });
    const live = await fetch(`${server.baseUrl}/api/explorer?${query}&mode=LIVE`, { headers });
    assert.equal(live.status, 200);
    assert.deepEqual((await live.json()).rawObservations.map((row: { beacon_id: string }) => row.beacon_id), ['OLD']);
    const demo = await fetch(`${server.baseUrl}/api/explorer?${query}&mode=DEMO`, { headers });
    assert.deepEqual((await demo.json()).rawObservations.map((row: { beacon_id: string }) => row.beacon_id), ['DEMO']);
    const invalid = await fetch(`${server.baseUrl}/api/explorer?rawBefore=invalid`, { headers });
    assert.equal(invalid.status, 400);
  } finally {
    await server.stop();
  }
});

after(() => {
  for (const proc of activeProcs) {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill('SIGKILL');
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('Scenarios 1-4: Unified device status (OFFLINE -> DEGRADED -> LIVE -> Disconnected High Alert)', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({ DATA_DIR: dataDir });

  try {
    const token = await loginAdmin(srv.baseUrl);
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // Scenario 1: No BLE gateway connected -> OFFLINE & zero observations (no false compliance)
    const status1 = await (await fetch(`${srv.baseUrl}/api/system/status`, { headers: authHeaders })).json();
    assert.equal(status1.system_status, 'OFFLINE');
    assert.equal(status1.total_gateways, 0);
    assert.equal(status1.observation_count, 0);
    assert.equal(status1.last_data_utc, null);

    const anom1 = await (await fetch(`${srv.baseUrl}/api/anomalies`, { headers: authHeaders })).json();
    assert.equal(anom1.observationCount, 0);
    assert.equal(anom1.anomalies.length, 0);

    // Get zone IDs
    const zonesRes = await (await fetch(`${srv.baseUrl}/api/zones`, { headers: authHeaders })).json();
    const recZone = zonesRes.zones.find((z: { name: string }) => z.name === 'Receiving');
    assert.ok(recZone);

    // Register LIVE gateway + WMS asset + beacon
    const gwCreate = await fetch(`${srv.baseUrl}/api/gateways`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        gateway_id: 'GW-D2-REC',
        name: 'Receiving Dock Gateway',
        ip_address: '10.10.2.10',
        protocol: 'HTTP_REST',
        assigned_zone_id: recZone.id,
      }),
    });
    assert.equal(gwCreate.status, 201);

    // Scenario 2: Gateway connected via valid heartbeat, 0 observations -> DEGRADED
    const hbRes = await fetch(`${srv.baseUrl}/api/live/gao/heartbeat/GW-D2-REC`, {
      method: 'POST',
      headers: { 'x-api-key': STRONG_INGEST_KEY },
    });
    assert.equal(hbRes.status, 200);

    const status2 = await (await fetch(`${srv.baseUrl}/api/system/status`, { headers: authHeaders })).json();
    assert.equal(status2.system_status, 'DEGRADED');
    assert.equal(status2.online_gateways, 1);
    assert.equal(status2.observation_count, 0);
    assert.equal(status2.last_data_utc, null);

    // Onboarding Step 3: Import WMS/ASN asset bound to beacon BLE-D2-01
    const wmsRes = await fetch(`${srv.baseUrl}/api/wms/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'CSV',
        csv: 'asn_number,asset_id,asset_name,asset_type,beacon_id,expected_zone\nASN-D2-1,CART-D2-1,D2 Cart 1,Material Cart,BLED201,Receiving',
      }),
    });
    assert.equal(wmsRes.status, 201);

    // Scenario 3: Gateway receiving live observations -> LIVE + fresh last_data_utc + probabilities sum to 1
    const ingestRes = await fetch(`${srv.baseUrl}/api/live/gao/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': STRONG_INGEST_KEY,
      },
      body: JSON.stringify({
        gateway_id: 'GW-D2-REC',
        beacon_id: 'BLED201',
        ts_utc: new Date().toISOString(),
        rssi_dbm: -55,
        battery: 94,
      }),
    });
    assert.equal(ingestRes.status, 202);

    const status3 = await (await fetch(`${srv.baseUrl}/api/system/status`, { headers: authHeaders })).json();
    assert.equal(status3.system_status, 'LIVE');
    assert.equal(status3.online_gateways, 1);
    assert.ok(status3.observation_count >= 1);
    assert.ok(status3.last_data_utc);

    const assetsRes = await (await fetch(`${srv.baseUrl}/api/assets`, { headers: authHeaders })).json();
    const cart = assetsRes.assets.find((a: { asset_id: string }) => a.asset_id === 'CART-D2-1');
    assert.ok(cart);
    assert.equal(cart.current_zone_name, 'Receiving');
    assert.ok(['High', 'Medium', 'Needs Check'].includes(cart.confidence_category));
    const probSum = Object.values(cart.zone_probabilities as Record<string, number>).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(probSum - 1) <= 0.005, `Expected zone_probabilities sum ~ 1.0, got ${probSum}`);

    // Scenario 4a: Gateway manually disconnected during monitoring -> OFFLINE + High severity disconnect alert
    const discRes = await fetch(`${srv.baseUrl}/api/gateways/GW-D2-REC/disconnect`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(discRes.status, 200);

    const status4a = await (await fetch(`${srv.baseUrl}/api/system/status`, { headers: authHeaders })).json();
    assert.equal(status4a.system_status, 'OFFLINE');
    assert.equal(status4a.online_gateways, 0);

    const alertsRes = await (await fetch(`${srv.baseUrl}/api/alerts`, { headers: authHeaders })).json();
    const gwAlert = alertsRes.alerts.find((a: { title: string }) => a.title.includes('Gateway Disconnected'));
    assert.ok(gwAlert, 'Expected Gateway Disconnected notification');
    assert.equal(gwAlert.severity, 'High');
    assert.ok(gwAlert.trigger_condition);

    // Scenario 4b: Stale heartbeat auto-expiry check
    const db = new Database(path.join(dataDir, 'ble_analytics.db'));
    const staleIso = new Date(Date.now() - 120_000).toISOString();
    db.prepare("UPDATE gateways SET status = 'ONLINE', last_heartbeat_utc = ?, last_data_utc = ? WHERE gateway_id = 'GW-D2-REC' AND data_mode = 'LIVE'").run(staleIso, staleIso);
    db.close();

    const status4b = await (await fetch(`${srv.baseUrl}/api/system/status`, { headers: authHeaders })).json();
    assert.equal(status4b.system_status, 'OFFLINE');
  } finally {
    await srv.stop();
  }
});

test('Scenario 5: Simulated data mode (SIMULATED status, isolated from LIVE data)', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({ DATA_DIR: dataDir });

  try {
    const token = await loginAdmin(srv.baseUrl);
    const demoHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-data-mode': 'DEMO',
    };
    const liveHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-data-mode': 'LIVE',
    };

    const startRes = await fetch(`${srv.baseUrl}/api/simulator/start?mode=DEMO`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({ speed: 2, scenario: 'normal_workflow' }),
    });
    assert.equal(startRes.status, 200);

    const injectRes = await fetch(`${srv.baseUrl}/api/simulator/inject?mode=DEMO`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({ scenario: 'unexpected_return' }),
    });
    assert.equal(injectRes.status, 200);

    const demoStatus = await (await fetch(`${srv.baseUrl}/api/system/status?mode=DEMO`, { headers: demoHeaders })).json();
    assert.equal(demoStatus.system_status, 'SIMULATED');
    assert.equal(demoStatus.is_simulated, true);

    // LIVE mode remains completely unaffected & OFFLINE
    const liveStatus = await (await fetch(`${srv.baseUrl}/api/system/status?mode=LIVE`, { headers: liveHeaders })).json();
    assert.equal(liveStatus.system_status, 'OFFLINE');
    assert.equal(liveStatus.observation_count, 0);

    await fetch(`${srv.baseUrl}/api/simulator/stop?mode=DEMO`, { method: 'POST', headers: demoHeaders });
  } finally {
    await srv.stop();
  }
});

test('Scenarios 6-9: Normal flow vs Anomaly detection, Insufficient Markov data, and Deterministic Laplace Markov Learning across restarts', async () => {
  const dataDir = createTempDataDir();
  const srv1 = await startTestServer({ DATA_DIR: dataDir });

  let savedProbMatrix: Record<string, Record<string, number>> = {};

  try {
    const token = await loginAdmin(srv1.baseUrl);
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // Setup 3 gateways mapped to Receiving, Storage, Dispatch
    const zonesRes = await (await fetch(`${srv1.baseUrl}/api/zones`, { headers: authHeaders })).json();
    const recZone = zonesRes.zones.find((z: { name: string }) => z.name === 'Receiving');
    const stoZone = zonesRes.zones.find((z: { name: string }) => z.name === 'Storage');
    const disZone = zonesRes.zones.find((z: { name: string }) => z.name === 'Dispatch');

    for (const [gwId, zId] of [
      ['GW-REC', recZone.id],
      ['GW-STO', stoZone.id],
      ['GW-DIS', disZone.id],
    ] as const) {
      const r = await fetch(`${srv1.baseUrl}/api/gateways`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          gateway_id: gwId,
          name: gwId,
          ip_address: '10.10.3.1',
          protocol: 'HTTP_REST',
          assigned_zone_id: zId,
        }),
      });
      assert.equal(r.status, 201);
    }

    // Create 2 assets
    for (const [assetId, beaconId] of [
      ['CART-NORM', 'BCNNORM01'],
      ['CART-ANOM', 'BCNANOM01'],
    ]) {
      const aRes = await fetch(`${srv1.baseUrl}/api/assets`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          asset_id: assetId,
          name: assetId,
          asset_type: 'Material Cart',
          beacon_id: beaconId,
        }),
      });
      assert.equal(aRes.status, 201);
    }

    // Scenario 8: Initially UNINITIALIZED (< 10 transitions)
    const mkInit = await (await fetch(`${srv1.baseUrl}/api/markov/status`, { headers: authHeaders })).json();
    assert.equal(mkInit.learning_status, 'UNINITIALIZED');
    assert.equal(mkInit.total_transitions, 0);

    // Scenario 6: Normal movement sequence Receiving -> Storage -> Dispatch -> 0 anomalies, >0 observations
    const sendObs = async (gw: string, beacon: string, offsetMs: number) => {
      const res = await fetch(`${srv1.baseUrl}/api/live/gao/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
        body: JSON.stringify({
          gateway_id: gw,
          beacon_id: beacon,
          ts_utc: new Date(Date.now() + offsetMs).toISOString(),
          rssi_dbm: -52,
          battery: 90,
        }),
      });
      assert.equal(res.status, 202);
    };

    const baseTs = Date.now();
    await sendObs('GW-REC', 'BCNNORM01', 20_000);
    await sendObs('GW-STO', 'BCNNORM01', 40_000);
    await sendObs('GW-DIS', 'BCNNORM01', 60_000);

    const anomsNorm = await (await fetch(`${srv1.baseUrl}/api/anomalies`, { headers: authHeaders })).json();
    assert.ok(anomsNorm.observationCount >= 3);
    assert.equal(anomsNorm.anomalies.length, 0, 'Nominal Receiving -> Storage -> Dispatch should produce 0 anomalies');

    // Scenario 8 continued: 2 transitions -> INSUFFICIENT_DATA
    const mkPartial = await (await fetch(`${srv1.baseUrl}/api/markov/status`, { headers: authHeaders })).json();
    assert.equal(mkPartial.learning_status, 'INSUFFICIENT_DATA');
    assert.ok(mkPartial.total_transitions > 0 && mkPartial.total_transitions < 10);

    // Scenario 7: Trigger an anomaly (Receiving -> Dispatch skipped Storage)
    await sendObs('GW-REC', 'BCNANOM01', 80_000);
    await sendObs('GW-DIS', 'BCNANOM01', 100_000);

    const anomsDetected = await (await fetch(`${srv1.baseUrl}/api/anomalies`, { headers: authHeaders })).json();
    assert.ok(anomsDetected.anomalies.length >= 1, 'Skipped Storage should trigger workflow anomaly');
    const firstAnom = anomsDetected.anomalies[0];
    assert.ok(['High', 'Medium', 'Low'].includes(firstAnom.severity));
    assert.notEqual(firstAnom.severity, 'Critical');
    assert.ok(['High', 'Medium', 'Needs Check'].includes(firstAnom.confidence_category));
    assert.ok(firstAnom.trigger_condition);
    assert.ok(firstAnom.explanation);
    assert.ok(firstAnom.abstention_reason, 'When Markov transitions < 10, abstention_reason must explain fallback');

    // Scenario 9: Drive >= 10 valid transitions to activate Laplace-smoothed Markov learning
    for (let i = 0; i < 4; i += 1) {
      const cycleBase = 120_000 + i * 60_000;
      await sendObs('GW-REC', 'BCNNORM01', cycleBase);
      await sendObs('GW-STO', 'BCNNORM01', cycleBase + 20_000);
      await sendObs('GW-DIS', 'BCNNORM01', cycleBase + 40_000);
    }
    void baseTs;

    const mkActive1 = await (await fetch(`${srv1.baseUrl}/api/markov/status`, { headers: authHeaders })).json();
    assert.equal(mkActive1.learning_status, 'ACTIVE');
    assert.ok(mkActive1.total_transitions >= 10);
    assert.ok(mkActive1.countsMatrix.Receiving.Storage >= 4);

    // Every row in probabilityMatrix must sum to 1.000
    for (const rowState of Object.keys(mkActive1.probabilityMatrix)) {
      const rowSum = Object.values(mkActive1.probabilityMatrix[rowState] as Record<string, number>).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(rowSum - 1) <= 0.002, `Row ${rowState} sum expected 1.000, got ${rowSum}`);
    }

    // Deterministic check: rebuild produces identical matrix
    const mkRebuilt = await (
      await fetch(`${srv1.baseUrl}/api/markov/rebuild`, { method: 'POST', headers: authHeaders })
    ).json();
    assert.deepEqual(mkRebuilt.probabilityMatrix, mkActive1.probabilityMatrix);
    savedProbMatrix = mkActive1.probabilityMatrix;
  } finally {
    await srv1.stop();
  }

  // Persistence across server restart
  const srv2 = await startTestServer({ DATA_DIR: dataDir });
  try {
    const token = await loginAdmin(srv2.baseUrl);
    const mkAfterRestart = await (
      await fetch(`${srv2.baseUrl}/api/markov/status`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(mkAfterRestart.learning_status, 'ACTIVE');
    assert.deepEqual(mkAfterRestart.probabilityMatrix, savedProbMatrix);
  } finally {
    await srv2.stop();
  }
});

test('Scenario 10 & Security: Model Evaluation with REAL and SIMULATED provenance isolation, grouped splits, Wilson CIs, ECE, Risk-Coverage, and RBAC/Input validation', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({ DATA_DIR: dataDir });

  try {
    const token = await loginAdmin(srv.baseUrl);
    const liveHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-data-mode': 'LIVE' };
    const demoHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-data-mode': 'DEMO' };

    // Security check: unauthenticated access to protected analytics/evaluation endpoints rejected
    const unauthPerf = await fetch(`${srv.baseUrl}/api/model-performance`);
    assert.equal(unauthPerf.status, 401);

    // Security check: weak password rejected on user creation
    const weakUserRes = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        username: 'weakop',
        email: 'weakop@example.com',
        full_name: 'Weak Op',
        password: 'admin',
        role_id: 3,
      }),
    });
    assert.equal(weakUserRes.status, 400);

    // Insufficient evaluation data (< 5) -> metrics_sufficient: false, no fabricated metrics
    const emptyEval = await (
      await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
        method: 'POST',
        headers: liveHeaders,
        body: JSON.stringify({ split_by: 'day', dataset_source: 'REAL' }),
      })
    ).json();
    assert.equal(emptyEval.metrics_sufficient, false);
    assert.equal(emptyEval.accuracy, null);

    // Create 18 REAL labelled observations across 3 distinct days & 2 sites
    const realObs = [];
    for (let i = 0; i < 18; i += 1) {
      const day = i < 6 ? '2026-12-01' : i < 12 ? '2026-12-02' : '2026-12-03';
      const isAnom = i % 4 === 3;
      realObs.push({
        asset_id: `CART-GT-${(i % 3) + 1}`,
        true_zone_name: isAnom ? 'Receiving' : i % 2 === 0 ? 'Storage' : 'Dispatch',
        previous_zone_name: isAnom ? 'Storage' : i % 2 === 0 ? 'Receiving' : 'Storage',
        observed_at_utc: `${day}T10:${String(i).padStart(2, '0')}:00.000Z`,
        site_name: i < 9 ? 'Site-North' : 'Site-South',
        is_anomaly: isAnom,
        true_anomaly_type: isAnom ? 'Unexpected Return' : null,
      });
    }

    const gtRealRes = await fetch(`${srv.baseUrl}/api/validation/sessions`, {
      method: 'POST',
      headers: liveHeaders,
      body: JSON.stringify({
        session_name: 'Audit Real Shift Validation',
        dataset_source: 'REAL',
        site_name: 'Site-North',
        observations: realObs,
      }),
    });
    assert.equal(gtRealRes.status, 201);

    // Run REAL evaluation grouped by day
    const realEval = await (
      await fetch(`${srv.baseUrl}/api/validation/evaluate`, {
        method: 'POST',
        headers: liveHeaders,
        body: JSON.stringify({ split_by: 'day', dataset_source: 'REAL' }),
      })
    ).json();
    assert.equal(realEval.dataset_source, 'REAL');
    assert.equal(realEval.split_strategy, 'day');
    assert.equal(realEval.metrics_sufficient, true);
    assert.ok(realEval.eval_size >= 5);
    assert.ok(realEval.accuracy !== null);
    assert.ok(realEval.precision_score !== null);
    assert.ok(realEval.recall_score !== null);
    assert.ok(realEval.f1_score !== null);
    assert.ok(realEval.baseline_accuracy !== null);
    assert.ok(realEval.ci.accuracy && realEval.ci.accuracy.low <= realEval.ci.accuracy.high);
    assert.ok(Array.isArray(realEval.risk_coverage) && realEval.risk_coverage.length > 0);

    // Create 16 SIMULATED observations in DEMO mode and evaluate with ECE >= 10 eval samples? Use 16 samples across 2 sites
    const simObs = [];
    for (let i = 0; i < 16; i += 1) {
      const site = i < 6 ? 'Sim-Bay-A' : 'Sim-Bay-B';
      const day = i < 6 ? '2026-12-04' : '2026-12-05';
      const isAnom = i % 3 === 0;
      simObs.push({
        asset_id: `SIM-CART-${(i % 4) + 1}`,
        true_zone_name: isAnom ? 'Dispatch' : 'Storage',
        previous_zone_name: isAnom ? 'Receiving' : 'Receiving',
        observed_at_utc: `${day}T14:${String(i).padStart(2, '0')}:00.000Z`,
        site_name: site,
        is_anomaly: isAnom,
        true_anomaly_type: isAnom ? 'Route Deviation' : null,
      });
    }

    const gtSimRes = await fetch(`${srv.baseUrl}/api/validation/sessions?mode=DEMO`, {
      method: 'POST',
      headers: demoHeaders,
      body: JSON.stringify({
        session_name: 'Simulated Validation Dataset',
        dataset_source: 'SIMULATED',
        site_name: 'Sim-Bay-A',
        observations: simObs,
      }),
    });
    assert.equal(gtSimRes.status, 201);

    const simEval = await (
      await fetch(`${srv.baseUrl}/api/validation/evaluate?mode=DEMO`, {
        method: 'POST',
        headers: demoHeaders,
        body: JSON.stringify({ split_by: 'site', dataset_source: 'SIMULATED' }),
      })
    ).json();
    assert.equal(simEval.dataset_source, 'SIMULATED');
    assert.equal(simEval.metrics_sufficient, true);
    assert.ok(simEval.eval_size >= 10);
    assert.ok(simEval.ece !== null, 'ECE must be computed when eval_size >= 10');
    assert.ok(simEval.reliability_bins.length > 0);

    // Verify REAL dashboard remains isolated from SIMULATED evaluations
    const livePerf = await (await fetch(`${srv.baseUrl}/api/model-performance?mode=LIVE`, { headers: liveHeaders })).json();
    assert.equal(livePerf.dataset_source, 'REAL');
    assert.equal(livePerf.latest_evaluation.dataset_source, 'REAL');
    assert.ok(livePerf.evaluation_history.every((r: { dataset_source: string }) => r.dataset_source === 'REAL'));
  } finally {
    await srv.stop();
  }
});

test('Demo 2 route records and cart tasks are mode-scoped and require operator confirmation', async () => {
  const dataDir = createTempDataDir();
  const server = await startTestServer({ DATA_DIR: dataDir });
  try {
    const token = await loginAdmin(server.baseUrl);
    const request = (path: string, mode = 'DEMO', method = 'GET', body?: object) =>
      fetch(server.baseUrl + '/api/demo2/' + path + '?mode=' + mode, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    const response = await request('intelligence');
    assert.equal(response.status, 200, await response.clone().text());
    const overview = await response.json();
    const receiving = overview.zones.find((zone: { name: string }) => zone.name === 'Receiving').id;
    const storage = overview.zones.find((zone: { name: string }) => zone.name === 'Storage').id;
    const cart = overview.assets[0].asset_id;
    assert.equal((await request('route-edge', 'DEMO', 'PUT', { from: receiving, to: storage, distance: 20, seconds: 30 })).status, 200);
    assert.equal((await request('traversal', 'DEMO', 'POST', { assetId: cart, from: receiving, to: storage, seconds: 10 })).status, 201);
    const route = await fetch(server.baseUrl + '/api/demo2/route?mode=DEMO&from=Receiving&to=Storage', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(route.status, 200);
    assert.deepEqual((await route.json()).recommended_route, ['Receiving', 'Storage']);
    const payload = { assetId: cart, target: storage, permittedZones: [receiving] };
    assert.equal((await request('tasks', 'DEMO', 'POST', payload)).status, 201);
    assert.equal((await request('tasks', 'DEMO', 'POST', payload)).status, 409);
    const assigned = (await (await request('intelligence')).json()).assets.find((item: { asset_id: string }) => item.asset_id === cart);
    assert.equal(assigned.task.target, 'Storage');
    assert.equal(assigned.speed.mps, 2);
    assert.equal((await request('tasks/' + assigned.task.id + '/complete', 'LIVE', 'POST')).status, 404);
    assert.equal((await request('tasks/' + assigned.task.id + '/complete', 'DEMO', 'POST')).status, 200);
    assert.equal((await request('tasks/' + assigned.task.id + '/complete', 'DEMO', 'POST')).status, 404);
    const live = await (await request('intelligence', 'LIVE')).json();
    assert.equal(live.mode, 'LIVE');
    assert.ok(live.assets.every((asset: { task: unknown }) => !asset.task));
  } finally {
    await server.stop();
  }
});

test('Live decision evidence validates physical counts and reports paired measured route savings', async () => {
  const dataDir = createTempDataDir();
  const server = await startTestServer({ DATA_DIR: dataDir });
  try {
    const token = await loginAdmin(server.baseUrl);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const request = (path: string, method = 'GET', body?: object) =>
      fetch(server.baseUrl + '/api/demo2/' + path, { headers, method, body: body ? JSON.stringify(body) : undefined });
    const polling = await fetch(server.baseUrl + '/api/gateway-api/config?mode=LIVE', {
      method: 'PUT', headers, body: JSON.stringify({ auto_poll_enabled: false }),
    });
    assert.equal(polling.status, 200, await polling.clone().text());
    const sqlite = new Database(path.join(dataDir, 'ble_analytics.db'));
    let receiving: number, storage: number, dispatch: number;
    try {
      const names = new Map((sqlite.prepare("SELECT id,name FROM zones WHERE data_mode='LIVE'").all() as {id: number; name: string}[])
        .map(zone => [zone.name, zone.id]));
      receiving = names.get('Receiving')!;
      storage = names.get('Storage')!;
      dispatch = names.get('Dispatch')!;
      const ts = new Date(Date.now() - 5_000).toISOString();
      sqlite.prepare("INSERT INTO assets(asset_id,name,asset_type,data_mode,created_at) VALUES('TRIAL-CART','Test Cart','Cart','LIVE',?)").run(ts);
      sqlite.prepare("INSERT INTO congestion_predictions(zone_id,occupancy_count,ts_utc,model_version,data_mode) VALUES(?,2,?,'fixture','LIVE')").run(receiving, ts);
    } finally { sqlite.close(); }
    assert.equal((await request('zone-count?mode=DEMO','POST',{zoneId: receiving, actualCount: 3})).status,400);
    const count = await request('zone-count?mode=LIVE','POST',{zoneId: receiving, actualCount: 3});
    assert.equal(count.status,201,await count.clone().text());
    assert.deepEqual(await count.json(),{ observedCount: 3, sensorCount: 2 });
    for (const [from,to,seconds] of [[receiving,storage,30],[storage,dispatch,30],[receiving,dispatch,20]]) {
      assert.equal((await request('route-edge?mode=LIVE','PUT',{from,to,distance:10,seconds})).status,200);
    }
    for (const seconds of [38,41,40]) {
      const response = await request('route-trial?mode=LIVE','POST',{assetId:'TRIAL-CART',from:'Receiving',to:'Dispatch',
        baselinePath:['Receiving','Storage','Dispatch'],recommendedPath:['Receiving','Dispatch'],baselineSeconds:60,recommendedSeconds:seconds});
      assert.equal(response.status,201,await response.clone().text());
    }
    const route = await (await request('route?mode=LIVE&from=Receiving&to=Dispatch')).json();
    assert.deepEqual(route.recommended_route,['Receiving','Dispatch']);
    assert.equal(route.measuredComparison.medianSavingsSeconds,20);
    assert.equal(route.measuredComparison.pairedTrials,3);
    const info = await (await request('intelligence?mode=LIVE')).json();
    assert.equal(info.congestion.find((row: {name: string}) => row.name === 'Receiving').liveEvidence.meanAbsoluteCountError,1);
    assert.equal(info.evaluation.compared,0);
    const demo = await (await request('intelligence?mode=DEMO')).json();
    assert.equal(demo.evaluation,null);
    assert.ok(demo.congestion.every((row: {liveEvidence: unknown}) => row.liveEvidence === null));
  } finally { await server.stop(); }
});

test('Live validation closeout enables quality reporting and strict holdouts', async () => {
 const dir = createTempDataDir();
 const server = await startTestServer({ DATA_DIR: dir });
 try {
  const token = await loginAdmin(server.baseUrl);
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const post = (path: string, body: object) => fetch(server.baseUrl + '/api/' + path, { method:'POST', headers, body:JSON.stringify(body) });
  const at = new Date(Date.now() - 60_000).toISOString();
  const later = new Date(Date.now() - 45_000).toISOString();
  const fixture = new Database(path.join(dir,'ble_analytics.db'));
  try {
    fixture.prepare("INSERT INTO assets(asset_id,name,asset_type,data_mode,created_at) VALUES('AUDIT-CART','Audit cart','Cart','LIVE',?)").run(at);
  } finally { fixture.close(); }
  const imported = await post('validation/sessions?mode=LIVE', { session_name:'Fixture', observations: [
    { asset_id:'AUDIT-CART', true_zone_name:'Storage', observed_at_utc:at, is_anomaly:false },
    { asset_id:'AUDIT-CART', true_zone_name:'Storage', observed_at_utc:later, is_anomaly:false },
  ] });
  assert.equal(imported.status,201);
  const id = (await imported.json()).session_id;
  assert.equal((await post('validation/sessions/'+id+'/close?mode=DEMO',{})).status,400);
  for (let i=0;i<2;i++) {
    const closed = await post('validation/sessions/'+id+'/close?mode=LIVE',{});
    assert.equal(closed.status,200);
    assert.equal((await closed.json()).ended_at_utc,later);
  }
  const result = await (await fetch(server.baseUrl+'/api/validation/live-quality?mode=LIVE',{headers})).json();
  assert.equal(result.closedSessions,1);
  assert.equal(result.labelledRows,2);
  assert.deepEqual(result.zoneConfusion,[{actual:'Storage',predicted:'Unobserved',count:2}]);
  const evaluation = await (await post('validation/evaluate?mode=LIVE',{split_by:'session'})).json();
  assert.equal(evaluation.eval_size,0);
  const decision = await (await fetch(server.baseUrl+'/api/v1/live/assets/AUDIT-CART/decisions?mode=LIVE',{headers})).json();
  assert.equal(decision.schema_version,'1.0');
  assert.equal(decision.asset_id,'AUDIT-CART');
  assert.equal(decision.eta_seconds,null);
  assert.deepEqual(decision.zone_probs,{});
 } finally { await server.stop(); }
});
