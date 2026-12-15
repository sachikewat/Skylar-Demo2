import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';

const ROOT_DIR = process.cwd();
const STRONG_JWT_SECRET = 'f3c9d1a7e84b20c65913a4d8e7b2c50f8192a3b4c5d6e7f8091a2b3c4d5e6f70';
const STRONG_CRED_SECRET = '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b';
const STRONG_INGEST_KEY = 'ingest_live_key_9f8e7d6c5b4a3210fedcba9876543210';

const tempDirs: string[] = [];
const activeProcs: ChildProcess[] = [];

function createTempDataDir(prefix = 'ble-sec-test-'): string {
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

function encryptAesGcmCompat(plaintext: string, credSecret: string): string {
  const iv = crypto.randomBytes(12);
  const key = crypto.createHash('sha256').update(credSecret).digest();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function runExpectStartupFailure(envOverrides: Record<string, string | undefined>): Promise<{
  code: number | null;
  output: string;
}> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      DOTENV_CONFIG_PATH: path.join(envOverrides.DATA_DIR ?? createTempDataDir(), 'test.env'),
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

    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });

    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: -1, output: `${output}\n[Timed out waiting for startup failure]` });
    }, 8000);

    child.on('exit', (code) => {
      clearTimeout(timeout);
      resolve({ code, output });
    });
  });
}

async function startTestServer(envOverrides: Record<string, string | undefined>) {
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    DOTENV_CONFIG_PATH: path.join(envOverrides.DATA_DIR ?? createTempDataDir(), 'test.env'),
    PORT: String(port),
    JWT_SECRET: STRONG_JWT_SECRET,
    CREDENTIALS_SECRET: STRONG_CRED_SECRET,
    LIVE_INGEST_API_KEY: STRONG_INGEST_KEY,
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
  const wsBaseUrl = `ws://127.0.0.1:${port}`;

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
          wsBaseUrl,
          getLogs: () => logs,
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

function connectWsExpectReject(url: string, headers?: Record<string, string>): Promise<{ rejected: boolean; statusCode?: number; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(url, { headers });

    const done = (result: { rejected: boolean; statusCode?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      resolve(result);
    };

    ws.on('open', () => done({ rejected: false }));
    ws.on('unexpected-response', (_req, res) => {
      done({ rejected: true, statusCode: res.statusCode });
    });
    ws.on('error', (err) => {
      done({ rejected: true, error: err.message });
    });
    setTimeout(() => done({ rejected: true, error: 'timeout' }), 4000);
  });
}

function connectWsAndFirstMessage(url: string, headers?: Record<string, string>): Promise<{ ws: WebSocket; firstMessage: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out connecting to ${url}`));
    }, 5000);

    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`Unexpected HTTP status ${res.statusCode} connecting to ${url}`));
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('message', (data) => {
      clearTimeout(timer);
      try {
        resolve({ ws, firstMessage: JSON.parse(data.toString()) as Record<string, unknown> });
      } catch (err) {
        ws.terminate();
        reject(err);
      }
    });
  });
}

function sendWsJsonAndWait(ws: WebSocket, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS response')), 5000);
    ws.once('message', (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    ws.send(JSON.stringify(payload));
  });
}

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

test('1. Production startup fails cleanly when JWT_SECRET, CREDENTIALS_SECRET, or weak/placeholder secrets are configured', async () => {
  const dataDir1 = createTempDataDir();
  const missingJwt = await runExpectStartupFailure({
    PORT: String(await getFreePort()),
    DATA_DIR: dataDir1,
    JWT_SECRET: undefined,
    CREDENTIALS_SECRET: STRONG_CRED_SECRET,
  });
  assert.notEqual(missingJwt.code, 0);
  assert.match(missingJwt.output, /JWT_SECRET/i);

  const dataDir2 = createTempDataDir();
  const missingCred = await runExpectStartupFailure({
    PORT: String(await getFreePort()),
    DATA_DIR: dataDir2,
    JWT_SECRET: STRONG_JWT_SECRET,
    CREDENTIALS_SECRET: undefined,
  });
  assert.notEqual(missingCred.code, 0);
  assert.match(missingCred.output, /CREDENTIALS_SECRET/i);

  const dataDir3 = createTempDataDir();
  const placeholderJwt = await runExpectStartupFailure({
    PORT: String(await getFreePort()),
    DATA_DIR: dataDir3,
    JWT_SECRET: 'change-me-in-production-ble-analytics-jwt-key',
    CREDENTIALS_SECRET: STRONG_CRED_SECRET,
  });
  assert.notEqual(placeholderJwt.code, 0);
  assert.match(placeholderJwt.output, /Insecure placeholder|JWT_SECRET/i);

  const dataDir4 = createTempDataDir();
  const lowEntropyCred = await runExpectStartupFailure({
    PORT: String(await getFreePort()),
    DATA_DIR: dataDir4,
    JWT_SECRET: STRONG_JWT_SECRET,
    CREDENTIALS_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  });
  assert.notEqual(lowEntropyCred.code, 0);
  assert.match(lowEntropyCred.output, /entropy|CREDENTIALS_SECRET/i);

  // Cloud Run managed deployment (K_SERVICE set, no user-supplied secrets) boots with generated 256-bit runtime secrets
  const dataDirCloudRun = createTempDataDir();
  const cloudRunSrv = await startTestServer({
    DATA_DIR: dataDirCloudRun,
    K_SERVICE: 'ais-pre-cloudrun-test',
    JWT_SECRET: undefined,
    CREDENTIALS_SECRET: undefined,
  });
  try {
    const health = await fetch(`${cloudRunSrv.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(fs.existsSync(path.join(dataDirCloudRun, '.runtime_secrets.json')), true);
  } finally {
    await cloudRunSrv.stop();
  }

  // Even under K_SERVICE, an explicitly configured weak secret must still fail startup
  const dataDirCloudRunWeak = createTempDataDir();
  const cloudRunWeak = await runExpectStartupFailure({
    PORT: String(await getFreePort()),
    DATA_DIR: dataDirCloudRunWeak,
    K_SERVICE: 'ais-pre-cloudrun-test',
    JWT_SECRET: 'changeme',
    CREDENTIALS_SECRET: undefined,
  });
  assert.notEqual(cloudRunWeak.code, 0);

  // Render managed deployment (RENDER=true without manual env secrets) boots with persisted 256-bit runtime secrets
  const dataDirRender = createTempDataDir();
  const renderSrv = await startTestServer({
    DATA_DIR: dataDirRender,
    RENDER: 'true',
    JWT_SECRET: undefined,
    CREDENTIALS_SECRET: undefined,
  });
  try {
    const health = await fetch(`${renderSrv.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(fs.existsSync(path.join(dataDirRender, '.runtime_secrets.json')), true);
  } finally {
    await renderSrv.stop();
  }
});

test('2. Legacy default-password accounts are disabled, changed-password accounts stay active, and bootstrap admin respects safety rules', async () => {
  const dataDir = createTempDataDir();
  const dbPath = path.join(dataDir, 'ble_analytics.db');

  // Step 2a: Pre-seed a realistic existing DB containing legacy default-password accounts,
  // a changed-password user, existing encrypted gateway credentials, and existing records.
  const preDb = new Database(dbPath);
  preDb.exec(`
    CREATE TABLE roles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL, permissions_json TEXT NOT NULL);
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL, password_hash TEXT NOT NULL, role_id INTEGER NOT NULL REFERENCES roles(id), is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_login_at TEXT);
    CREATE TABLE zones (id INTEGER PRIMARY KEY AUTOINCREMENT, zone_code TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', zone_type TEXT NOT NULL DEFAULT 'Other', expected_dwell_sec INTEGER NOT NULL DEFAULT 180, max_dwell_sec INTEGER NOT NULL DEFAULT 360, status TEXT NOT NULL DEFAULT 'Active', layout_x REAL NOT NULL DEFAULT 10, layout_y REAL NOT NULL DEFAULT 10, layout_w REAL NOT NULL DEFAULT 28, layout_h REAL NOT NULL DEFAULT 80, data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')), created_at TEXT NOT NULL, UNIQUE(zone_code, data_mode));
    CREATE TABLE gateways (id INTEGER PRIMARY KEY AUTOINCREMENT, gateway_id TEXT NOT NULL, name TEXT NOT NULL, ip_address TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'MQTT', port INTEGER NOT NULL DEFAULT 1883, auth_type TEXT NOT NULL DEFAULT 'none', auth_credentials_enc TEXT NOT NULL DEFAULT '', mqtt_broker TEXT, mqtt_topic TEXT, http_endpoint TEXT, timeout_ms INTEGER NOT NULL DEFAULT 5000, refresh_interval_ms INTEGER NOT NULL DEFAULT 2000, heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000, assigned_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL, status TEXT NOT NULL DEFAULT 'Offline', last_heartbeat_utc TEXT, last_data_utc TEXT, obs_per_min REAL NOT NULL DEFAULT 0, firmware_version TEXT, layout_x REAL NOT NULL DEFAULT 20, layout_y REAL NOT NULL DEFAULT 20, connection_error TEXT, data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')), created_at TEXT NOT NULL, UNIQUE(gateway_id, data_mode));
  `);
  const now = new Date().toISOString();
  preDb
    .prepare('INSERT INTO roles (name, description, permissions_json) VALUES (?, ?, ?)')
    .run('Administrator', 'Admin role', JSON.stringify(['read:all', 'write:users']));
  preDb
    .prepare('INSERT INTO roles (name, description, permissions_json) VALUES (?, ?, ?)')
    .run('Operator', 'Operator role', JSON.stringify(['read:all']));

  preDb
    .prepare('INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)')
    .run('admin', 'admin@example.com', 'Legacy Admin', bcrypt.hashSync('admin123', 8), now);
  preDb
    .prepare('INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at) VALUES (?, ?, ?, ?, 2, 1, ?)')
    .run('operator_custom', 'custom@example.com', 'Custom Operator', bcrypt.hashSync('CustomStrongPass!2026', 8), now);

  preDb
    .prepare("INSERT INTO zones (zone_code, name, zone_type, data_mode, created_at) VALUES ('ZONE-PRE', 'Preexisting Zone', 'Receiving', 'LIVE', ?)")
    .run(now);
  const preEnc = encryptAesGcmCompat('gw-secret-token-xyz', STRONG_CRED_SECRET);
  preDb
    .prepare(
      "INSERT INTO gateways (gateway_id, name, ip_address, protocol, auth_type, auth_credentials_enc, assigned_zone_id, status, data_mode, created_at) VALUES ('GW-PRE-01', 'Preexisting Gateway', '10.0.0.21', 'HTTP', 'api_key', ?, 1, 'Online', 'LIVE', ?)"
    )
    .run(preEnc, now);
  preDb.close();

  // Step 2b: Start server with a weak bootstrap password first -> bootstrap must NOT create a weak admin,
  // legacy admin/admin123 must be disabled, and operator_custom must stay active.
  const srv1 = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'secadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'secadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'admin123',
  });
  try {
    const legacyLogin = await fetch(`${srv1.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(legacyLogin.status, 401);

    const rejectedBootstrapLogin = await fetch(`${srv1.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secadmin', password: 'admin123' }),
    });
    assert.equal(rejectedBootstrapLogin.status, 401);

    const customLogin = await fetch(`${srv1.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'operator_custom', password: 'CustomStrongPass!2026' }),
    });
    assert.equal(customLogin.status, 200);
    const customBody = (await customLogin.json()) as { token: string; user: { username: string } };
    assert.equal(customBody.user.username, 'operator_custom');
    assert.ok(customBody.token.length > 20);
  } finally {
    await srv1.stop();
  }

  // Step 2c: Restart with valid BOOTSTRAP_ADMIN_* -> creates secadmin once
  const srv2 = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'secadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'secadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'SecAdmin!2026Strong',
    BOOTSTRAP_ADMIN_FULL_NAME: 'Security Admin',
  });
  try {
    const secAdminLogin = await fetch(`${srv2.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secadmin', password: 'SecAdmin!2026Strong' }),
    });
    assert.equal(secAdminLogin.status, 200);

    const badPass = await fetch(`${srv2.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secadmin', password: 'WrongPassword123' }),
    });
    assert.equal(badPass.status, 401);
  } finally {
    await srv2.stop();
  }

  // Step 2d: Restart again with DIFFERENT BOOTSTRAP_ADMIN_* -> existing active admin must NOT be overwritten
  const srv3 = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'secondadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'secondadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'AnotherStrongPass!2026',
  });
  try {
    const originalStillWorks = await fetch(`${srv3.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secadmin', password: 'SecAdmin!2026Strong' }),
    });
    assert.equal(originalStillWorks.status, 200);

    const secondNotCreated = await fetch(`${srv3.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secondadmin', password: 'AnotherStrongPass!2026' }),
    });
    assert.equal(secondNotCreated.status, 401);
  } finally {
    await srv3.stop();
  }

  // Verify database integrity, preserved pre-existing encrypted gateway & rows, and disabled legacy admin
  const verifyDb = new Database(dbPath, { readonly: true });
  const integrity = verifyDb.prepare('PRAGMA integrity_check').get() as Record<string, string>;
  assert.equal(Object.values(integrity)[0], 'ok');
  const fkErrors = verifyDb.prepare('PRAGMA foreign_key_check').all();
  assert.equal(fkErrors.length, 0);

  const adminRow = verifyDb.prepare("SELECT is_active FROM users WHERE username = 'admin'").get() as { is_active: number };
  assert.equal(adminRow.is_active, 0);

  const gwRow = verifyDb
    .prepare("SELECT auth_credentials_enc FROM gateways WHERE gateway_id = 'GW-PRE-01' AND data_mode = 'LIVE'")
    .get() as { auth_credentials_enc: string };
  assert.equal(gwRow.auth_credentials_enc, preEnc);
  verifyDb.close();
});

test('3. Dashboard WebSocket (/ws) authentication, token validation, and path validation', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'wsadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'wsadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'WsAdmin!2026Strong',
  });

  try {
    // Login to get active admin JWT
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'wsadmin', password: 'WsAdmin!2026Strong' }),
    });
    assert.equal(loginRes.status, 200);
    const { token, user } = (await loginRes.json()) as { token: string; user: { id: number; username: string; role_name: string; permissions: string[] } };

    // Missing token
    const missingToken = await connectWsExpectReject(`${srv.wsBaseUrl}/ws`);
    assert.equal(missingToken.rejected, true);
    assert.equal(missingToken.statusCode, 401);

    // Invalid token
    const invalidToken = await connectWsExpectReject(`${srv.wsBaseUrl}/ws?token=invalid.jwt.token`);
    assert.equal(invalidToken.rejected, true);
    assert.equal(invalidToken.statusCode, 401);

    // Expired token signed with real secret
    const expiredJwt = jwt.sign(
      { userId: user.id, username: user.username, roleName: 'Administrator', permissions: ['read:all'] },
      STRONG_JWT_SECRET,
      { expiresIn: -10 }
    );
    const expiredRes = await connectWsExpectReject(`${srv.wsBaseUrl}/ws?token=${encodeURIComponent(expiredJwt)}`);
    assert.equal(expiredRes.rejected, true);
    assert.equal(expiredRes.statusCode, 401);

    // Inactive user token
    const inactiveJwt = jwt.sign(
      { userId: 999999, username: 'ghost', roleName: 'Viewer', permissions: ['read:all'] },
      STRONG_JWT_SECRET,
      { expiresIn: '1h' }
    );
    const inactiveRes = await connectWsExpectReject(`${srv.wsBaseUrl}/ws?token=${encodeURIComponent(inactiveJwt)}`);
    assert.equal(inactiveRes.rejected, true);
    assert.equal(inactiveRes.statusCode, 401);

    // Unknown/malformed WS path
    const unknownPath = await connectWsExpectReject(`${srv.wsBaseUrl}/ws-unknown?token=${encodeURIComponent(token)}`);
    assert.equal(unknownPath.rejected, true);
    assert.equal(unknownPath.statusCode, 404);

    // Valid token accepted and receives connection:ready
    const { ws, firstMessage } = await connectWsAndFirstMessage(`${srv.wsBaseUrl}/ws?token=${encodeURIComponent(token)}`);
    assert.equal(firstMessage.type, 'connection:ready');
    ws.close();
  } finally {
    await srv.stop();
  }
});

test('4. Live hardware ingestion (/api/live/* and /ws/ingest) enforces API key, gateway registration, credential match, identity consistency, and persistence across restarts', async () => {
  const dataDir = createTempDataDir();
  const srv1 = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'gwadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'gwadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'GwAdmin!2026Strong',
  });

  let adminToken = '';
  const sampleTs = new Date().toISOString();

  try {
    // Login & register a LIVE gateway + an authenticated LIVE gateway
    const loginRes = await fetch(`${srv1.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'gwadmin', password: 'GwAdmin!2026Strong' }),
    });
    assert.equal(loginRes.status, 200);
    adminToken = ((await loginRes.json()) as { token: string }).token;

    const regRes = await fetch(`${srv1.baseUrl}/api/gateways?mode=LIVE`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        gateway_id: '4CA38FACA720',
        name: 'Dock Gateway A',
        ip_address: '10.10.1.50',
        protocol: 'HTTP',
        auth_type: 'api_key',
        credentials: 'gw-device-secret-4CA3',
      }),
    });
    assert.equal(regRes.status, 201);

    const payloadValid = {
      beacon_id: 'TAG-BLE-1001',
      gateway_id: '4CA38FACA720',
      ts_utc: sampleTs,
      rssi_dbm: -59,
      battery: 92,
      accel_x: 0.05,
      accel_y: -0.12,
      accel_z: 9.81,
    };

    // 4a. Missing API key -> 401
    const noKey = await fetch(`${srv1.baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadValid),
    });
    assert.equal(noKey.status, 401);

    // 4b. Invalid API key -> 401
    const badKey = await fetch(`${srv1.baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong-key' },
      body: JSON.stringify(payloadValid),
    });
    assert.equal(badKey.status, 401);

    // 4c. Unknown / unregistered gateway -> 403
    const unknownGw = await fetch(`${srv1.baseUrl}/api/live/gao/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': STRONG_INGEST_KEY },
      body: JSON.stringify({ ...payloadValid, gateway_id: 'UNREGISTERED99' }),
    });
    assert.equal(unknownGw.status, 403);

    // 4d. Conflicting gateway identity between URL path and payload -> 400
    const conflictGw = await fetch(`${srv1.baseUrl}/api/live/gao/ingest/4CA38FACA720`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': STRONG_INGEST_KEY,
        'x-gateway-api-key': 'gw-device-secret-4CA3',
      },
      body: JSON.stringify({ ...payloadValid, gateway_id: 'SPOOFED00001' }),
    });
    assert.equal(conflictGw.status, 400);

    // 4e. Wrong per-gateway credential -> 401
    const badGwCred = await fetch(`${srv1.baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': STRONG_INGEST_KEY,
        'x-gateway-api-key': 'wrong-device-secret',
      },
      body: JSON.stringify(payloadValid),
    });
    assert.equal(badGwCred.status, 401);

    // 4f. Valid registered gateway + valid global API key + valid gateway credential -> 202
    const validHttp = await fetch(`${srv1.baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': STRONG_INGEST_KEY,
        'x-gateway-api-key': 'gw-device-secret-4CA3',
      },
      body: JSON.stringify(payloadValid),
    });
    assert.equal(validHttp.status, 202);
    const httpBody = (await validHttp.json()) as { accepted: number; gateway_ids: string[] };
    assert.equal(httpBody.accepted, 1);
    assert.deepEqual(httpBody.gateway_ids, ['4CA38FACA720']);

    // 4g. /ws/ingest missing/invalid API key rejected
    const wsNoKey = await connectWsExpectReject(`${srv1.wsBaseUrl}/ws/ingest`);
    assert.equal(wsNoKey.rejected, true);
    assert.equal(wsNoKey.statusCode, 401);

    const wsUnknownGw = await connectWsExpectReject(`${srv1.wsBaseUrl}/ws/ingest?gateway_id=NOPE999`, {
      'x-api-key': STRONG_INGEST_KEY,
    });
    assert.equal(wsUnknownGw.rejected, true);
    assert.equal(wsUnknownGw.statusCode, 403);

    // 4h. /ws/ingest valid API key + registered gateway rejects conflicting payload gateway_id and accepts matching payload
    const { ws, firstMessage } = await connectWsAndFirstMessage(
      `${srv1.wsBaseUrl}/ws/ingest?gateway_id=4CA38FACA720`,
      {
        'x-api-key': STRONG_INGEST_KEY,
        'x-gateway-api-key': 'gw-device-secret-4CA3',
      }
    );
    assert.equal(firstMessage.status, 'connected');

    const conflictWsResp = await sendWsJsonAndWait(ws, {
      beacon_id: 'TAG-BLE-1002',
      gateway_id: 'OTHERGW00001',
      ts_utc: new Date(Date.now() + 1000).toISOString(),
      rssi_dbm: -64,
    });
    assert.equal(conflictWsResp.status, 'error');

    const validWsResp = await sendWsJsonAndWait(ws, {
      beacon_id: 'TAG-BLE-1002',
      gateway_id: '4CA38FACA720',
      ts_utc: new Date(Date.now() + 2000).toISOString(),
      rssi_dbm: -61,
      battery: 88,
      accel_x: 0.1,
      accel_y: 0.2,
      accel_z: 9.79,
    });
    assert.equal(validWsResp.status, 'ok');
    ws.close();
  } finally {
    await srv1.stop();
  }

  // Restart server against same DATA_DIR and verify both live_http_ingest & live_ws_ingest observations survived
  const srv2 = await startTestServer({ DATA_DIR: dataDir });
  try {
    const health = await fetch(`${srv2.baseUrl}/api/health`);
    assert.equal(health.status, 200);

    const dbCheck = new Database(path.join(dataDir, 'ble_analytics.db'), { readonly: true });
    const rows = dbCheck
      .prepare("SELECT beacon_id, gateway_id, rssi_dbm, battery, source_endpoint FROM raw_ble_observations WHERE data_mode = 'LIVE' ORDER BY id ASC")
      .all() as Array<{ beacon_id: string; gateway_id: string; rssi_dbm: number; battery: number; source_endpoint: string }>;
    dbCheck.close();

    assert.equal(rows.length, 2);
    assert.equal(rows[0].beacon_id, 'TAG-BLE-1001');
    assert.equal(rows[0].gateway_id, '4CA38FACA720');
    assert.equal(rows[0].rssi_dbm, -59);
    assert.equal(rows[0].battery, 92);
    assert.equal(rows[0].source_endpoint, 'live_http_ingest');

    assert.equal(rows[1].beacon_id, 'TAG-BLE-1002');
    assert.equal(rows[1].gateway_id, '4CA38FACA720');
    assert.equal(rows[1].rssi_dbm, -61);
    assert.equal(rows[1].battery, 88);
    assert.equal(rows[1].source_endpoint, 'live_ws_ingest');

    // Confirm protected API route still requires auth
    const unauthedOverview = await fetch(`${srv2.baseUrl}/api/overview`);
    assert.equal(unauthedOverview.status, 401);
  } finally {
    await srv2.stop();
  }
});

test('5. Existing records across assets, beacons, observations, anomalies, movement_history, encrypted credentials, and production SPA serving are preserved', async () => {
  const dataDir = createTempDataDir();
  const dbPath = path.join(dataDir, 'ble_analytics.db');

  // First boot initializes full 21-table schema cleanly
  const srvInit = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'preserveadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'preserve@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'PreserveAdmin!2026',
  });
  await srvInit.stop();

  // Seed realistic pre-existing records + AES-256-GCM encrypted gateway credential
  const seedDb = new Database(dbPath);
  const now = new Date().toISOString();
  const zoneRow = seedDb.prepare("SELECT id FROM zones WHERE data_mode = 'LIVE' LIMIT 1").get() as { id: number };
  const gwEnc = encryptAesGcmCompat('legacy-gateway-secret-99', STRONG_CRED_SECRET);
  seedDb
    .prepare(
      "INSERT INTO gateways (gateway_id, name, ip_address, protocol, auth_type, auth_credentials_enc, assigned_zone_id, status, data_mode, created_at) VALUES ('GW-PRESERVE-1', 'Preserved GW', '10.0.0.88', 'HTTP', 'bearer', ?, ?, 'Online', 'LIVE', ?)"
    )
    .run(gwEnc, zoneRow.id, now);
  seedDb
    .prepare(
      "INSERT INTO beacons (beacon_id, device_model, battery_level, last_rssi, last_seen_utc, status, data_mode, created_at) VALUES ('BCN-PRESERVE-1', 'BLE-IMU-Tag v2', 85, -60, ?, 'Active', 'LIVE', ?)"
    )
    .run(now, now);
  seedDb
    .prepare(
      "INSERT INTO assets (asset_id, name, asset_type, beacon_id, current_zone_id, workflow_status, data_mode, created_at) VALUES ('AST-PRESERVE-1', 'Preserved Cart 1', 'Cart', 'BCN-PRESERVE-1', ?, 'Active', 'LIVE', ?)"
    )
    .run(zoneRow.id, now);
  seedDb
    .prepare(
      "INSERT INTO raw_ble_observations (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, battery, payload_json, source_endpoint, data_mode) VALUES ('BCN-PRESERVE-1', 'GW-PRESERVE-1', ?, ?, -60, 85, '{}', 'ble_latest', 'LIVE')"
    )
    .run(now, now);
  seedDb
    .prepare(
      "INSERT INTO anomalies (anomaly_uid, asset_id, anomaly_type, category, detection_ts_utc, expected_route_json, actual_route_json, anomaly_score, markov_score, rules_score, severity, status, model_version, explanation, supporting_obs_json, recommended_action, data_mode) VALUES ('ANOM-PRESERVE-1', 'AST-PRESERVE-1', 'Extended Dwell', 'Dwell', ?, '[\"Receiving\"]', '[\"Receiving\"]', 68.5, 40.0, 68.5, 'Medium', 'Open', 'rules-v1.0', 'dwell exceeded', '[]', 'Inspect', 'LIVE')"
    )
    .run(now);
  seedDb
    .prepare(
      "INSERT INTO movement_history (asset_id, from_zone_id, to_zone_id, transition_ts_utc, dwell_in_prev_sec, confidence, is_expected, data_mode) VALUES ('AST-PRESERVE-1', NULL, ?, ?, 120, 0.92, 1, 'LIVE')"
    )
    .run(zoneRow.id, now);
  seedDb.close();

  // Restart server and verify all pre-existing records and encrypted credential work
  const srvAfter = await startTestServer({ DATA_DIR: dataDir });
  try {
    const health = await fetch(`${srvAfter.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    // If dist/index.html has been built, verify SPA root returns 200 HTML
    if (fs.existsSync(path.join(ROOT_DIR, 'dist', 'index.html'))) {
      const spaRes = await fetch(`${srvAfter.baseUrl}/`);
      assert.equal(spaRes.status, 200);
      const html = await spaRes.text();
      assert.match(html, /<!doctype html/i);
    }

    // Verify encrypted gateway credential stored before restart still authenticates live ingestion
    const ingestRes = await fetch(`${srvAfter.baseUrl}/api/live/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': STRONG_INGEST_KEY,
        Authorization: 'Bearer legacy-gateway-secret-99',
      },
      body: JSON.stringify({
        beacon_id: 'BCN-PRESERVE-1',
        gateway_id: 'GW-PRESERVE-1',
        ts_utc: new Date(Date.now() + 3000).toISOString(),
        rssi_dbm: -57,
      }),
    });
    assert.equal(ingestRes.status, 202);
  } finally {
    await srvAfter.stop();
  }

  const checkDb = new Database(dbPath, { readonly: true });
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM assets WHERE asset_id = 'AST-PRESERVE-1'").get() as { c: number }).c, 1);
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM beacons WHERE beacon_id = 'BCN-PRESERVE-1'").get() as { c: number }).c, 1);
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM gateways WHERE gateway_id = 'GW-PRESERVE-1'").get() as { c: number }).c, 1);
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM anomalies WHERE anomaly_uid = 'ANOM-PRESERVE-1'").get() as { c: number }).c, 1);
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM movement_history WHERE asset_id = 'AST-PRESERVE-1'").get() as { c: number }).c, 1);
  assert.equal((checkDb.prepare("SELECT COUNT(*) as c FROM raw_ble_observations WHERE beacon_id = 'BCN-PRESERVE-1'").get() as { c: number }).c, 2);
  checkDb.close();
});

test('6. One-time initial administrator setup works only when zero active users exist, blocks default passwords, and locks afterward', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({ DATA_DIR: dataDir });

  try {
    const statusBefore = await fetch(`${srv.baseUrl}/api/auth/setup-status`);
    assert.equal(statusBefore.status, 200);
    assert.deepEqual(await statusBefore.json(), { setupRequired: true });

    const rejectDefault = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'siteadmin',
        email: 'siteadmin@example.com',
        password: 'admin123',
      }),
    });
    assert.equal(rejectDefault.status, 400);

    const rejectShort = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'siteadmin',
        email: 'siteadmin@example.com',
        password: 'short',
      }),
    });
    assert.equal(rejectShort.status, 400);

    const setupOk = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'siteadmin',
        email: 'siteadmin@example.com',
        full_name: 'Site Administrator',
        password: 'SiteAdmin!2026Strong',
      }),
    });
    assert.equal(setupOk.status, 201);
    const setupBody = (await setupOk.json()) as { token: string; user: { username: string; role_name: string } };
    assert.equal(setupBody.user.username, 'siteadmin');
    assert.equal(setupBody.user.role_name, 'Administrator');
    assert.ok(setupBody.token.length > 20);

    const statusAfter = await fetch(`${srv.baseUrl}/api/auth/setup-status`);
    assert.equal(statusAfter.status, 200);
    assert.deepEqual(await statusAfter.json(), { setupRequired: false });

    const lockOut = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'attacker',
        email: 'attacker@example.com',
        password: 'Attacker!2026Strong',
      }),
    });
    assert.equal(lockOut.status, 403);
  } finally {
    await srv.stop();
  }
});

test('7. Self-service Sign Up (/api/auth/register) validates password rules, blocks duplicates, and enforces Viewer least-privilege role', async () => {
  const dataDir = createTempDataDir();
  const srv = await startTestServer({
    DATA_DIR: dataDir,
    BOOTSTRAP_ADMIN_USERNAME: 'bootadmin',
    BOOTSTRAP_ADMIN_EMAIL: 'bootadmin@example.com',
    BOOTSTRAP_ADMIN_PASSWORD: 'BootAdmin!2026Strong',
  });

  try {
    const rejectDefault = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'newuser',
        email: 'newuser@example.com',
        password: 'admin123',
      }),
    });
    assert.equal(rejectDefault.status, 400);

    // Attempt to self-assign Administrator role -> must still receive Viewer role only
    const regOk = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'newuser',
        email: 'newuser@example.com',
        full_name: 'New User',
        password: 'NewUser!2026Strong',
        role_id: 1,
        role_name: 'Administrator',
      }),
    });
    assert.equal(regOk.status, 201);
    const regBody = (await regOk.json()) as { token: string; user: { username: string; role_name: string } };
    assert.equal(regBody.user.username, 'newuser');
    assert.equal(regBody.user.role_name, 'Viewer');

    // Duplicate registration rejected
    const dupRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'newuser',
        email: 'newuser@example.com',
        password: 'AnotherStrong!2026',
      }),
    });
    assert.equal(dupRes.status, 409);

    // Registered user cannot access admin-only user creation endpoint
    const privCheck = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regBody.token}`,
      },
      body: JSON.stringify({ username: 'x', email: 'x@example.com', password: 'StrongPassword!123', role_id: 1 }),
    });
    assert.equal(privCheck.status, 403);

    // Registered user can log in normally (24h when rememberMe=false, 30d when rememberMe=true)
    const loginShortRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'newuser', password: 'NewUser!2026Strong', rememberMe: false }),
    });
    assert.equal(loginShortRes.status, 200);
    const loginShortBody = (await loginShortRes.json()) as { token: string };
    const decodedShort = jwt.decode(loginShortBody.token) as { iat: number; exp: number; rememberMe?: boolean };
    assert.equal(decodedShort.exp - decodedShort.iat, 24 * 60 * 60);

    const loginRememberRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'newuser', password: 'NewUser!2026Strong', rememberMe: true }),
    });
    assert.equal(loginRememberRes.status, 200);
    const loginRememberBody = (await loginRememberRes.json()) as { token: string };
    const decodedRemember = jwt.decode(loginRememberBody.token) as { iat: number; exp: number; rememberMe?: boolean };
    assert.equal(decodedRemember.exp - decodedRemember.iat, 30 * 24 * 60 * 60);
    assert.equal(decodedRemember.rememberMe, true);

    // Session refresh preserves rememberMe 30d sliding expiry
    const sessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, {
      headers: { Authorization: `Bearer ${loginRememberBody.token}` },
    });
    assert.equal(sessionRes.status, 200);
    const sessionBody = (await sessionRes.json()) as { token: string; user: { username: string } };
    assert.equal(sessionBody.user.username, 'newuser');
    const decodedSession = jwt.decode(sessionBody.token) as { iat: number; exp: number; rememberMe?: boolean };
    assert.equal(decodedSession.exp - decodedSession.iat, 30 * 24 * 60 * 60);
    assert.equal(decodedSession.rememberMe, true);
  } finally {
    await srv.stop();
  }
});





