import { liveRouteTrials } from './liveDecisionEvidence.ts';
import { liveAssetDecisionContract, liveValidationQuality } from './liveValidationQuality.ts';
import { getDemo2Intelligence } from './demo2Intelligence.ts';
import { computeRouteRecommendation } from './p1Engine.ts';
import { countCompletedCycles, learnZoneFlow } from './forecastHistory.ts';
import express, { type Request, type Response, type NextFunction } from 'express';
import {
  bumpDbMutationEpoch,
  db,
  getGatewayZonesMap,
  syncGatewayZones,
  addIgnoredGatewayId,
  removeIgnoredGatewayId,
  purgeLiveGatewayData,
  getLatestLiveTagIds,
  getLatestLiveTagSnapshots,
  getLatestLiveTelemetrySummary,
  getIgnoredGatewayIds,
  isGatewayIgnored,
  isKnownDefaultPassword,
} from './db.ts';
import { hashPassword, verifyPassword, signToken, verifyToken, encryptCredential, type JwtPayload } from './crypto.ts';
import {
  processObservation,
  recordRejectedPacket,
  touchLiveGatewayHeartbeat,
  updateCongestionSnapshot,
  recomputeAllEtaPredictions,
  getSetting,
  getBatteryThresholds,
  logGatewayEvent,
  normalizeSeverity,
  normalizeAlertSeverity,
} from './analytics.ts';
import { getMarkovModelSummary, initializeMarkovModel, rebuildMarkovFromHistory } from './markov.ts';
import { getOnboardingStatus, getSystemStatusSummary } from './statusService.ts';
import {
  createGroundTruthSession,
  getModelPerformanceDashboard,
  runModelEvaluation,
  type SplitStrategy,
} from './validation.ts';
import { demoSimulator } from './simulator.ts';
import { normalizeGaoIngestion, normalizeHardwareId } from './gaoAdapter.ts';
import { authorizeLiveGatewayIngest, extractIngestCredentialsFromExpress } from './ingestAuth.ts';
import { liveManager } from './liveManager.ts';
import { gatewayApiService, type GatewayApiEndpointKey } from './gatewayApiService.ts';
import { realtimeHub } from './realtime.ts';
import { OPERATOR_ZONE_CONFIDENCE_FLOOR, WORKFLOW_ANOMALY_DEFAULT_SCORE } from '../lib/telemetryThresholds.ts';
import { defaultPresentation, presentationKey, readPresentation } from '../lib/presentation.ts';
import type { DataMode } from '../types/index.ts';

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(keyPrefix: string, maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      return res.status(429).json({ error: 'Rate limit exceeded. Slow down gateway polling or transmission rate.' });
    }
    return next();
  };
}

interface AuthedRequest extends Request {
  user?: JwtPayload;
}

function getDataMode(req: Request): DataMode {
  const q = typeof req.query.mode === 'string' ? req.query.mode.toUpperCase() : '';
  const h = typeof req.headers['x-data-mode'] === 'string' ? req.headers['x-data-mode'].toUpperCase() : '';
  return q === 'DEMO' || h === 'DEMO' ? 'DEMO' : 'LIVE';
}

function logAudit(params: {
  user?: JwtPayload;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  details?: unknown;
  ip?: string;
  dataMode: DataMode;
}) {
  db.prepare(
    `INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details_json, ip_address, data_mode, created_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.user?.userId ?? null,
    params.user?.username ?? 'system',
    params.action,
    params.resourceType,
    params.resourceId ?? null,
    params.details ? JSON.stringify(params.details) : null,
    params.ip ?? null,
    params.dataMode,
    new Date().toISOString()
  );
}

function authMiddleware(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const decoded = verifyToken(header.slice(7));
    if (decoded) {
      const activeUser = db
        .prepare('SELECT id FROM users WHERE id = ? AND is_active = 1')
        .get(decoded.userId) as { id: number } | undefined;
      if (activeUser) {
        req.user = decoded;
        return next();
      }
    }
  }
  return res.status(401).json({ error: 'Authentication required' });
}

function requirePermission(perm: string) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!req.user.permissions.includes(perm) && req.user.roleName !== 'Administrator') {
      return res.status(403).json({ error: `Insufficient permissions (${perm} required for role ${req.user.roleName})` });
    }
    return next();
  };
}

export function createApiRouter() {
  const router = express.Router();

  // ---------------- AUTH & SESSION ----------------
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  router.get('/auth/session', (req: AuthedRequest, res: Response) => {
    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      const token = header.slice(7);
      const decoded = verifyToken(token);
      if (decoded) {
        const userRow = db
          .prepare(
            `SELECT u.id, u.username, u.email, u.full_name, u.role_id, u.is_active, u.created_at, u.last_login_at, r.name as role_name, r.permissions_json
             FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.is_active = 1`
          )
          .get(decoded.userId) as Record<string, unknown> | undefined;
        if (userRow) {
          const { permissions_json: _pj, ...safeUser } = userRow;
          const permissions = JSON.parse(String(_pj)) as string[];
          const refreshedToken = signToken(
            {
              userId: Number(userRow.id),
              username: String(userRow.username),
              roleName: String(userRow.role_name),
              permissions,
            },
            Boolean(decoded.rememberMe)
          );
          return res.json({
            user: { ...safeUser, permissions, is_active: Boolean(userRow.is_active) },
            token: refreshedToken,
          });
        }
      }
    }
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    const clientIp = req.ip || 'unknown';
    const nowMs = Date.now();
    const limiter = loginAttempts.get(clientIp);
    if (limiter && limiter.resetAt > nowMs && limiter.count >= 15) {
      return res.status(429).json({ error: 'Too many login attempts. Please wait a few minutes and try again.' });
    }

    const { username, password, rememberMe } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    const row = db
      .prepare(
        `SELECT u.*, r.name as role_name, r.permissions_json
         FROM users u JOIN roles r ON r.id = u.role_id
         WHERE (LOWER(u.username) = LOWER(?) OR LOWER(u.email) = LOWER(?)) AND u.is_active = 1`
      )
      .get(String(username).trim(), String(username).trim()) as Record<string, unknown> | undefined;

    if (!row || !verifyPassword(String(password), String(row.password_hash))) {
      const current = limiter && limiter.resetAt > nowMs ? limiter : { count: 0, resetAt: nowMs + 5 * 60 * 1000 };
      current.count += 1;
      loginAttempts.set(clientIp, current);
      return res.status(401).json({ error: 'Invalid credentials or inactive account' });
    }

    loginAttempts.delete(clientIp);
    const now = new Date().toISOString();
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now, row.id);
    const permissions = JSON.parse(String(row.permissions_json)) as string[];
    const token = signToken(
      {
        userId: Number(row.id),
        username: String(row.username),
        roleName: String(row.role_name),
        permissions,
      },
      Boolean(rememberMe)
    );

    logAudit({
      user: {
        userId: Number(row.id),
        username: String(row.username),
        roleName: String(row.role_name),
        permissions,
      },
      action: 'LOGIN',
      resourceType: 'session',
      resourceId: String(row.username),
      ip: req.ip,
      dataMode: getDataMode(req),
    });

    const { password_hash: _ph, permissions_json: _pj, ...safeUser } = row;
    return res.json({
      user: { ...safeUser, permissions, is_active: Boolean(row.is_active) },
      token,
    });
  });

  router.get('/auth/setup-status', (_req: Request, res: Response) => {
    const activeCount = (db.prepare('SELECT COUNT(*) as c FROM users WHERE is_active = 1').get() as { c: number }).c;
    return res.json({ setupRequired: activeCount === 0 });
  });

  router.post('/auth/setup', rateLimit('auth-setup', 15, 60_000), (req: Request, res: Response) => {
    const activeCount = (db.prepare('SELECT COUNT(*) as c FROM users WHERE is_active = 1').get() as { c: number }).c;
    if (activeCount > 0) {
      return res.status(403).json({ error: 'Initial administrator setup is already completed. Please sign in.' });
    }

    const body = req.body || {};
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const fullName = typeof body.full_name === 'string' && body.full_name.trim() ? body.full_name.trim() : 'System Administrator';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !/^[a-zA-Z0-9_.-]{3,64}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-64 characters (letters, numbers, ., _, -).' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    if (isKnownDefaultPassword(password)) {
      return res.status(400).json({ error: 'Known default passwords (e.g. admin123) are not allowed. Choose a unique password.' });
    }

    const existingAccount = db
      .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1')
      .get(username, email) as { id: number } | undefined;
    if (existingAccount) {
      return res.status(409).json({
        error: 'That username or email belongs to an existing/deactivated account. Choose a different username and email.',
      });
    }

    const adminRole = db.prepare("SELECT id, name, permissions_json FROM roles WHERE name = 'Administrator' LIMIT 1").get() as
      | { id: number; name: string; permissions_json: string }
      | undefined;
    if (!adminRole) {
      return res.status(500).json({ error: 'Administrator role is missing from database.' });
    }

    const now = new Date().toISOString();
    const insertRes = db
      .prepare(
        'INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
      )
      .run(username, email, fullName, hashPassword(password), adminRole.id, now, now);

    const userId = Number(insertRes.lastInsertRowid);
    const permissions = JSON.parse(adminRole.permissions_json) as string[];
    const token = signToken(
      {
        userId,
        username,
        roleName: adminRole.name,
        permissions,
      },
      body.rememberMe !== false
    );

    logAudit({
      user: { userId, username, roleName: adminRole.name, permissions },
      action: 'SETUP_ADMIN',
      resourceType: 'session',
      resourceId: username,
      ip: req.ip,
      dataMode: 'LIVE',
    });

    return res.status(201).json({
      user: {
        id: userId,
        username,
        email,
        full_name: fullName,
        role_id: adminRole.id,
        role_name: adminRole.name,
        permissions,
        is_active: true,
        created_at: now,
        last_login_at: now,
      },
      token,
    });
  });

  router.post('/auth/register', rateLimit('auth-register', 10, 60_000), (req: Request, res: Response) => {
    const body = req.body || {};
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const fullName = typeof body.full_name === 'string' && body.full_name.trim() ? body.full_name.trim() : username;
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !/^[a-zA-Z0-9_.-]{3,64}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-64 characters (letters, numbers, ., _, -).' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    if (isKnownDefaultPassword(password)) {
      return res.status(400).json({ error: 'Known default passwords (e.g. admin123) are not allowed. Choose a unique password.' });
    }

    const existingAccount = db
      .prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1')
      .get(username, email) as { id: number } | undefined;
    if (existingAccount) {
      return res.status(409).json({
        error: 'An account with this username or email already exists.',
      });
    }

    // Self-registration always assigns least-privilege Viewer role (never honors client-supplied role)
    const viewerRole = db.prepare("SELECT id, name, permissions_json FROM roles WHERE name = 'Viewer' LIMIT 1").get() as
      | { id: number; name: string; permissions_json: string }
      | undefined;
    if (!viewerRole) {
      return res.status(500).json({ error: 'Viewer role is missing from database.' });
    }

    const now = new Date().toISOString();
    const insertRes = db
      .prepare(
        'INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
      )
      .run(username, email, fullName, hashPassword(password), viewerRole.id, now, now);

    const userId = Number(insertRes.lastInsertRowid);
    const permissions = JSON.parse(viewerRole.permissions_json) as string[];
    const token = signToken(
      {
        userId,
        username,
        roleName: viewerRole.name,
        permissions,
      },
      body.rememberMe !== false
    );

    logAudit({
      user: { userId, username, roleName: viewerRole.name, permissions },
      action: 'REGISTER',
      resourceType: 'session',
      resourceId: username,
      ip: req.ip,
      dataMode: 'LIVE',
    });

    return res.status(201).json({
      user: {
        id: userId,
        username,
        email,
        full_name: fullName,
        role_id: viewerRole.id,
        role_name: viewerRole.name,
        permissions,
        is_active: true,
        created_at: now,
        last_login_at: now,
      },
      token,
    });
  });

  // ---------------- LIVE HARDWARE & GAO BLE GATEWAY INGESTION ----------------
  const ingestLivePayload = async (req: Request, res: Response, forcedGatewayId?: string) => {
    const queryGw = typeof req.query.gateway_id === 'string' ? req.query.gateway_id : undefined;
    const candidateGw = forcedGatewayId || queryGw;
    const creds = extractIngestCredentialsFromExpress(req);
    const authCheck = authorizeLiveGatewayIngest({
      routeGatewayId: forcedGatewayId,
      queryGatewayId: queryGw,
      rawBody: req.body,
      creds,
      requireGatewayIdentity: true,
    });

    if (!authCheck.ok) {
      recordRejectedPacket({
        gatewayId: candidateGw,
        reason: authCheck.error || 'Unauthorized ingestion request',
        dataMode: 'LIVE',
      });
      return res.status(authCheck.status).json({ error: authCheck.error || 'Unauthorized' });
    }

    try {
      const batch = normalizeGaoIngestion(req.body, {
        defaultGatewayId: authCheck.primaryGatewayId || candidateGw,
      });

      if (batch.observations.length === 0 && !batch.isHeartbeat) {
        const errMsg =
          'No valid BLE observations found. Expected beacon_id/mac, gateway_id/gateway_mac/gmac, and numeric rssi (-120..20 dBm).';
        recordRejectedPacket({
          gatewayId: authCheck.primaryGatewayId || candidateGw || batch.gatewayIds[0],
          reason: errMsg,
          rawSnippet: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
          dataMode: 'LIVE',
        });
        return res.status(400).json({ error: errMsg });
      }

      const heartbeatGateways: string[] = [];
      if (batch.isHeartbeat && batch.observations.length === 0) {
        for (const gwId of batch.gatewayIds) {
          heartbeatGateways.push(touchLiveGatewayHeartbeat(gwId));
        }
      }

      const results = [];
      for (const item of batch.observations) {
        const result = await processObservation(
          {
            ...item,
            source_endpoint: item.source_endpoint || 'live_http_ingest',
          },
          'LIVE'
        );
        results.push(result);
      }

      return res.status(202).json({
        accepted: results.length,
        heartbeats: heartbeatGateways.length,
        gateway_ids: batch.gatewayIds,
        data_mode: 'LIVE',
        adapter: 'gao-ble',
        results,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Invalid observation payload';
      recordRejectedPacket({
        gatewayId: authCheck.primaryGatewayId || candidateGw,
        reason: errMsg,
        rawSnippet: typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
        dataMode: 'LIVE',
      });
      return res.status(400).json({ error: errMsg });
    }
  };

  const liveRateLimiter = rateLimit('live-ingest', 240, 10_000);
  router.post('/live/ingest', liveRateLimiter, (req: Request, res: Response) => ingestLivePayload(req, res));
  router.post('/live/gao/ingest', liveRateLimiter, (req: Request, res: Response) => ingestLivePayload(req, res));
  router.post('/live/gao/ingest/:gatewayId', liveRateLimiter, (req: Request, res: Response) =>
    ingestLivePayload(req, res, req.params.gatewayId)
  );
  router.all('/live/gao/heartbeat/:gatewayId', liveRateLimiter, (req: Request, res: Response) => {
    const queryGw = typeof req.query.gateway_id === 'string' ? req.query.gateway_id : undefined;
    const authCheck = authorizeLiveGatewayIngest({
      routeGatewayId: req.params.gatewayId,
      queryGatewayId: queryGw,
      rawBody: req.body,
      creds: extractIngestCredentialsFromExpress(req),
      requireGatewayIdentity: true,
    });
    if (!authCheck.ok) {
      recordRejectedPacket({
        gatewayId: req.params.gatewayId,
        reason: authCheck.error || 'Unauthorized heartbeat',
        dataMode: 'LIVE',
      });
      return res.status(authCheck.status).json({ error: authCheck.error || 'Unauthorized' });
    }
    const gwId = touchLiveGatewayHeartbeat(authCheck.primaryGatewayId || req.params.gatewayId);
    return res.json({ ok: true, gateway_id: gwId, status: 'ONLINE', ts: new Date().toISOString() });
  });

  // All remaining API routes require valid session token
  router.use(authMiddleware);

  router.get('/demo2/intelligence', (req, res) => {
    res.json(getDemo2Intelligence(getDataMode(req), Number(req.query.targetZone)));
  });

  router.get('/demo2/route', (req, res) => {
    const dataMode = getDataMode(req);
    const from = String(req.query.from ?? '');
    const to = String(req.query.to ?? '');
    if (!from || !to || from === to) return res.status(400).json({ error: 'Select two different zones.' });
    const zones = db.prepare("SELECT name FROM zones WHERE data_mode = ? AND status = 'Active' AND name IN (?, ?)").all(dataMode, from, to);
    if (zones.length !== 2) return res.status(400).json({ error: 'Select two active zones in this mode.' });
    const result = computeRouteRecommendation({ fromZoneName: from, toZoneName: to, dataMode });
    res.json({ ...result, ...(dataMode === 'LIVE' ? {
      measuredComparison: liveRouteTrials(from, to, result.baseline_route, result.recommended_route),
    } : {}) });
  });

  router.put('/demo2/route-edge', requirePermission('write:zones'), (req: AuthedRequest, res) => {
    const mode = getDataMode(req);
    const { from, to, distance, seconds } = req.body ?? {};
    if (![from, to, seconds].every(Number.isSafeInteger) || from === to ||
        !Number.isFinite(distance) || distance <= 0 || distance > 100000 || seconds <= 0 || seconds > 86400) {
      return res.status(400).json({ error: 'Enter two different zones, a measured distance in metres, and a positive travel time in seconds.' });
    }
    if (db.prepare("SELECT id FROM zones WHERE data_mode = ? AND status = 'Active' AND id IN (?, ?)").all(mode, from, to).length !== 2) {
      return res.status(400).json({ error: 'Both zones must be active in this mode.' });
    }
    db.prepare(`INSERT INTO route_edges (from_zone_id, to_zone_id, data_mode, distance_m, expected_travel_sec)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (from_zone_id, to_zone_id, data_mode)
      DO UPDATE SET distance_m = excluded.distance_m, expected_travel_sec = excluded.expected_travel_sec`)
      .run(from, to, mode, distance, seconds);
    logAudit({ user: req.user, action: 'UPSERT_DEMO2_ROUTE', resourceType: 'zone_route', details: { from, to, distance, seconds }, dataMode: mode });
    res.json({ saved: true });
  });

  router.post('/demo2/traversal', requirePermission('write:assets'), (req: AuthedRequest, res) => {
    const mode = getDataMode(req);
    const { assetId, from, to, seconds } = req.body ?? {};
    if (typeof assetId !== 'string' || ![from, to, seconds].every(Number.isSafeInteger) || from === to || seconds <= 0 || seconds > 86400) {
      return res.status(400).json({ error: 'Select a cart, a route segment and enter the observed traversal time in seconds.' });
    }
    if (!db.prepare('SELECT id FROM assets WHERE asset_id = ? AND data_mode = ?').get(assetId, mode) ||
        !db.prepare('SELECT id FROM route_edges WHERE from_zone_id = ? AND to_zone_id = ? AND data_mode = ?').get(from, to, mode)) {
      return res.status(400).json({ error: 'The selected cart and configured route segment must exist in this mode.' });
    }
    db.prepare(`INSERT INTO route_travel_time_history (asset_id, from_zone_id, to_zone_id, data_mode, travel_sec, recorded_at_utc)
      VALUES (?, ?, ?, ?, ?, ?)`).run(assetId, from, to, mode, seconds, new Date().toISOString());
    logAudit({ user: req.user, action: 'RECORD_DEMO2_TRAVERSAL', resourceType: 'asset', resourceId: assetId, details: { from, to, seconds }, dataMode: mode });
    res.status(201).json({ saved: true });
  });

  router.post('/demo2/zone-count', requirePermission('write:assets'), (req: AuthedRequest, res) => {
    if (getDataMode(req) !== 'LIVE') return res.status(400).json({ error: 'Record physical counts in Live Mode.' });
    const { zoneId, actualCount } = req.body ?? {};
    if (!Number.isSafeInteger(zoneId) || !Number.isSafeInteger(actualCount) || actualCount < 0 || actualCount > 100000) {
      return res.status(400).json({ error: 'Select a zone and enter the physical cart count.' });
    }
    const now = Date.now();
    const snapshot = db.prepare(`SELECT c.occupancy_count,c.ts_utc FROM congestion_predictions c
      JOIN zones z ON z.id=c.zone_id AND z.data_mode=c.data_mode
      WHERE c.zone_id=? AND c.data_mode='LIVE' AND c.ts_utc BETWEEN ? AND ?
      ORDER BY c.ts_utc DESC,c.id DESC LIMIT 1`)
      .get(zoneId,new Date(now - 60_000).toISOString(),new Date(now).toISOString()) as { occupancy_count: number; ts_utc: string } | undefined;
    if (!snapshot) {
      return res.status(409).json({ error: 'A real zone snapshot from the last minute is required to compare counts.' });
    }
    db.prepare(`INSERT INTO live_zone_count_checks
      (zone_id,observed_at_utc,observed_count,sensor_count,sensor_snapshot_at_utc,operator) VALUES (?,?,?,?,?,?)`)
      .run(zoneId,new Date(now).toISOString(),actualCount,snapshot.occupancy_count,snapshot.ts_utc,req.user?.username ?? '');
    return res.status(201).json({ observedCount: actualCount, sensorCount: snapshot.occupancy_count });
  });

  router.post('/demo2/route-trial', requirePermission('write:assets'), (req: AuthedRequest, res) => {
    if (getDataMode(req) !== 'LIVE') return res.status(400).json({ error: 'Record physical route trials in Live Mode.' });
    const { assetId, from, to, baselinePath, recommendedPath, baselineSeconds, recommendedSeconds } = req.body ?? {};
    const validPath = (path: unknown) => Array.isArray(path) && path.length >= 2 && path.length <= 32 &&
      path.every(zone => typeof zone === 'string' && zone.length <= 160) && path[0] === from && path.at(-1) === to;
    if (typeof assetId !== 'string' || typeof from !== 'string' || typeof to !== 'string' || from === to ||
        !validPath(baselinePath) || !validPath(recommendedPath) || JSON.stringify(baselinePath) === JSON.stringify(recommendedPath) ||
        ![baselineSeconds,recommendedSeconds].every(value => Number.isSafeInteger(value) && value > 0 && value <= 86400)) {
      return res.status(400).json({ error: 'Record two different routes with the same endpoints and their measured travel times.' });
    }
    if (!db.prepare("SELECT 1 FROM assets WHERE asset_id=? AND data_mode='LIVE'").get(assetId)) {
      return res.status(404).json({ error: 'Live cart not found.' });
    }
    const graph = computeRouteRecommendation({ fromZoneName: from, toZoneName: to, dataMode: 'LIVE' });
    const configured = (path: string[]) => path.slice(1).every((zone, index) =>
      graph.edges.some(edge => edge.from_name === path[index] && edge.to_name === zone && edge.feasible));
    if (!configured(baselinePath) || !configured(recommendedPath)) {
      return res.status(400).json({ error: 'Every measured segment must be configured and active in Live Mode.' });
    }
    db.prepare(`INSERT INTO live_route_trials
      (asset_id,origin_name,destination_name,baseline_path_json,recommended_path_json,baseline_seconds,recommended_seconds,observed_at_utc,operator)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(assetId,from,to,JSON.stringify(baselinePath),JSON.stringify(recommendedPath),
        baselineSeconds,recommendedSeconds,new Date().toISOString(),req.user?.username ?? '');
    return res.status(201).json({ saved: true });
  });

  router.post('/demo2/tasks', requirePermission('write:assets'), (req: AuthedRequest, res) => {
    const mode = getDataMode(req);
    const { assetId, target, permittedZones } = req.body ?? {};
    if (typeof assetId !== 'string' || !Number.isSafeInteger(target) || !Array.isArray(permittedZones) ||
        permittedZones.length > 100 || !permittedZones.every(Number.isSafeInteger)) {
      return res.status(400).json({ error: 'Select a cart, destination and permitted zones.' });
    }
    const asset = db.prepare('SELECT current_zone_id FROM assets WHERE asset_id = ? AND data_mode = ?').get(assetId, mode) as { current_zone_id: number | null } | undefined;
    if (!asset) return res.status(404).json({ error: 'Cart not found in this mode.' });
    const activeZones = new Set((db.prepare("SELECT id FROM zones WHERE data_mode = ? AND status = 'Active'").all(mode) as { id: number }[]).map(row => row.id));
    const allowed = new Set<number>([target, ...permittedZones]);
    if (asset.current_zone_id && activeZones.has(asset.current_zone_id)) allowed.add(asset.current_zone_id);
    if ([...allowed].some(zone => !activeZones.has(zone))) {
      return res.status(400).json({ error: 'Destination and permitted zones must be active in this mode.' });
    }
    const assigned = db.transaction(() => {
      const task = db.prepare(`INSERT INTO demo2_tasks (asset_id, target_zone_id, data_mode, started_at, operator)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`).get(assetId, target, mode, new Date().toISOString(), req.user?.username ?? '') as { id: number } | undefined;
      if (!task) return false;
      const insert = db.prepare('INSERT INTO demo2_task_zones (task_id, zone_id) VALUES (?, ?)');
      for (const zone of allowed) insert.run(task.id, zone);
      logAudit({ user: req.user, action: 'ASSIGN_DEMO2_TASK', resourceType: 'asset', resourceId: assetId, details: { target, permittedZones: [...allowed] }, dataMode: mode });
      return true;
    })();
    if (!assigned) return res.status(409).json({ error: 'The cart already has an active task.' });
    res.status(201).json({ saved: true });
  });

  router.post('/demo2/tasks/:id/complete', requirePermission('write:assets'), (req: AuthedRequest, res) => {
    const mode = getDataMode(req);
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid task.' });
    const completed = db.transaction(() => {
      const result = db.prepare('UPDATE demo2_tasks SET completed_at = ? WHERE id = ? AND data_mode = ? AND completed_at IS NULL')
        .run(new Date().toISOString(), id, mode);
      if (result.changes) logAudit({ user: req.user, action: 'COMPLETE_DEMO2_TASK', resourceType: 'task', resourceId: String(id), dataMode: mode });
      return result.changes;
    })();
    if (!completed) return res.status(404).json({ error: 'Active task not found in this mode.' });
    res.json({ saved: true });
  });



  // ---------------- OVERVIEW DASHBOARD ----------------
  router.get('/overview', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const zones = db.prepare('SELECT * FROM zones WHERE data_mode = ? ORDER BY zone_code ASC').all(mode) as Array<Record<string, unknown>>;
    const assets = db
      .prepare(
        `SELECT a.*, z.name as current_zone_name, z.zone_code as current_zone_code, pz.name as previous_zone_name
         FROM assets a
         LEFT JOIN zones z ON z.id = a.current_zone_id
         LEFT JOIN zones pz ON pz.id = a.previous_zone_id
         WHERE a.data_mode = ?`
      )
      .all(mode) as Array<Record<string, unknown>>;
    const rawGateways = db
      .prepare('SELECT g.* FROM gateways g WHERE g.data_mode = ?')
      .all(mode) as Array<Record<string, unknown>>;
    const gwZonesMap = getGatewayZonesMap(mode);
    const gateways: Array<Record<string, unknown>> = rawGateways.map(({ auth_credentials_enc, ...rest }) => {
      const mapped = gwZonesMap.get(String(rest.gateway_id)) || [];
      return {
        ...(rest as Record<string, unknown>),
        assigned_zone_id: mapped[0]?.zone_id ?? (rest.assigned_zone_id as number | null) ?? null,
        assigned_zone_ids: mapped.map((m) => m.zone_id),
        assigned_zone_name: mapped.length > 0 ? mapped.map((m) => m.zone_name).join(', ') : null,
        assigned_zone_names: mapped.map((m) => m.zone_name),
        assigned_zone_code: mapped.length > 0 ? mapped.map((m) => m.zone_code).join(', ') : null,
        assigned_zone_codes: mapped.map((m) => m.zone_code),
        has_credentials: Boolean(auth_credentials_enc),
      };
    });
    const latestSummary = mode === 'LIVE' ? getLatestLiveTelemetrySummary('LIVE') : null;
    const latestTagIds = latestSummary ? latestSummary.tagIds : null;
    const allBeacons = db.prepare('SELECT * FROM beacons WHERE data_mode = ?').all(mode) as Array<Record<string, unknown>>;
    const beacons =
      latestTagIds && latestTagIds.size > 0
        ? allBeacons.filter((b) => latestTagIds.has(String(b.beacon_id)))
        : allBeacons;
    const openAnomaliesCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM anomalies WHERE data_mode = ? AND status IN ('Open', 'Acknowledged', 'Under Investigation')")
        .get(mode) as { c: number }
    ).c;
    const openAnomalies = db
      .prepare(
        `SELECT an.*, z.name as current_zone_name FROM anomalies an
         LEFT JOIN zones z ON z.id = an.current_zone_id
         WHERE an.data_mode = ? AND an.status IN ('Open', 'Acknowledged', 'Under Investigation')
         ORDER BY an.detection_ts_utc DESC LIMIT 25`
      )
      .all(mode) as Array<Record<string, unknown>>;
    const etas = db
      .prepare(
        `SELECT e.*, z.name as current_zone_name FROM eta_predictions e
         LEFT JOIN zones z ON z.id = e.current_zone_id
         WHERE e.data_mode = ?`
      )
      .all(mode) as Array<Record<string, unknown>>;
    const alerts = db
      .prepare("SELECT * FROM alerts WHERE data_mode = ? AND status != 'Resolved' ORDER BY created_at_utc DESC LIMIT 12")
      .all(mode);
    const recentEvents = db
      .prepare(
        `SELECT n.*, z.name as estimated_zone_name, pz.name as previous_zone_name
         FROM normalized_events n
         LEFT JOIN zones z ON z.id = n.estimated_zone_id
         LEFT JOIN zones pz ON pz.id = n.previous_zone_id
         WHERE n.data_mode = ?
         ORDER BY n.ts_utc DESC LIMIT 15`
      )
      .all(mode);

    const activeAssets = assets.filter((a) => a.last_seen_utc !== null);
    const assetsByZone = new Map<unknown, typeof assets>();
    for (const asset of assets) {
      const list = assetsByZone.get(asset.current_zone_id);
      if (list) list.push(asset);
      else assetsByZone.set(asset.current_zone_id, [asset]);
    }
    const zoneCounts = Object.fromEntries(zones.map((z) => [String(z.name), assetsByZone.get(z.id)?.length ?? 0]));

    const avgDwellSec =
      assets.length > 0
        ? Math.round(
            assets.reduce((acc, a) => {
              const entered = a.zone_entered_at_utc ? new Date(String(a.zone_entered_at_utc)).getTime() : 0;
              return acc + (entered > 0 ? Math.max(0, (Date.now() - entered) / 1000) : 0);
            }, 0) / assets.length
          )
        : 0;

    // Calculate historical dwell for all zones in one database round trip.
    const historicalDwell = db.prepare(
      `SELECT from_zone_id, AVG(dwell_in_prev_sec) as avg_d,
              COUNT(*) as sample_size, MIN(transition_ts_utc) as min_ts, MAX(transition_ts_utc) as max_ts
       FROM movement_history
       WHERE data_mode = ? AND dwell_in_prev_sec > 0 GROUP BY from_zone_id`
    ).all(mode) as Array<{ from_zone_id: number | null; avg_d: number; sample_size: number; min_ts: string; max_ts: string }>;
    const dwellAverageByZone = new Map(historicalDwell.map((row) => [row.from_zone_id, row.avg_d]));
    const dwellRowStats: { sample_size: number; min_ts: string | null; max_ts: string | null } = {
      sample_size: 0, min_ts: null, max_ts: null,
    };
    for (const row of historicalDwell) {
      dwellRowStats.sample_size += Number(row.sample_size);
      if (!dwellRowStats.min_ts || row.min_ts < dwellRowStats.min_ts) dwellRowStats.min_ts = row.min_ts;
      if (!dwellRowStats.max_ts || row.max_ts > dwellRowStats.max_ts) dwellRowStats.max_ts = row.max_ts;
    }
    const dwellByZone = zones.map((z) => {
      const currInZone = assetsByZone.get(z.id) ?? [];
      const currAvg =
        currInZone.length > 0
          ? currInZone.reduce((s, a) => {
              const t = a.zone_entered_at_utc ? (Date.now() - new Date(String(a.zone_entered_at_utc)).getTime()) / 1000 : 0;
              return s + Math.max(0, t);
            }, 0) / currInZone.length
          : 0;
      return {
        zone: String(z.name),
        avgDwellSec: Math.round(dwellAverageByZone.get(Number(z.id)) ?? currAvg),
        expectedDwellSec: Number(z.expected_dwell_sec),
        assetCount: currInZone.length,
      };
    });

    // Anomalies by category
    const allAnoms = db
      .prepare('SELECT anomaly_type, COUNT(*) as count FROM anomalies WHERE data_mode = ? GROUP BY anomaly_type')
      .all(mode) as Array<{ anomaly_type: string; count: number }>;

    // Movement timeline buckets (last 12 intervals)
    const moves = db
      .prepare(
        `SELECT m.*, fz.name as from_zone_name, tz.name as to_zone_name
         FROM movement_history m
         LEFT JOIN zones fz ON fz.id = m.from_zone_id
         LEFT JOIN zones tz ON tz.id = m.to_zone_id
         WHERE m.data_mode = ?
         ORDER BY m.transition_ts_utc DESC LIMIT 30`
      )
      .all(mode);

    const ignoredGateways = new Set(mode === 'LIVE' ? getIgnoredGatewayIds() : []);
    let rawRecentObs: Array<Record<string, unknown>> = [];
    if (mode === 'LIVE' && latestSummary?.gatewayId && latestTagIds && latestTagIds.size > 0 && !isGatewayIgnored(latestSummary.gatewayId, ignoredGateways)) {
      const sampleTags = Array.from(latestTagIds).slice(0, 60);
      const valuesList = sampleTags.map(() => '(CAST(? AS TEXT))').join(', ');
      rawRecentObs = db
        .prepare(
          `WITH snapshot_tags(beacon_id) AS (VALUES ${valuesList})
           SELECT r.id, r.beacon_id, r.gateway_id, r.ts_utc, r.raw_timestamp, r.rssi_dbm, r.battery, r.temp_c, r.tag_type, r.source_endpoint, r.is_test_packet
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
           ORDER BY r.ts_utc DESC`
        )
        .all(...sampleTags, latestSummary.gatewayId) as Array<Record<string, unknown>>;
    } else {
      rawRecentObs = db
        .prepare(
          `SELECT r.id, r.beacon_id, r.gateway_id, r.ts_utc, r.raw_timestamp, r.rssi_dbm, r.battery, r.temp_c, r.tag_type, r.source_endpoint, r.is_test_packet
           FROM telemetry_ble_observations r
           WHERE r.data_mode = ? AND r.is_duplicate = 0
           ORDER BY r.ts_utc DESC, r.id DESC
           LIMIT 100`
        )
        .all(mode) as Array<Record<string, unknown>>;
    }

    const seenRecentBeacons = new Set<string>();
    const recentObservations = rawRecentObs
      .filter((o) => {
        if (isGatewayIgnored(String(o.gateway_id), ignoredGateways)) return false;
        if (latestSummary?.gatewayId && String(o.gateway_id) !== latestSummary.gatewayId) return false;
        if (latestTagIds && latestTagIds.size > 0 && !latestTagIds.has(String(o.beacon_id))) return false;
        const bId = String(o.beacon_id);
        if (seenRecentBeacons.has(bId)) return false;
        seenRecentBeacons.add(bId);
        return true;
      })
      .slice(0, 12);

    const activeGatewaysCount = gateways.filter((g) => String(g.status).toUpperCase() === 'ONLINE').length;
    const offlineGatewaysCount = gateways.length - activeGatewaysCount;
    const lastPacketAtUtc =
      latestSummary?.receivedAtUtc || (recentObservations.length > 0 ? String(recentObservations[0].ts_utc) : null);

    const kpis = {
      totalAssets: assets.length,
      activeAssets: activeAssets.length,
      inReceiving: zoneCounts['Receiving'] ?? 0,
      inStorage: zoneCounts['Storage'] ?? 0,
      inDispatch: zoneCounts['Dispatch'] ?? 0,
      activeGateways: activeGatewaysCount,
      offlineGateways: offlineGatewaysCount,
      totalGateways: gateways.length,
      activeBeacons: beacons.filter((b) => b.status === 'Active' || b.status === 'Low Battery').length,
      totalBeacons: beacons.length,
      latestGatewayId: latestSummary?.gatewayId ?? null,
      latestRawDmacCount: latestSummary?.rawDmacCount ?? beacons.length,
      latestUniqueDmacCount: latestSummary?.uniqueDmacCount ?? beacons.length,
      openAnomalies: openAnomaliesCount,
      delayedAssets: etas.filter((e) => !e.is_data_insufficient && (e.delay_risk === 'High' || (e.sla_status !== 'On Track' && e.sla_status !== 'Data Insufficient'))).length,
      avgDwellSec,
      lastPacketAtUtc,
    };

    const workflowStats = {
      completed: assets.filter((a) => a.current_zone_name === 'Dispatch').length,
      inProgress: assets.filter((a) => a.current_zone_name === 'Receiving' || a.current_zone_name === 'Storage').length,
      delayed: etas.filter((e) => !e.is_data_insufficient && e.delay_risk === 'High').length,
      anomalous: assets.filter((a) => a.anomaly_status === 'Anomaly' || a.anomaly_status === 'Critical').length,
    };

    const systemStatus = getSystemStatusSummary(mode);
    const onboarding = getOnboardingStatus(mode, systemStatus);
    const markovSummary = initializeMarkovModel(mode);
    const observationCount = systemStatus.observation_count;
    const minObsTsRow =
      observationCount > 0
        ? (db
            .prepare(
              `SELECT ts_utc FROM telemetry_ble_observations
               WHERE data_mode = ? AND is_duplicate = 0
               ORDER BY ts_utc ASC LIMIT 1`
            )
            .get(mode) as { ts_utc: string } | undefined)
        : undefined;
    const maxObsTsRow =
      observationCount > 0
        ? (db
            .prepare(
              `SELECT ts_utc FROM telemetry_ble_observations
               WHERE data_mode = ? AND is_duplicate = 0
               ORDER BY ts_utc DESC LIMIT 1`
            )
            .get(mode) as { ts_utc: string } | undefined)
        : undefined;
    const obsWindow = {
      sample_size: observationCount,
      min_ts: minObsTsRow?.ts_utc ?? null,
      max_ts: maxObsTsRow?.ts_utc ?? null,
    };

    const calculatedAtUtc = new Date().toISOString();
    const dataSource = mode === 'DEMO' ? 'SIMULATED' : 'REAL';

    // Exact server-computed provenance metadata from the actual rows used
    const activeDwellAssets = assets.filter((a) => a.current_zone_id !== null && a.zone_entered_at_utc !== null);
    const dwellSampleSize = dwellRowStats.sample_size > 0 ? dwellRowStats.sample_size : activeDwellAssets.length;
    const dwellWindowStart =
      dwellRowStats.min_ts ||
      (activeDwellAssets.length > 0
        ? activeDwellAssets
            .map((a) => String(a.zone_entered_at_utc))
            .sort()[0] || null
        : null);
    const dwellWindowEnd = dwellRowStats.max_ts || (activeDwellAssets.length > 0 ? calculatedAtUtc : null);

    const recentEventsTyped = recentEvents as Array<Record<string, unknown>>;
    const assetUncertaintyByAssetId = new Map<string, { uncertainty_reason: string | null; confidence_category: string | null }>();
    for (const a of assets) {
      assetUncertaintyByAssetId.set(String(a.asset_id), {
        uncertainty_reason: typeof a.uncertainty_reason === 'string' && a.uncertainty_reason.trim() ? a.uncertainty_reason.trim() : null,
        confidence_category: typeof a.confidence_category === 'string' ? a.confidence_category : null,
      });
    }
    const enrichedRecentActivity = recentEventsTyped.map((ev) => {
      const conf = Number(ev.zone_confidence ?? 0);
      const assetMeta = ev.asset_id ? assetUncertaintyByAssetId.get(String(ev.asset_id)) : undefined;
      const confCat =
        conf >= 0.75 ? 'High' : conf >= 0.45 ? 'Medium' : 'Needs Check';
      // Only attach an uncertainty explanation when backed by recorded evidence
      let evidenceUncertainty: string | null = null;
      if (conf < 0.75) {
        if (assetMeta?.uncertainty_reason) {
          evidenceUncertainty = assetMeta.uncertainty_reason;
        } else if (!ev.estimated_zone_id) {
          evidenceUncertainty = 'Gateway is not mapped to a warehouse zone.';
        } else if (conf < 0.45) {
          evidenceUncertainty = `Zone probability score (${Math.round(conf * 100)}%) is below the high-confidence threshold.`;
        }
      }
      return {
        ...ev,
        confidence_category: confCat,
        uncertainty_reason: evidenceUncertainty,
      };
    });

    const eventTimestamps = recentEventsTyped
      .map((e) => String(e.ts_utc || ''))
      .filter(Boolean)
      .sort();
    const totalAnomaliesCount = (
      db.prepare('SELECT COUNT(*) as c FROM anomalies WHERE data_mode = ?').get(mode) as { c: number }
    ).c;
    const resolvedAnomaliesCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM anomalies WHERE data_mode = ? AND status IN ('Resolved', 'Dismissed')")
        .get(mode) as { c: number }
    ).c;
    const assetsNeedingCheck = assets
      .filter((a) => {
        const conf = Number(a.zone_confidence ?? 0);
        return a.last_seen_utc !== null && (conf < 0.45 || a.confidence_category === 'Needs Check' || a.anomaly_status !== 'Normal');
      })
      .slice(0, 8)
      .map((a) => ({
        asset_id: String(a.asset_id),
        name: String(a.name),
        current_zone_name: a.current_zone_name ? String(a.current_zone_name) : 'Unobserved',
        zone_confidence: Number(a.zone_confidence ?? 0),
        confidence_category: String(a.confidence_category || (Number(a.zone_confidence ?? 0) >= 0.75 ? 'High' : Number(a.zone_confidence ?? 0) >= 0.45 ? 'Medium' : 'Needs Check')),
        uncertainty_reason: typeof a.uncertainty_reason === 'string' ? a.uncertainty_reason : null,
        anomaly_status: String(a.anomaly_status || 'Normal'),
        last_seen_utc: a.last_seen_utc ? String(a.last_seen_utc) : null,
      }));

    const managerKpis = {
      throughputCompleted: workflowStats.completed,
      inFlightAssets: workflowStats.inProgress,
      slaAtRiskCount: kpis.delayedAssets,
      anomalyResolutionRatePct:
        totalAnomaliesCount > 0 ? Math.round((resolvedAnomaliesCount / totalAnomaliesCount) * 100) : null,
      totalAnomaliesCount,
      resolvedAnomaliesCount,
      gatewayAvailabilityPct:
        systemStatus.total_gateways > 0
          ? Math.round((systemStatus.fresh_data_gateways / systemStatus.total_gateways) * 100)
          : null,
      freshGateways: systemStatus.fresh_data_gateways,
      totalGateways: systemStatus.total_gateways,
    };

    const analyticsMeta = {
      overall: {
        source: dataSource,
        sampleSize: observationCount,
        windowStartUtc: obsWindow.min_ts,
        windowEndUtc: obsWindow.max_ts,
        calculatedAtUtc,
        available: observationCount > 0,
        unavailableReason: observationCount === 0 ? 'No telemetry observations recorded in this mode yet.' : null,
      },
      dwell: {
        source: dataSource,
        sampleSize: dwellSampleSize,
        windowStartUtc: dwellWindowStart,
        windowEndUtc: dwellWindowEnd,
        calculatedAtUtc,
        available: dwellSampleSize > 0,
        unavailableReason:
          dwellSampleSize === 0 ? 'No completed zone transitions or active zone occupancy observations yet.' : null,
        basis: dwellRowStats.sample_size > 0 ? 'completed_zone_transitions' : 'active_zone_dwell',
      },
      confidenceTrend: {
        source: dataSource,
        sampleSize: recentEventsTyped.length,
        windowStartUtc: eventTimestamps[0] ?? null,
        windowEndUtc: eventTimestamps[eventTimestamps.length - 1] ?? null,
        calculatedAtUtc,
        available: recentEventsTyped.length > 0,
        unavailableReason:
          recentEventsTyped.length === 0 ? 'No normalized zone-estimation events recorded yet.' : null,
      },
      movements: {
        source: dataSource,
        sampleSize: recentEventsTyped.length,
        windowStartUtc: eventTimestamps[0] ?? null,
        windowEndUtc: eventTimestamps[eventTimestamps.length - 1] ?? null,
        calculatedAtUtc,
        available: recentEventsTyped.length > 0,
        unavailableReason: recentEventsTyped.length === 0 ? 'No asset movement events recorded yet.' : null,
      },
    };

    res.json({
      dataMode: mode,
      kpis,
      managerKpis,
      assetsNeedingCheck,
      analyticsMeta,
      zoneDistribution: Object.entries(zoneCounts).map(([name, count]) => ({ name, count })),
      dwellByZone,
      anomaliesByCategory: allAnoms,
      workflowStats,
      etas,
      gateways,
      beacons,
      recentObservations,
      recentActivity: enrichedRecentActivity,
      movementTimeline: moves,
      alerts: (alerts as Array<Record<string, unknown>>).map((a) => ({
        ...a,
        severity: normalizeAlertSeverity(String(a.severity || 'Low')),
      })),
      openAnomalies: openAnomalies.map((a) => ({
        ...a,
        severity: normalizeSeverity(String(a.severity || 'Medium')),
      })),
      observationCount,
      systemStatus,
      onboarding,
      markovSummary,
      dataSufficiency: gatewayApiService.getDataSufficiencyReport(mode, observationCount),
      gatewayApiEndpoints: gatewayApiService.getAllEndpointStatuses(),
      simulator: mode === 'DEMO' ? demoSimulator.getState() : null,
    });
  });

  // ---------------- SYSTEM STATUS, ONBOARDING, WMS/ASN, MARKOV & MODEL PERFORMANCE ----------------
  router.get('/system/status', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    res.json(getSystemStatusSummary(mode));
  });

  router.get('/onboarding/status', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    res.json(getOnboardingStatus(mode));
  });

  router.get('/wms/asn', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const imports = db
      .prepare('SELECT * FROM wms_asn_imports WHERE data_mode = ? ORDER BY imported_at_utc DESC, id DESC LIMIT 100')
      .all(mode);
    res.json({ imports });
  });

  router.post('/wms/import', requirePermission('write:assets'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const body = req.body || {};
    const format = String(body.format || 'JSON').toUpperCase() === 'CSV' ? 'CSV' : 'JSON';
    const now = new Date().toISOString();

    interface AsnRowInput {
      asn_number?: string;
      asset_id: string;
      asset_name?: string;
      asset_type?: string;
      beacon_id?: string | null;
      expected_zone?: string | null;
      workflow_name?: string | null;
    }

    let rows: AsnRowInput[] = [];
    try {
      if (format === 'CSV' && typeof body.csv === 'string') {
        const lines = body.csv
          .split(/\r?\n/)
          .map((l: string) => l.trim())
          .filter(Boolean);
        if (lines.length < 2) {
          return res.status(400).json({ error: 'CSV must include header row and at least one ASN asset row.' });
        }
        const headers = lines[0].split(',').map((h: string) => h.trim().toLowerCase());
        for (let i = 1; i < lines.length; i += 1) {
          const cols = lines[i].split(',').map((c: string) => c.trim());
          const obj: Record<string, string> = {};
          headers.forEach((h: string, idx: number) => {
            obj[h] = cols[idx] || '';
          });
          if (obj.asset_id) {
            rows.push({
              asn_number: obj.asn_number || `ASN-${Date.now().toString().slice(-6)}`,
              asset_id: obj.asset_id,
              asset_name: obj.asset_name || obj.name || obj.asset_id,
              asset_type: obj.asset_type || 'Material Cart',
              beacon_id: obj.beacon_id || null,
              expected_zone: obj.expected_zone || 'Receiving',
              workflow_name: obj.workflow_name || 'Standard Fulfillment Flow',
            });
          }
        }
      } else if (Array.isArray(body.records)) {
        rows = body.records;
      } else if (body.asset_id) {
        rows = [body];
      }
    } catch {
      return res.status(400).json({ error: 'Failed to parse WMS/ASN payload.' });
    }

    const validRows = rows.filter((r) => typeof r.asset_id === 'string' && r.asset_id.trim().length > 0);
    if (validRows.length === 0) {
      return res.status(400).json({ error: 'At least one ASN record with a non-empty asset_id is required.' });
    }

    const defaultWf = db
      .prepare('SELECT id FROM workflows WHERE data_mode = ? ORDER BY id ASC LIMIT 1')
      .get(mode) as { id: number } | undefined;

    const tx = db.transaction(() => {
      const insAsn = db.prepare(`
        INSERT INTO wms_asn_imports (asn_number, asset_id, asset_name, asset_type, beacon_id, expected_zone, workflow_name, status, source_format, imported_by, data_mode, imported_at_utc)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'Imported', ?, ?, ?, ?)
      `);
      const insBeacon = db.prepare(`
        INSERT OR IGNORE INTO beacons (beacon_id, device_model, status, signal_status, data_mode, created_at)
        VALUES (?, 'BLE-IMU-Tag v2', 'Active', 'No Signal', ?, ?)
      `);
      const upsertAsset = db.prepare(`
        INSERT INTO assets (asset_id, name, asset_type, beacon_id, workflow_id, workflow_status, zone_confidence, confidence_category, movement_status, anomaly_status, anomaly_score, data_mode, created_at)
        VALUES (?, ?, ?, ?, ?, 'Idle', 0, 'Needs Check', 'Unknown', 'Normal', 0, ?, ?)
        ON CONFLICT(asset_id, data_mode) DO UPDATE SET
          name = excluded.name,
          asset_type = excluded.asset_type,
          beacon_id = COALESCE(excluded.beacon_id, assets.beacon_id)
      `);

      for (const r of validRows) {
        const cleanAssetId = String(r.asset_id).trim();
        const cleanName = String(r.asset_name || cleanAssetId).trim();
        const cleanType = String(r.asset_type || 'Material Cart').trim();
        const cleanBeacon = r.beacon_id ? normalizeHardwareId(String(r.beacon_id)) : null;
        const asnNum = String(r.asn_number || `ASN-${Date.now().toString().slice(-6)}`).trim();

        if (cleanBeacon) {
          insBeacon.run(cleanBeacon, mode, now);
        }
        upsertAsset.run(cleanAssetId, cleanName, cleanType, cleanBeacon, defaultWf?.id ?? null, mode, now);
        insAsn.run(
          asnNum,
          cleanAssetId,
          cleanName,
          cleanType,
          cleanBeacon,
          r.expected_zone || 'Receiving',
          r.workflow_name || 'Standard Fulfillment Flow',
          format,
          req.user?.username || 'system',
          mode,
          now
        );
      }
    });

    tx();
    logAudit({
      user: req.user,
      action: 'WMS_ASN_IMPORT',
      resourceType: 'wms_asn',
      details: { count: validRows.length, format },
      ip: req.ip,
      dataMode: mode,
    });
    res.status(201).json({ imported: validRows.length, onboarding: getOnboardingStatus(mode) });
  });

  router.get('/markov/status', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    res.json(initializeMarkovModel(mode));
  });

  router.post('/markov/rebuild', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const rebuilt = rebuildMarkovFromHistory(mode);
    logAudit({ user: req.user, action: 'REBUILD_MARKOV', resourceType: 'markov', details: { total_transitions: rebuilt.total_transitions }, ip: req.ip, dataMode: mode });
    res.json(rebuilt);
  });

  router.get('/model-performance', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    res.json(getModelPerformanceDashboard(mode));
  });

  router.get('/validation/sessions', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    res.json(getModelPerformanceDashboard(mode));
  });

  router.post('/validation/sessions', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const body = req.body || {};
    const sessionName = typeof body.session_name === 'string' && body.session_name.trim() ? body.session_name.trim() : '';
    const observations = Array.isArray(body.observations) ? body.observations : [];

    if (!sessionName || observations.length === 0) {
      return res.status(400).json({ error: 'session_name and a non-empty observations array are required.' });
    }

    const validObs = observations.filter((o: Record<string, unknown>) =>
      o && typeof o.asset_id === 'string' && o.asset_id.trim() && typeof o.true_zone_name === 'string' && o.true_zone_name.trim() &&
      typeof o.observed_at_utc === 'string' && Number.isFinite(Date.parse(o.observed_at_utc)) && typeof o.is_anomaly === 'boolean');
    if (validObs.length !== observations.length || validObs.length > 5000) {
      return res.status(400).json({ error: 'Enter up to 5,000 observations with asset ID, true zone, valid UTC timestamp and boolean is_anomaly.' });
    }

    const requestedSource = mode === 'DEMO' ? 'SIMULATED' : 'REAL';
    if (body.dataset_source && String(body.dataset_source).toUpperCase() !== requestedSource) {
      return res.status(400).json({ error: 'The dataset source does not match the selected mode.' });
    }
    const created = createGroundTruthSession({
      sessionName,
      dataMode: mode,
      datasetSource: requestedSource,
      siteName: typeof body.site_name === 'string' ? body.site_name.trim() : 'Main Warehouse',
      operatorName: req.user?.username || 'operator',
      notes: typeof body.notes === 'string' ? body.notes.trim() : undefined,
      observations: validObs,
    });

    logAudit({
      user: req.user,
      action: 'CREATE_VALIDATION_SESSION',
      resourceType: 'validation',
      resourceId: String(created.session_id),
      details: { count: created.observation_count, dataset_source: created.dataset_source },
      ip: req.ip,
      dataMode: mode,
    });
    res.status(201).json(created);
  });

  router.post('/validation/sessions/:id/close', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    if (getDataMode(req) !== 'LIVE') return res.status(400).json({ error: 'Session closeout is available in Live Mode.' });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid verification session.' });
    const session = db.prepare(`SELECT s.ended_at_utc, MIN(o.observed_at_utc) AS first_ts, MAX(o.observed_at_utc) AS last_ts
      FROM ground_truth_sessions s LEFT JOIN ground_truth_observations o ON o.session_id=s.id
      WHERE s.id=? AND s.data_mode='LIVE' AND s.dataset_source='REAL' GROUP BY s.id`)
      .get(id) as { ended_at_utc: string | null; first_ts: string | null; last_ts: string | null } | undefined;
    if (!session) return res.status(404).json({ error: 'Live verification session not found.' });
    if (session.ended_at_utc) return res.json({ id, ended_at_utc: session.ended_at_utc });
    if (!session.first_ts || !session.last_ts || Date.parse(session.last_ts) > Date.now()) {
      return res.status(409).json({ error: 'Closeout needs recorded observations with no future timestamps.' });
    }
    db.transaction(() => {
      const update = db.prepare("UPDATE ground_truth_sessions SET started_at_utc=?,ended_at_utc=? WHERE id=? AND data_mode='LIVE' AND ended_at_utc IS NULL")
        .run(session.first_ts, session.last_ts, id);
      if (update.changes) logAudit({ user: req.user, action: 'CLOSE_VALIDATION_SESSION', resourceType: 'validation',
        resourceId: String(id), ip: req.ip, dataMode: 'LIVE' });
    })();
    res.json({ id, ended_at_utc: session.last_ts });
  });

  router.get('/validation/live-quality', (req, res) => {
    if (getDataMode(req) !== 'LIVE') return res.status(400).json({ error: 'Live quality reporting requires Live Mode.' });
    res.json(liveValidationQuality());
  });

  router.get('/v1/live/assets/:assetId/decisions', (req, res) => {
    if (getDataMode(req) !== 'LIVE') return res.status(400).json({ error: 'This contract serves Live data only.' });
    const destination = typeof req.query.destination === 'string' ? req.query.destination : undefined;
    if (destination && !db.prepare("SELECT 1 FROM zones WHERE data_mode='LIVE' AND status='Active' AND name=?").get(destination)) {
      return res.status(400).json({ error: 'Destination must be an active Live zone.' });
    }
    const result = liveAssetDecisionContract(req.params.assetId, destination);
    if (!result) return res.status(404).json({ error: 'Live asset not found.' });
    res.json(result);
  });

  router.post('/validation/evaluate', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const body = req.body || {};
    const expectedSource = mode === 'DEMO' ? 'SIMULATED' : 'REAL';
    if (body.dataset_source && String(body.dataset_source).toUpperCase() !== expectedSource) {
      return res.status(400).json({ error: `Dataset source must be ${expectedSource} in ${mode} mode.` });
    }
    const rawSplit = typeof body.split_by === 'string' ? body.split_by.trim().toLowerCase() : 'day';
    const validSplits: SplitStrategy[] = mode === 'LIVE' ? ['day', 'site', 'location', 'session', 'asset'] : ['day', 'site', 'location'];
    if (!validSplits.includes(rawSplit as SplitStrategy)) {
      return res.status(400).json({ error: 'split_by must be one of: ' + validSplits.join(', ') + '.' });
    }
    const result = runModelEvaluation({
      dataMode: mode,
      datasetSource: expectedSource,
      splitBy: rawSplit as SplitStrategy,
    });
    logAudit({
      user: req.user,
      action: 'RUN_MODEL_EVALUATION',
      resourceType: 'validation',
      resourceId: String(result.id),
      details: {
        dataset_source: result.dataset_source,
        split_strategy: result.split_strategy,
        eval_size: result.eval_size,
        metrics_sufficient: result.metrics_sufficient,
      },
      ip: req.ip,
      dataMode: mode,
    });
    res.json(result);
  });

  // ---------------- ASSETS ----------------
  router.get('/assets', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const rows = db
      .prepare(
        `SELECT a.*, z.name as current_zone_name, z.zone_code as current_zone_code,
                pz.name as previous_zone_name, w.name as workflow_name,
                s.zone_probabilities_json, s.dwell_sec
         FROM assets a
         LEFT JOIN zones z ON z.id = a.current_zone_id
         LEFT JOIN zones pz ON pz.id = a.previous_zone_id
         LEFT JOIN workflows w ON w.id = a.workflow_id
         LEFT JOIN asset_zone_states s ON s.asset_id = a.asset_id AND s.data_mode = a.data_mode
         WHERE a.data_mode = ?
         ORDER BY a.asset_id ASC`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const enriched = rows.map((r) => {
      const enteredMs = r.zone_entered_at_utc ? new Date(String(r.zone_entered_at_utc)).getTime() : 0;
      const computedDwell = enteredMs > 0 ? Math.max(0, Math.round((Date.now() - enteredMs) / 1000)) : 0;
      return {
        ...r,
        dwell_sec: computedDwell,
        is_shared_beacon_allowed: Boolean(r.is_shared_beacon_allowed),
        zone_probabilities: r.zone_probabilities_json ? JSON.parse(String(r.zone_probabilities_json)) : {},
      };
    });
    res.json({ assets: enriched });
  });

  router.get('/assets/:assetId', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { assetId } = req.params;
    const asset = db
      .prepare(
        `SELECT a.*, z.name as current_zone_name, pz.name as previous_zone_name, w.name as workflow_name,
                w.expected_sequence_json, s.zone_probabilities_json
         FROM assets a
         LEFT JOIN zones z ON z.id = a.current_zone_id
         LEFT JOIN zones pz ON pz.id = a.previous_zone_id
         LEFT JOIN workflows w ON w.id = a.workflow_id
         LEFT JOIN asset_zone_states s ON s.asset_id = a.asset_id AND s.data_mode = a.data_mode
         WHERE a.asset_id = ? AND a.data_mode = ?`
      )
      .get(assetId, mode) as Record<string, unknown> | undefined;

    if (!asset) return res.status(404).json({ error: 'Asset not found' });

    const movements = db
      .prepare(
        `SELECT m.*, fz.name as from_zone_name, tz.name as to_zone_name
         FROM movement_history m
         LEFT JOIN zones fz ON fz.id = m.from_zone_id
         LEFT JOIN zones tz ON tz.id = m.to_zone_id
         WHERE m.asset_id = ? AND m.data_mode = ?
         ORDER BY m.transition_ts_utc DESC LIMIT 50`
      )
      .all(assetId, mode);

    const anomalies = db
      .prepare(
        `SELECT an.*, cz.name as current_zone_name, ez.name as expected_zone_name
         FROM anomalies an
         LEFT JOIN zones cz ON cz.id = an.current_zone_id
         LEFT JOIN zones ez ON ez.id = an.expected_zone_id
         WHERE an.asset_id = ? AND an.data_mode = ?
         ORDER BY an.detection_ts_utc DESC LIMIT 25`
      )
      .all(assetId, mode);

    const eta = db
      .prepare('SELECT * FROM eta_predictions WHERE asset_id = ? AND data_mode = ?')
      .get(assetId, mode);

    const alerts = db
      .prepare('SELECT * FROM alerts WHERE asset_id = ? AND data_mode = ? ORDER BY created_at_utc DESC LIMIT 20')
      .all(assetId, mode);

    const recentRssi = asset.beacon_id
      ? db
          .prepare(
            `SELECT beacon_id, gateway_id, ts_utc, raw_timestamp, rssi_dbm, accel_x, accel_y, accel_z, temp_c, battery, source_endpoint, payload_json
             FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = ?
             ORDER BY ts_utc DESC LIMIT 40`
          )
          .all(asset.beacon_id, mode)
      : [];

    const enteredMs = asset.zone_entered_at_utc ? new Date(String(asset.zone_entered_at_utc)).getTime() : 0;
    const dwellSec = enteredMs > 0 ? Math.max(0, Math.round((Date.now() - enteredMs) / 1000)) : 0;

    res.json({
      asset: {
        ...asset,
        dwell_sec: dwellSec,
        zone_probabilities: asset.zone_probabilities_json ? JSON.parse(String(asset.zone_probabilities_json)) : {},
        expected_sequence: asset.expected_sequence_json ? JSON.parse(String(asset.expected_sequence_json)) : ['Receiving', 'Storage', 'Dispatch'],
      },
      movements,
      anomalies,
      eta,
      alerts,
      recentRssi,
    });
  });

  router.post('/assets', requirePermission('write:assets'), async (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { asset_id, name, asset_type, beacon_id, workflow_id, is_shared_beacon_allowed } = req.body || {};
    if (!asset_id || !name || !asset_type) {
      return res.status(400).json({ error: 'asset_id, name, and asset_type are required' });
    }
    const normalizedBeaconId = beacon_id ? normalizeHardwareId(beacon_id) : null;

    if (normalizedBeaconId && !is_shared_beacon_allowed) {
      const conflict = db
        .prepare('SELECT asset_id FROM assets WHERE beacon_id = ? AND data_mode = ?')
        .get(normalizedBeaconId, mode) as { asset_id: string } | undefined;
      if (conflict) {
        return res.status(409).json({ error: `Beacon ${normalizedBeaconId} is already assigned to ${conflict.asset_id}` });
      }
    }

    const defaultWf = workflow_id
      ? workflow_id
      : (db.prepare('SELECT id FROM workflows WHERE data_mode = ? LIMIT 1').get(mode) as { id: number } | undefined)?.id ?? null;

    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO assets (asset_id, name, asset_type, beacon_id, workflow_id, is_shared_beacon_allowed, data_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(String(asset_id).trim(), String(name).trim(), asset_type, normalizedBeaconId, defaultWf, is_shared_beacon_allowed ? 1 : 0, mode, now);

      if (mode === 'LIVE' && normalizedBeaconId) {
        const recentObs = db
          .prepare(
            `SELECT * FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = 'LIVE' AND is_duplicate = 0 ORDER BY ts_utc DESC LIMIT 1`
          )
          .get(normalizedBeaconId) as Record<string, unknown> | undefined;
        if (recentObs) {
          await processObservation(
            {
              beacon_id: String(recentObs.beacon_id),
              gateway_id: String(recentObs.gateway_id),
              ts_utc: String(recentObs.ts_utc),
              raw_timestamp: recentObs.raw_timestamp ? String(recentObs.raw_timestamp) : undefined,
              rssi_dbm: Number(recentObs.rssi_dbm),
              battery: recentObs.battery !== null ? Number(recentObs.battery) : undefined,
              temp_c: recentObs.temp_c !== null ? Number(recentObs.temp_c) : undefined,
              skip_exact_duplicate: false,
              is_historical_backfill: true,
              source_endpoint: recentObs.source_endpoint ? String(recentObs.source_endpoint) : 'asset_bind_sync',
            },
            'LIVE'
          );
        }
      }

      logAudit({ user: req.user, action: 'CREATE_ASSET', resourceType: 'asset', resourceId: asset_id, details: { name, asset_type, beacon_id: normalizedBeaconId }, ip: req.ip, dataMode: mode });
      const created = db.prepare('SELECT * FROM assets WHERE asset_id = ? AND data_mode = ?').get(asset_id, mode);
      res.status(201).json({ asset: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create asset' });
    }
  });

  router.put('/assets/:assetId', requirePermission('write:assets'), async (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { assetId } = req.params;
    const { name, asset_type, beacon_id, workflow_id, is_shared_beacon_allowed } = req.body || {};
    const normalizedBeaconId = beacon_id ? normalizeHardwareId(beacon_id) : null;

    if (normalizedBeaconId && !is_shared_beacon_allowed) {
      const conflict = db
        .prepare('SELECT asset_id FROM assets WHERE beacon_id = ? AND data_mode = ? AND asset_id != ?')
        .get(normalizedBeaconId, mode, assetId) as { asset_id: string } | undefined;
      if (conflict) {
        return res.status(409).json({ error: `Beacon ${normalizedBeaconId} is already assigned to ${conflict.asset_id}` });
      }
    }

    db.prepare(
      `UPDATE assets SET
         name = COALESCE(?, name),
         asset_type = COALESCE(?, asset_type),
         beacon_id = ?,
         workflow_id = COALESCE(?, workflow_id),
         is_shared_beacon_allowed = COALESCE(?, is_shared_beacon_allowed)
       WHERE asset_id = ? AND data_mode = ?`
    ).run(
      name ?? null,
      asset_type ?? null,
      beacon_id === undefined ? null : normalizedBeaconId,
      workflow_id ?? null,
      is_shared_beacon_allowed === undefined ? null : is_shared_beacon_allowed ? 1 : 0,
      assetId,
      mode
    );

    if (mode === 'LIVE' && normalizedBeaconId) {
      const recentObs = db
        .prepare(
          `SELECT * FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = 'LIVE' AND is_duplicate = 0 ORDER BY ts_utc DESC LIMIT 1`
        )
        .get(normalizedBeaconId) as Record<string, unknown> | undefined;
      if (recentObs) {
        await processObservation(
          {
            beacon_id: String(recentObs.beacon_id),
            gateway_id: String(recentObs.gateway_id),
            ts_utc: String(recentObs.ts_utc),
            raw_timestamp: recentObs.raw_timestamp ? String(recentObs.raw_timestamp) : undefined,
            rssi_dbm: Number(recentObs.rssi_dbm),
            battery: recentObs.battery !== null ? Number(recentObs.battery) : undefined,
            temp_c: recentObs.temp_c !== null ? Number(recentObs.temp_c) : undefined,
            skip_exact_duplicate: false,
            is_historical_backfill: true,
            source_endpoint: recentObs.source_endpoint ? String(recentObs.source_endpoint) : 'asset_bind_sync',
          },
          'LIVE'
        );
      }
    }

    logAudit({ user: req.user, action: 'UPDATE_ASSET', resourceType: 'asset', resourceId: assetId, details: req.body, ip: req.ip, dataMode: mode });
    const updated = db.prepare('SELECT * FROM assets WHERE asset_id = ? AND data_mode = ?').get(assetId, mode);
    res.json({ asset: updated });
  });

  router.delete('/assets/:assetId', requirePermission('write:assets'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { assetId } = req.params;
    db.prepare('DELETE FROM assets WHERE asset_id = ? AND data_mode = ?').run(assetId, mode);
    logAudit({ user: req.user, action: 'DELETE_ASSET', resourceType: 'asset', resourceId: assetId, ip: req.ip, dataMode: mode });
    res.json({ deleted: true });
  });

  // ---------------- ZONES ----------------
  router.get('/zones', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const zones = db.prepare('SELECT * FROM zones WHERE data_mode = ? ORDER BY zone_code ASC').all(mode) as Array<Record<string, unknown>>;
    const gatewayRows = db.prepare(
      `SELECT zone_id, gateway_id FROM gateway_zones WHERE data_mode = ?
       UNION
       SELECT assigned_zone_id, gateway_id FROM gateways WHERE data_mode = ? AND assigned_zone_id IS NOT NULL
       ORDER BY gateway_id ASC`
    ).all(mode, mode) as Array<{ zone_id: number; gateway_id: string }>;
    const assetRows = db.prepare(
      'SELECT current_zone_id, asset_id FROM assets WHERE data_mode = ? AND current_zone_id IS NOT NULL'
    ).all(mode) as Array<{ current_zone_id: number; asset_id: string }>;
    const gatewaysByZone = new Map<number, string[]>();
    for (const row of gatewayRows) {
      const ids = gatewaysByZone.get(row.zone_id);
      if (ids) ids.push(row.gateway_id);
      else gatewaysByZone.set(row.zone_id, [row.gateway_id]);
    }
    const assetsByZone = new Map<number, string[]>();
    for (const row of assetRows) {
      const ids = assetsByZone.get(row.current_zone_id);
      if (ids) ids.push(row.asset_id);
      else assetsByZone.set(row.current_zone_id, [row.asset_id]);
    }
    const enriched = zones.map((z) => {
      const gws = gatewaysByZone.get(Number(z.id)) ?? [];
      const assets = assetsByZone.get(Number(z.id)) ?? [];
      return {
        ...z,
        gateways: gws,
        gateway_count: gws.length,
        asset_count: assets.length,
        assets,
      };
    });
    res.vary('Authorization').vary('X-Data-Mode').set('Cache-Control', 'private, no-cache').json({ zones: enriched });
  });

  router.post('/zones', requirePermission('write:zones'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { zone_code, name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h } = req.body || {};
    if (!zone_code || !name) return res.status(400).json({ error: 'zone_code and name are required' });
    try {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO zones (zone_code, name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h, data_mode, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          String(zone_code).trim(),
          String(name).trim(),
          description || '',
          zone_type || 'Other',
          Number(expected_dwell_sec || 180),
          Number(max_dwell_sec || 360),
          status || 'Active',
          Number(layout_x ?? 10),
          Number(layout_y ?? 10),
          Number(layout_w ?? 25),
          Number(layout_h ?? 40),
          mode,
          now
        );
      logAudit({ user: req.user, action: 'CREATE_ZONE', resourceType: 'zone', resourceId: zone_code, details: req.body, ip: req.ip, dataMode: mode });
      const created = db.prepare('SELECT * FROM zones WHERE id = ?').get(result.lastInsertRowid);
      res.status(201).json({ zone: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create zone' });
    }
  });

  router.put('/zones/:id', requirePermission('write:zones'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const id = Number(req.params.id);
    const { name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h, gateway_ids } = req.body || {};

    db.prepare(
      `UPDATE zones SET
         name = COALESCE(?, name),
         description = COALESCE(?, description),
         zone_type = COALESCE(?, zone_type),
         expected_dwell_sec = COALESCE(?, expected_dwell_sec),
         max_dwell_sec = COALESCE(?, max_dwell_sec),
         status = COALESCE(?, status),
         layout_x = COALESCE(?, layout_x),
         layout_y = COALESCE(?, layout_y),
         layout_w = COALESCE(?, layout_w),
         layout_h = COALESCE(?, layout_h)
       WHERE id = ? AND data_mode = ?`
    ).run(
      name ?? null,
      description ?? null,
      zone_type ?? null,
      expected_dwell_sec ?? null,
      max_dwell_sec ?? null,
      status ?? null,
      layout_x ?? null,
      layout_y ?? null,
      layout_w ?? null,
      layout_h ?? null,
      id,
      mode
    );

    if (Array.isArray(gateway_ids)) {
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        db.prepare('DELETE FROM gateway_zones WHERE zone_id = ? AND data_mode = ?').run(id, mode);
        const ins = db.prepare(
          'INSERT OR IGNORE INTO gateway_zones (gateway_id, zone_id, data_mode, created_at) VALUES (?, ?, ?, ?)'
        );
        for (const gwId of gateway_ids) {
          const cleanGw = String(gwId || '').trim();
          if (cleanGw) ins.run(cleanGw, id, mode, now);
        }
        // Keep legacy assigned_zone_id synchronized to each gateway's primary mapped zone
        db.prepare(
          `UPDATE gateways
           SET assigned_zone_id = (
             SELECT gz.zone_id FROM gateway_zones gz
             WHERE gz.gateway_id = gateways.gateway_id AND gz.data_mode = gateways.data_mode
             ORDER BY gz.zone_id ASC LIMIT 1
           )
           WHERE data_mode = ?`
        ).run(mode);
      });
      tx();
    }

    logAudit({ user: req.user, action: 'UPDATE_ZONE', resourceType: 'zone', resourceId: String(id), details: req.body, ip: req.ip, dataMode: mode });
    const updated = db.prepare('SELECT * FROM zones WHERE id = ?').get(id);
    res.json({ zone: updated });
  });

  router.delete('/zones/:id', requirePermission('write:zones'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const id = Number(req.params.id);
    db.prepare('DELETE FROM zones WHERE id = ? AND data_mode = ?').run(id, mode);
    logAudit({ user: req.user, action: 'DELETE_ZONE', resourceType: 'zone', resourceId: String(id), ip: req.ip, dataMode: mode });
    res.json({ deleted: true });
  });

  // ---------------- GATEWAYS ----------------
  router.get('/gateways', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const rows = db
      .prepare('SELECT g.* FROM gateways g WHERE g.data_mode = ? ORDER BY g.gateway_id ASC')
      .all(mode) as Array<Record<string, unknown>>;
    const gwZonesMap = getGatewayZonesMap(mode);

    const safe = rows.map(({ auth_credentials_enc, ...rest }) => {
      const mapped = gwZonesMap.get(String(rest.gateway_id)) || [];
      return {
        ...rest,
        assigned_zone_id: mapped[0]?.zone_id ?? (rest.assigned_zone_id as number | null) ?? null,
        assigned_zone_ids: mapped.map((m) => m.zone_id),
        assigned_zone_name: mapped.length > 0 ? mapped.map((m) => m.zone_name).join(', ') : null,
        assigned_zone_names: mapped.map((m) => m.zone_name),
        assigned_zone_code: mapped.length > 0 ? mapped.map((m) => m.zone_code).join(', ') : null,
        assigned_zone_codes: mapped.map((m) => m.zone_code),
        has_credentials: Boolean(auth_credentials_enc),
      };
    });
    res.json({ gateways: safe });
  });

  router.get('/gateways/:gatewayId/details', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    const gw = db
      .prepare('SELECT g.* FROM gateways g WHERE g.gateway_id = ? AND g.data_mode = ?')
      .get(gatewayId, mode) as Record<string, unknown> | undefined;

    if (!gw) return res.status(404).json({ error: 'Gateway not found' });
    const { auth_credentials_enc, ...safeGw } = gw;
    const mapped = getGatewayZonesMap(mode).get(String(safeGw.gateway_id)) || [];

    const gwSnap = mode === 'LIVE' ? getLatestLiveTagSnapshots()[String(safeGw.gateway_id)] : undefined;
    const gwLatestTags = gwSnap ? new Set(gwSnap.tag_ids) : null;

    const rawGwObs = db
      .prepare(
        `SELECT * FROM telemetry_ble_observations WHERE gateway_id = ? AND data_mode = ?
         ORDER BY ts_utc DESC LIMIT 200`
      )
      .all(gatewayId, mode) as Array<Record<string, unknown>>;

    const recentObservations = (
      gwLatestTags && gwLatestTags.size > 0
        ? rawGwObs.filter((o) => gwLatestTags.has(String(o.beacon_id)))
        : rawGwObs
    ).slice(0, 40);

    const rawDetectedBeacons = db
      .prepare(
        `SELECT beacon_id, COUNT(*) as obs_count, AVG(rssi_dbm) as avg_rssi, MAX(ts_utc) as last_seen
         FROM telemetry_ble_observations WHERE gateway_id = ? AND data_mode = ?
         GROUP BY beacon_id ORDER BY last_seen DESC`
      )
      .all(gatewayId, mode) as Array<Record<string, unknown>>;

    const detectedBeacons =
      gwLatestTags && gwLatestTags.size > 0
        ? rawDetectedBeacons.filter((b) => gwLatestTags.has(String(b.beacon_id)))
        : rawDetectedBeacons;

    const connectionLogs = db
      .prepare(
        `SELECT * FROM gateway_connection_logs
         WHERE gateway_id = ? AND data_mode = ?
         ORDER BY created_at_utc DESC LIMIT 40`
      )
      .all(gatewayId, mode);

    res.json({
      gateway: {
        ...safeGw,
        assigned_zone_id: mapped[0]?.zone_id ?? (safeGw.assigned_zone_id as number | null) ?? null,
        assigned_zone_ids: mapped.map((m) => m.zone_id),
        assigned_zone_name: mapped.length > 0 ? mapped.map((m) => m.zone_name).join(', ') : null,
        assigned_zone_names: mapped.map((m) => m.zone_name),
        assigned_zone_code: mapped.length > 0 ? mapped.map((m) => m.zone_code).join(', ') : null,
        assigned_zone_codes: mapped.map((m) => m.zone_code),
        has_credentials: Boolean(auth_credentials_enc),
      },
      recentObservations,
      detectedBeacons,
      connectionLogs,
    });
  });

  router.post('/gateways', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const b = req.body || {};
    if (!b.gateway_id || !b.name || !b.ip_address) {
      return res.status(400).json({ error: 'gateway_id, name, and ip_address are required' });
    }
    const cleanGatewayId = normalizeHardwareId(b.gateway_id);
    const duplicate = db
      .prepare('SELECT gateway_id FROM gateways WHERE UPPER(gateway_id) = UPPER(?) AND data_mode = ?')
      .get(cleanGatewayId, mode) as { gateway_id: string } | undefined;
    if (duplicate) {
      return res.status(409).json({
        error: `Gateway "${duplicate.gateway_id}" is already registered in ${mode} mode. Edit or connect the existing gateway from the table, or use a unique Gateway ID.`,
      });
    }
    try {
      const now = new Date().toISOString();
      const encCreds = b.credentials ? encryptCredential(String(b.credentials)) : '';
      const initialStatus = mode === 'LIVE' ? 'UNKNOWN' : 'Offline';
      const requestedZoneIds: number[] = Array.isArray(b.assigned_zone_ids)
        ? b.assigned_zone_ids.map((id: unknown) => Number(id))
        : b.assigned_zone_id
        ? [Number(b.assigned_zone_id)]
        : [];
      db.prepare(
        `INSERT INTO gateways (gateway_id, name, location, ip_address, protocol, port, auth_type, auth_credentials_enc, mqtt_broker, mqtt_topic, http_endpoint, timeout_ms, refresh_interval_ms, heartbeat_interval_ms, assigned_zone_id, status, auto_reconnect, firmware_version, layout_x, layout_y, data_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        cleanGatewayId,
        String(b.name).trim(),
        String(b.location || '').trim(),
        String(b.ip_address).trim(),
        b.protocol || 'MQTT',
        Number(b.port || 1883),
        b.auth_type || 'none',
        encCreds,
        b.mqtt_broker || null,
        b.mqtt_topic || null,
        b.http_endpoint || null,
        Number(b.timeout_ms || 5000),
        Number(b.refresh_interval_ms || 2000),
        Number(b.heartbeat_interval_ms || 15000),
        requestedZoneIds[0] ?? null,
        initialStatus,
        b.auto_reconnect === false || b.auto_reconnect === 0 ? 0 : 1,
        b.firmware_version || null,
        Number(b.layout_x ?? 50),
        Number(b.layout_y ?? 25),
        mode,
        now
      );
      if (mode === 'LIVE') removeIgnoredGatewayId(cleanGatewayId);
      syncGatewayZones(cleanGatewayId, requestedZoneIds, mode);
      if (mode === 'LIVE') {
        db.prepare(
          `INSERT INTO gateway_connection_logs (gateway_id, event_type, status, message, data_mode, created_at_utc)
           VALUES (?, 'REGISTERED', 'UNKNOWN', ?, 'LIVE', ?)`
        ).run(cleanGatewayId, `Gateway registered (${b.protocol || 'MQTT'}) — verification pending`, now);
      }
      logAudit({ user: req.user, action: 'CREATE_GATEWAY', resourceType: 'gateway', resourceId: cleanGatewayId, details: { name: b.name, protocol: b.protocol, assigned_zone_ids: requestedZoneIds }, ip: req.ip, dataMode: mode });
      const created = db.prepare('SELECT * FROM gateways WHERE gateway_id = ? AND data_mode = ?').get(cleanGatewayId, mode) as Record<string, unknown>;
      const { auth_credentials_enc, ...safe } = created;
      const mapped = getGatewayZonesMap(mode).get(cleanGatewayId) || [];
      res.status(201).json({
        gateway: {
          ...safe,
          assigned_zone_ids: mapped.map((m) => m.zone_id),
          assigned_zone_names: mapped.map((m) => m.zone_name),
          assigned_zone_name: mapped.length > 0 ? mapped.map((m) => m.zone_name).join(', ') : null,
          has_credentials: Boolean(auth_credentials_enc),
        },
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create gateway' });
    }
  });

  router.put('/gateways/:gatewayId', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    const existing = db
      .prepare('SELECT * FROM gateways WHERE gateway_id = ? AND data_mode = ?')
      .get(gatewayId, mode) as Record<string, unknown> | undefined;
    if (!existing) {
      return res.status(404).json({ error: `Gateway ${gatewayId} not found` });
    }

    const b = req.body || {};
    const encCreds = b.credentials ? encryptCredential(String(b.credentials)) : null;
    const nextMqttBroker = 'mqtt_broker' in b ? (b.mqtt_broker || null) : (existing.mqtt_broker as string | null);
    const nextMqttTopic = 'mqtt_topic' in b ? (b.mqtt_topic || null) : (existing.mqtt_topic as string | null);
    const nextHttpEndpoint = 'http_endpoint' in b ? (b.http_endpoint || null) : (existing.http_endpoint as string | null);

    const existingZoneIds = (getGatewayZonesMap(mode).get(gatewayId) || []).map((z) => z.zone_id);
    const hasZoneUpdate =
      Array.isArray(b.assigned_zone_ids) ||
      'add_zone_id' in b ||
      'remove_zone_id' in b ||
      'assigned_zone_id' in b;

    let targetZoneIds = [...existingZoneIds];
    if (Array.isArray(b.assigned_zone_ids)) {
      targetZoneIds = b.assigned_zone_ids.map((id: unknown) => Number(id));
    } else if ('add_zone_id' in b && b.add_zone_id) {
      targetZoneIds = Array.from(new Set([...existingZoneIds, Number(b.add_zone_id)]));
    } else if ('remove_zone_id' in b && b.remove_zone_id) {
      const rem = Number(b.remove_zone_id);
      targetZoneIds = existingZoneIds.filter((id) => id !== rem);
    } else if ('assigned_zone_id' in b) {
      targetZoneIds = b.assigned_zone_id ? [Number(b.assigned_zone_id)] : [];
    }

    db.prepare(
      `UPDATE gateways SET
         name = COALESCE(?, name),
         location = COALESCE(?, location),
         ip_address = COALESCE(?, ip_address),
         protocol = COALESCE(?, protocol),
         port = COALESCE(?, port),
         auth_type = COALESCE(?, auth_type),
         auth_credentials_enc = COALESCE(?, auth_credentials_enc),
         mqtt_broker = ?,
         mqtt_topic = ?,
         http_endpoint = ?,
         timeout_ms = COALESCE(?, timeout_ms),
         refresh_interval_ms = COALESCE(?, refresh_interval_ms),
         heartbeat_interval_ms = COALESCE(?, heartbeat_interval_ms),
         auto_reconnect = COALESCE(?, auto_reconnect),
         layout_x = COALESCE(?, layout_x),
         layout_y = COALESCE(?, layout_y)
       WHERE gateway_id = ? AND data_mode = ?`
    ).run(
      b.name ?? null,
      b.location ?? null,
      b.ip_address ?? null,
      b.protocol ?? null,
      b.port ? Number(b.port) : null,
      b.auth_type ?? null,
      encCreds,
      nextMqttBroker,
      nextMqttTopic,
      nextHttpEndpoint,
      b.timeout_ms ? Number(b.timeout_ms) : null,
      b.refresh_interval_ms ? Number(b.refresh_interval_ms) : null,
      b.heartbeat_interval_ms ? Number(b.heartbeat_interval_ms) : null,
      b.auto_reconnect === undefined ? null : b.auto_reconnect ? 1 : 0,
      b.layout_x ?? null,
      b.layout_y ?? null,
      gatewayId,
      mode
    );

    if (mode === 'LIVE' && b.protocol && b.protocol !== existing.protocol) {
      liveManager.stopPreviousTransport(gatewayId);
    }

    if (hasZoneUpdate) {
      const syncedIds = syncGatewayZones(gatewayId, targetZoneIds, mode);
      const changed =
        syncedIds.length !== existingZoneIds.length ||
        syncedIds.some((id, idx) => existingZoneIds[idx] !== id);
      if (mode === 'LIVE' && changed) {
        const mapped = getGatewayZonesMap(mode).get(gatewayId) || [];
        logGatewayEvent({
          gatewayId,
          eventType: 'ZONE_ASSIGNED',
          status: String(existing.status || 'UNKNOWN'),
          message:
            mapped.length > 0
              ? `Assigned gateway ${gatewayId} to ${mapped.map((m) => `${m.zone_code} (${m.zone_name})`).join(', ')}`
              : `Unassigned gateway ${gatewayId} from all zones`,
          dataMode: 'LIVE',
        });
      }
    }

    logAudit({ user: req.user, action: 'UPDATE_GATEWAY', resourceType: 'gateway', resourceId: gatewayId, ip: req.ip, dataMode: mode });
    const mapped = getGatewayZonesMap(mode).get(gatewayId) || [];
    res.json({
      updated: true,
      assigned_zone_ids: mapped.map((m) => m.zone_id),
      assigned_zone_names: mapped.map((m) => m.zone_name),
    });
  });

  router.post('/gateways/:gatewayId/test', requirePermission('write:gateways'), async (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    if (mode === 'DEMO') {
      const gw = db.prepare("SELECT status FROM gateways WHERE gateway_id = ? AND data_mode = 'DEMO'").get(gatewayId) as { status: string } | undefined;
      return res.json({
        ok: gw?.status.toUpperCase() === 'ONLINE',
        latencyMs: 12,
        message: gw?.status.toUpperCase() === 'ONLINE' ? `Simulated gateway ${gatewayId} heartbeat healthy (DEMO DATA).` : `Simulated gateway ${gatewayId} is currently Offline.`,
      });
    }
    const result = await liveManager.testConnection(gatewayId);
    res.json(result);
  });

  router.post('/gateways/:gatewayId/connect', requirePermission('write:gateways'), async (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    if (mode === 'DEMO') {
      db.prepare("UPDATE gateways SET status = 'Online', last_heartbeat_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'DEMO'").run(new Date().toISOString(), gatewayId);
      return res.json({ status: 'Online', message: `Simulated gateway ${gatewayId} set to Online.` });
    }
    try {
      const result = await liveManager.connectGateway(gatewayId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Connect failed' });
    }
  });

  router.post('/gateways/:gatewayId/reconnect', requirePermission('write:gateways'), async (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    if (mode === 'DEMO') {
      db.prepare("UPDATE gateways SET status = 'Online', last_heartbeat_utc = ?, connection_error = NULL WHERE gateway_id = ? AND data_mode = 'DEMO'").run(new Date().toISOString(), gatewayId);
      return res.json({ status: 'Online', message: `Simulated gateway ${gatewayId} reconnected.` });
    }
    try {
      const result = await liveManager.connectGateway(gatewayId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Reconnect failed' });
    }
  });

  router.post('/gateways/:gatewayId/test-heartbeat', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    const gw = db.prepare('SELECT gateway_id, status, last_heartbeat_utc, last_data_utc, heartbeat_interval_ms FROM gateways WHERE gateway_id = ? AND data_mode = ?').get(gatewayId, mode) as
      | { gateway_id: string; status: string; last_heartbeat_utc: string | null; last_data_utc: string | null; heartbeat_interval_ms: number }
      | undefined;
    if (!gw) return res.status(404).json({ error: 'Gateway not found' });
    const latestMs = Math.max(
      gw.last_heartbeat_utc ? new Date(gw.last_heartbeat_utc).getTime() : 0,
      gw.last_data_utc ? new Date(gw.last_data_utc).getTime() : 0
    );
    const ageSec = latestMs > 0 ? Math.round((Date.now() - latestMs) / 1000) : null;
    const timeoutSec = Math.max(30, Math.round(((gw.heartbeat_interval_ms || 15000) * 3) / 1000));
    const healthy = ageSec !== null && ageSec <= timeoutSec && gw.status.toUpperCase() === 'ONLINE';
    res.json({
      ok: healthy,
      status: gw.status,
      lastHeartbeatAgeSec: ageSec,
      timeoutThresholdSec: timeoutSec,
      message: healthy
        ? `Heartbeat active (${ageSec}s ago, timeout ${timeoutSec}s).`
        : ageSec === null
        ? `No heartbeat received yet from ${gatewayId}.`
        : `Last heartbeat was ${ageSec}s ago (exceeds ${timeoutSec}s timeout).`,
    });
  });

  router.post('/gateways/:gatewayId/disconnect', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    if (mode === 'DEMO') {
      db.prepare("UPDATE gateways SET status = 'Offline', connection_error = 'Manually disconnected in Demo Mode' WHERE gateway_id = ? AND data_mode = 'DEMO'").run(gatewayId);
      return res.json({ status: 'Offline' });
    }
    liveManager.disconnectGateway(gatewayId);
    res.json({ status: 'OFFLINE' });
  });

  router.delete('/gateways/:gatewayId', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { gatewayId } = req.params;
    if (mode === 'LIVE') {
      liveManager.disconnectGateway(gatewayId);
      addIgnoredGatewayId(gatewayId);
      purgeLiveGatewayData(gatewayId);
    } else {
      db.prepare('DELETE FROM gateway_zones WHERE gateway_id = ? AND data_mode = ?').run(gatewayId, mode);
      db.prepare('DELETE FROM gateways WHERE gateway_id = ? AND data_mode = ?').run(gatewayId, mode);
      db.prepare('DELETE FROM gateway_connection_logs WHERE gateway_id = ? AND data_mode = ?').run(gatewayId, mode);
    }
    logAudit({ user: req.user, action: 'DELETE_GATEWAY', resourceType: 'gateway', resourceId: gatewayId, ip: req.ip, dataMode: mode });
    res.json({ deleted: true });
  });

  // Operator-triggered GAO/BLE payload validation without Live telemetry writes
  router.post('/gateways/gao/test-packet', requirePermission('write:gateways'), async (req: AuthedRequest, res: Response) => {
    try {
      const { payload, gatewayId } = req.body || {};
      const batch = normalizeGaoIngestion(payload ?? req.body, {
        defaultGatewayId: typeof gatewayId === 'string' && gatewayId.trim() ? gatewayId.trim() : undefined,
        isTestPacket: true,
      });
      if (batch.observations.length === 0) {
        return res.status(400).json({
          error: 'Could not extract any valid BLE observations (mac/beacon_id + numeric rssi -120..20 dBm) from payload.',
        });
      }
      const results = [];
      for (const obs of batch.observations) {
        results.push(await processObservation(obs, 'LIVE'));
      }
      logAudit({
        user: req.user,
        action: 'TEST_GAO_INGEST_PACKET',
        resourceType: 'gateway',
        resourceId: batch.gatewayIds[0] || gatewayId || null,
        details: { accepted: results.length, normalizedCount: batch.observations.length, is_test_packet: true },
        ip: req.ip,
        dataMode: 'LIVE',
      });
      return res.status(202).json({
        ok: true,
        is_test_packet: true,
        accepted: results.length,
        gateway_ids: batch.gatewayIds,
        normalizedObservations: batch.observations,
        results,
      });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse GAO packet' });
    }
  });

  // ---------------- BEACONS ----------------
  router.get('/beacons', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const rows = db
      .prepare(
        `SELECT b.*, a.asset_id as assigned_asset_id, a.name as assigned_asset_name
         FROM beacons b
         LEFT JOIN assets a ON a.beacon_id = b.beacon_id AND a.data_mode = b.data_mode
         WHERE b.data_mode = ?
         ORDER BY b.last_seen_utc DESC, b.beacon_id ASC`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const latestTagIds = mode === 'LIVE' ? getLatestLiveTagIds('LIVE') : null;
    const filteredRows =
      latestTagIds && latestTagIds.size > 0
        ? rows.filter((r) => latestTagIds.has(String(r.beacon_id)) || Boolean(r.assigned_asset_id))
        : rows;

    res.json({
      batteryThresholds: getBatteryThresholds(),
      beacons: filteredRows.map((r) => ({
        ...r,
        imu_available: Boolean(r.imu_available),
        firmware_supports_adv_config: Boolean(r.firmware_supports_adv_config),
      })),
    });
  });

  router.get('/beacons/:beaconId/details', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { beaconId } = req.params;
    const beacon = db.prepare('SELECT * FROM beacons WHERE beacon_id = ? AND data_mode = ?').get(beaconId, mode);
    if (!beacon) return res.status(404).json({ error: 'Beacon not found' });

    const history = db
      .prepare(
        `SELECT gateway_id, ts_utc, rssi_dbm, accel_x, accel_y, accel_z, temp_c, battery
         FROM telemetry_ble_observations WHERE beacon_id = ? AND data_mode = ?
         ORDER BY ts_utc DESC LIMIT 40`
      )
      .all(beaconId, mode);

    res.json({ beacon, history });
  });

  router.post('/beacons', requirePermission('write:beacons'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const b = req.body || {};
    if (!b.beacon_id) return res.status(400).json({ error: 'beacon_id is required' });
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO beacons (beacon_id, device_model, battery_level, advertising_interval_ms, imu_available, firmware_supports_adv_config, status, data_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Active', ?, ?)`
      ).run(
        String(b.beacon_id).trim(),
        b.device_model || 'BLE-IMU-Tag v2',
        b.battery_level !== undefined ? Number(b.battery_level) : null,
        Number(b.advertising_interval_ms || 500),
        b.imu_available !== false ? 1 : 0,
        b.firmware_supports_adv_config ? 1 : 0,
        mode,
        now
      );
      logAudit({ user: req.user, action: 'REGISTER_BEACON', resourceType: 'beacon', resourceId: b.beacon_id, ip: req.ip, dataMode: mode });
      const created = db.prepare('SELECT * FROM beacons WHERE beacon_id = ? AND data_mode = ?').get(b.beacon_id, mode);
      res.status(201).json({ beacon: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to register beacon' });
    }
  });

  router.put('/beacons/:beaconId', requirePermission('write:beacons'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { beaconId } = req.params;
    const b = req.body || {};

    const current = db.prepare('SELECT * FROM beacons WHERE beacon_id = ? AND data_mode = ?').get(beaconId, mode) as Record<string, unknown> | undefined;
    if (!current) return res.status(404).json({ error: 'Beacon not found' });

    if (b.advertising_interval_ms !== undefined && !current.firmware_supports_adv_config) {
      return res.status(400).json({ error: 'Connected beacon integration does not expose over-the-air advertising interval configuration' });
    }

    db.prepare(
      `UPDATE beacons SET
         device_model = COALESCE(?, device_model),
         advertising_interval_ms = COALESCE(?, advertising_interval_ms),
         status = COALESCE(?, status)
       WHERE beacon_id = ? AND data_mode = ?`
    ).run(b.device_model ?? null, b.advertising_interval_ms ?? null, b.status ?? null, beaconId, mode);

    if (b.assign_asset_id !== undefined) {
      db.prepare('UPDATE assets SET beacon_id = NULL WHERE beacon_id = ? AND data_mode = ?').run(beaconId, mode);
      if (b.assign_asset_id) {
        db.prepare('UPDATE assets SET beacon_id = ? WHERE asset_id = ? AND data_mode = ?').run(beaconId, b.assign_asset_id, mode);
      }
    }

    logAudit({ user: req.user, action: 'UPDATE_BEACON', resourceType: 'beacon', resourceId: beaconId, details: b, ip: req.ip, dataMode: mode });
    res.json({ updated: true });
  });

  // ---------------- WORKFLOWS ----------------
  router.get('/workflows', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const workflows = db.prepare('SELECT * FROM workflows WHERE data_mode = ? ORDER BY id ASC').all(mode) as Array<Record<string, unknown>>;
    const assets = db
      .prepare(
        `SELECT a.*, z.name as current_zone_name FROM assets a
         LEFT JOIN zones z ON z.id = a.current_zone_id
         WHERE a.data_mode = ?`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const assetJourneys = assets.map((a) => {
      const moves = db
        .prepare(
          `SELECT m.*, fz.name as from_zone_name, tz.name as to_zone_name
           FROM movement_history m
           LEFT JOIN zones fz ON fz.id = m.from_zone_id
           LEFT JOIN zones tz ON tz.id = m.to_zone_id
           WHERE m.asset_id = ? AND m.data_mode = ?
           ORDER BY m.transition_ts_utc ASC`
        )
        .all(a.asset_id, mode) as Array<Record<string, unknown>>;

      const actualRoute = moves.map((m) => String(m.to_zone_name || 'Unknown'));
      const firstTs = moves[0]?.transition_ts_utc ? new Date(String(moves[0].transition_ts_utc)).getTime() : Date.now();
      const elapsedSec = Math.max(0, Math.round((Date.now() - firstTs) / 1000));
      return {
        asset_id: a.asset_id,
        asset_name: a.name,
        asset_type: a.asset_type,
        current_zone_name: a.current_zone_name,
        workflow_id: a.workflow_id,
        workflow_status: a.workflow_status,
        anomaly_status: a.anomaly_status,
        actual_route: actualRoute,
        moves,
        elapsed_sec: elapsedSec,
      };
    });

    res.json({
      workflows: workflows.map((w) => ({
        ...w,
        expected_sequence: JSON.parse(String(w.expected_sequence_json)),
        expected_dwell: JSON.parse(String(w.expected_dwell_json)),
        is_active: Boolean(w.is_active),
      })),
      assetJourneys,
    });
  });

  router.post('/workflows', requirePermission('write:zones'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const b = req.body || {};
    if (!b.name || !Array.isArray(b.expected_sequence) || b.expected_sequence.length < 2) {
      return res.status(400).json({ error: 'name and expected_sequence (at least 2 zones) are required' });
    }
    const now = new Date().toISOString();
    const startZone = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(b.expected_sequence[0], mode) as { id: number } | undefined;
    const endZone = db.prepare('SELECT id FROM zones WHERE name = ? AND data_mode = ?').get(b.expected_sequence[b.expected_sequence.length - 1], mode) as { id: number } | undefined;

    const result = db
      .prepare(
        `INSERT INTO workflows (name, asset_type, start_zone_id, destination_zone_id, expected_sequence_json, expected_dwell_json, max_duration_sec, sla_threshold_sec, is_active, data_mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        String(b.name).trim(),
        b.asset_type || 'All',
        startZone?.id ?? null,
        endZone?.id ?? null,
        JSON.stringify(b.expected_sequence),
        JSON.stringify(b.expected_dwell || { Receiving: 180, Storage: 300, Dispatch: 120 }),
        Number(b.max_duration_sec || 900),
        Number(b.sla_threshold_sec || 720),
        mode,
        now
      );
    logAudit({ user: req.user, action: 'CREATE_WORKFLOW', resourceType: 'workflow', resourceId: String(result.lastInsertRowid), details: b, ip: req.ip, dataMode: mode });
    res.status(201).json({ id: result.lastInsertRowid });
  });

  // ---------------- ANOMALIES & OPERATOR ACTIONS ----------------
  router.get('/anomalies', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const rows = db
      .prepare(
        `SELECT an.*, cz.name as current_zone_name, ez.name as expected_zone_name, u.username as assigned_to_username
         FROM anomalies an
         LEFT JOIN zones cz ON cz.id = an.current_zone_id
         LEFT JOIN zones ez ON ez.id = an.expected_zone_id
         LEFT JOIN users u ON u.id = an.assigned_to_user_id
         WHERE an.data_mode = ?
         ORDER BY an.detection_ts_utc DESC LIMIT 200`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const actions = db
      .prepare("SELECT * FROM operator_actions WHERE entity_type = 'anomaly' AND data_mode = ? ORDER BY created_at_utc DESC LIMIT 100")
      .all(mode);

    const observationCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE data_mode = ? AND is_duplicate = 0')
        .get(mode) as { c: number }
    ).c;
    const systemStatus = getSystemStatusSummary(mode, false);

    const movementEvidence = db
      .prepare(
        `SELECT COUNT(*) AS sample_size, MIN(transition_ts_utc) AS first_observed_utc, MAX(transition_ts_utc) AS last_observed_utc
         FROM movement_history WHERE data_mode = ? AND from_zone_id IS NOT NULL
           AND to_zone_id IS NOT NULL AND from_zone_id <> to_zone_id AND transition_ts_utc <= ?`
      )
      .get(mode, new Date().toISOString()) as {
      sample_size: number;
      first_observed_utc: string | null;
      last_observed_utc: string | null;
    };

    const calculatedAtUtc = new Date().toISOString();
    const analyticsMeta = {
      source: mode === 'DEMO' ? 'SIMULATED' : 'REAL',
      sampleSize: movementEvidence?.sample_size ?? 0,
      windowStartUtc: movementEvidence?.first_observed_utc ?? null,
      windowEndUtc: movementEvidence?.last_observed_utc ?? null,
      calculatedAtUtc,
      available: observationCount > 0,
      unavailableReason:
        observationCount === 0
          ? 'No BLE observations received in this mode yet; anomaly detection awaits telemetry.'
          : null,
    };

    res.json({
      anomalies: rows.map((r) => ({
        ...r,
        severity: normalizeSeverity(String(r.severity || 'Medium')),
        expected_route: JSON.parse(String(r.expected_route_json)),
        actual_route: JSON.parse(String(r.actual_route_json)),
        supporting_obs: JSON.parse(String(r.supporting_obs_json)),
      })),
      operatorActions: actions,
      methodology: {
        enabled: getSetting<boolean>('ai.anomalyDetectionEnabled', true),
        threshold: getSetting<number>('ai.anomalyThreshold', WORKFLOW_ANOMALY_DEFAULT_SCORE),
      },
      observationCount,
      movementEvidence,
      analyticsMeta,
      markovSummary: initializeMarkovModel(mode),
      systemStatus,
      dataSufficiency: gatewayApiService.getDataSufficiencyReport(mode, observationCount),
    });
  });

  router.post('/anomalies/:anomalyUid/action', requirePermission('write:anomalies'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { anomalyUid } = req.params;
    const { action, comment, assigned_to_user_id } = req.body || {};
    const validActions: Record<string, string> = {
      acknowledge: 'Acknowledged',
      investigate: 'Under Investigation',
      resolve: 'Resolved',
      dismiss: 'Dismissed',
      comment: '',
      assign: '',
    };
    if (!(action in validActions)) {
      return res.status(400).json({ error: 'Unsupported operator action' });
    }

    const existing = db
      .prepare('SELECT * FROM anomalies WHERE anomaly_uid = ? AND data_mode = ?')
      .get(anomalyUid, mode) as { id: number; asset_id: string; status: string } | undefined;
    if (!existing) return res.status(404).json({ error: 'Anomaly not found' });

    const nextStatus = validActions[action] || existing.status;
    db.prepare(
      `UPDATE anomalies SET
         status = ?,
         assigned_to_user_id = COALESCE(?, assigned_to_user_id),
         resolution_note = COALESCE(?, resolution_note)
       WHERE anomaly_uid = ? AND data_mode = ?`
    ).run(
      nextStatus,
      assigned_to_user_id ?? null,
      action === 'resolve' || action === 'dismiss' ? comment || action : null,
      anomalyUid,
      mode
    );

    if (nextStatus === 'Resolved' || nextStatus === 'Dismissed') {
      const remaining = db.prepare(`SELECT MAX(anomaly_score) AS score FROM anomalies
        WHERE asset_id = ? AND data_mode = ? AND status NOT IN ('Resolved', 'Dismissed')`)
        .get(existing.asset_id, mode) as { score: number | null };
      db.prepare('UPDATE assets SET anomaly_status = ?, anomaly_score = ? WHERE asset_id = ? AND data_mode = ?')
        .run(remaining.score === null ? 'Normal' : 'Anomaly', remaining.score ?? 0, existing.asset_id, mode);
    }

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO operator_actions (entity_type, entity_id, action_type, actor_user_id, actor_username, comment, metadata_json, created_at_utc, data_mode)
       VALUES ('anomaly', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(anomalyUid, action, req.user?.userId ?? null, req.user?.username ?? 'operator', comment || null, JSON.stringify({ nextStatus, assigned_to_user_id }), now, mode);

    logAudit({ user: req.user, action: `ANOMALY_${action.toUpperCase()}`, resourceType: 'anomaly', resourceId: anomalyUid, details: { comment, nextStatus }, ip: req.ip, dataMode: mode });
    res.json({ status: nextStatus, updated: true });
  });

  // ---------------- ETA & CONGESTION ----------------
  router.get('/eta', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const etaModel = db
      .prepare("SELECT status, is_active FROM model_versions WHERE version = 'eta-baseline-v1.1'")
      .get() as { status: string; is_active: number } | undefined;
    const enabled =
      getSetting<boolean>('ai.etaPredictionEnabled', true) &&
      (etaModel ? (Boolean(etaModel.is_active) && etaModel.status !== 'Archived') : true);
    const minCompletedCycles = Math.max(1, Math.round(getSetting<number>('ai.etaMinCompletedCycles', 20)));
    const completedCyclesCount = countCompletedCycles(mode);

    const rows = db
      .prepare(
        `SELECT e.*, a.name as asset_name, a.asset_type, a.zone_entered_at_utc, a.zone_confidence AS asset_zone_confidence, z.name as current_zone_name
         FROM eta_predictions e
         JOIN assets a ON a.asset_id = e.asset_id AND a.data_mode = e.data_mode
         LEFT JOIN zones z ON z.id = e.current_zone_id
         WHERE e.data_mode = ?
         ORDER BY e.predicted_dispatch_sec DESC`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const etaHistoryStats = db
      .prepare(
        `SELECT COUNT(*) as sample_size, MIN(transition_ts_utc) as min_ts, MAX(transition_ts_utc) as max_ts
         FROM movement_history
         WHERE data_mode = ? AND dwell_in_prev_sec > 0`
      )
      .get(mode) as { sample_size: number; min_ts: string | null; max_ts: string | null };
    const latestEtaCalc =
      rows.length > 0
        ? rows
            .map((r) => String(r.updated_at_utc || ''))
            .filter(Boolean)
            .sort()
            .pop() || new Date().toISOString()
        : new Date().toISOString();
    const usableEtaCount = rows.filter((r) => !r.is_data_insufficient && Number(r.predicted_dispatch_sec) >= 0).length;

    const analyticsMeta = {
      source: mode === 'DEMO' ? 'SIMULATED' : 'REAL',
      sampleSize: etaHistoryStats.sample_size > 0 ? etaHistoryStats.sample_size : rows.length,
      windowStartUtc: etaHistoryStats.min_ts,
      windowEndUtc: etaHistoryStats.max_ts,
      calculatedAtUtc: latestEtaCalc,
      available: enabled && usableEtaCount > 0,
      unavailableReason: !enabled
        ? 'Dispatch ETA estimation is disabled in Settings.'
        : rows.length === 0
        ? 'No active tracked assets with mapped zone telemetry yet.'
        : usableEtaCount === 0
        ? 'Waiting for assets in mapped warehouse zones to generate ETA estimates.'
        : null,
    };

    res.json({
      predictions: rows.map(({ model_version, feature_snapshot_json, asset_zone_confidence, ...r }) => {
        const features = JSON.parse(String(feature_snapshot_json || '{}'));
        return {
          ...r,
          is_baseline_estimate: Boolean(r.is_baseline_estimate),
          is_data_insufficient: Boolean(r.is_data_insufficient),
          training_sample_count: Number(features.trainingSampleCount ?? 0),
          stage_sample_count: Number(features.stageSampleCount ?? 0),
          receiving_stage_forecast: mode === 'LIVE' ? (features.receivingStageForecast ?? null) : null,
          ...(mode === 'LIVE' ? {
            conditional_on_zone: !r.is_data_insufficient && Number(asset_zone_confidence ?? 0) < OPERATOR_ZONE_CONFIDENCE_FLOOR,
          } : {}),
        };
      }),
      dataSufficiency: gatewayApiService.getDataSufficiencyReport(mode),
      analyticsMeta,
      config: {
        enabled,
        modelStatus: etaModel?.status || 'Baseline',
        minCompletedCycles,
        completedCyclesCount,
        queueLoadThreshold: getSetting<number>('ai.etaQueueLoadThreshold', 2),
        queuePenaltyPerAsset: getSetting<number>('ai.etaQueuePenaltyPerAsset', 0.14),
        uncertaintyFactor: getSetting<number>('ai.etaUncertaintyFactor', 0.25),
        slaWarningRatio: getSetting<number>('ai.etaSlaWarningRatio', 0.85),
      },
    });
  });

  router.get('/congestion', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    updateCongestionSnapshot(mode);

    const congModel = db
      .prepare("SELECT status, is_active FROM model_versions WHERE version = 'congestion-queue-v0.9'")
      .get() as { status: string; is_active: number } | undefined;
    const enabled =
      getSetting<boolean>('ai.congestionForecastEnabled', true) &&
      (congModel ? (Boolean(congModel.is_active) && congModel.status !== 'Archived') : true);

    const latest = db
      .prepare(
        `SELECT cp.*, z.name as zone_name, z.zone_code FROM congestion_predictions cp
         JOIN zones z ON z.id = cp.zone_id
         WHERE cp.data_mode = ?
           AND cp.id IN (SELECT MAX(id) FROM congestion_predictions WHERE data_mode = ? GROUP BY zone_id)
         ORDER BY z.zone_code ASC`
      )
      .all(mode, mode) as Array<Record<string, unknown>>;

    const history = db
      .prepare(
        `SELECT cp.*, z.name as zone_name FROM congestion_predictions cp
         JOIN zones z ON z.id = cp.zone_id
         WHERE cp.data_mode = ?
         ORDER BY cp.ts_utc DESC LIMIT 60`
      )
      .all(mode);

    // P1 Modular Asset Utilization & Route Recommendations
    const assets = db
      .prepare(
        `SELECT a.*, z.name as current_zone_name,
                (SELECT COUNT(*) FROM movement_history m WHERE m.asset_id = a.asset_id AND m.data_mode = a.data_mode) as move_count
         FROM assets a
         LEFT JOIN zones z ON z.id = a.current_zone_id
         WHERE a.data_mode = ?`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const utilization = assets.map((a) => {
      const moveCount = Number(a.move_count);
      const enteredMs = a.zone_entered_at_utc ? new Date(String(a.zone_entered_at_utc)).getTime() : 0;
      const dwell = enteredMs > 0 ? Math.round((Date.now() - enteredMs) / 1000) : 0;
      const status = dwell > 450 && a.current_zone_name !== 'Dispatch' ? 'Idle / Bottlenecked' : moveCount >= 4 ? 'High Utilization' : 'Balanced';
      return {
        asset_id: a.asset_id,
        name: a.name,
        current_zone: a.current_zone_name || 'Unobserved',
        transitions: moveCount,
        current_dwell_sec: dwell,
        utilization_status: status,
        recommendation: status === 'Idle / Bottlenecked' ? `Redeploy or expedite ${a.asset_id} from ${a.current_zone_name}.` : 'Nominal turnaround.',
      };
    });

    const lookbackMinutes = Math.max(1, Math.min(240, Math.round(getSetting<number>('ai.congestionLookbackMinutes', 15))));
    const windowEndUtc = new Date().toISOString();
    const windowStartUtc = new Date(Date.now() - lookbackMinutes * 60_000).toISOString();
    const recentMovesInWindow = (
      db
        .prepare(
          `SELECT COUNT(*) as c FROM movement_history
           WHERE data_mode = ? AND transition_ts_utc >= ? AND transition_ts_utc <= ?`
        )
        .get(mode, windowStartUtc, windowEndUtc) as { c: number }
    ).c;
    const observedAssetsCount = assets.filter((a) => a.current_zone_id !== null).length;
    const totalObsInMode = (
      db.prepare('SELECT COUNT(*) as c FROM telemetry_ble_observations WHERE data_mode = ? AND is_duplicate = 0').get(mode) as { c: number }
    ).c;
    const latestCalcUtc =
      latest.length > 0
        ? latest
            .map((c) => String(c.ts_utc || ''))
            .filter(Boolean)
            .sort()
            .pop() || windowEndUtc
        : windowEndUtc;
    const congestionSampleSize = recentMovesInWindow > 0 ? recentMovesInWindow : observedAssetsCount;

    const analyticsMeta = {
      source: mode === 'DEMO' ? 'SIMULATED' : 'REAL',
      sampleSize: congestionSampleSize,
      windowStartUtc: totalObsInMode > 0 ? windowStartUtc : null,
      windowEndUtc: totalObsInMode > 0 ? windowEndUtc : null,
      calculatedAtUtc: latestCalcUtc,
      available: enabled && latest.length > 0 && totalObsInMode > 0,
      unavailableReason: !enabled
        ? 'Zone Congestion forecasting is disabled in Settings.'
        : totalObsInMode === 0
        ? 'No telemetry observations received in this mode yet.'
        : latest.length === 0
        ? 'No active warehouse zones configured.'
        : null,
      basis: `${lookbackMinutes}m_lookback_window`,
    };

    res.json({
      current: latest.map(({ model_version, ...c }) => {
        const flowHistory = learnZoneFlow(mode, Number(c.zone_id), Date.parse(String(c.ts_utc)), lookbackMinutes);
        return {
          ...c,
          contributing_assets: JSON.parse(String(c.contributing_assets_json || '[]')),
          is_simulated_forecast: Boolean(c.is_simulated_forecast),
          historical_days: flowHistory.days,
          historical_windows: flowHistory.windows,
        };
      }),
      history,
      utilization,
      analyticsMeta,
      config: {
        enabled,
        modelStatus: congModel?.status || 'Experimental',
        lookbackMinutes,
        moderateOccupancy: getSetting<number>('ai.congestionModerateOccupancy', 2),
        highOccupancy: getSetting<number>('ai.congestionHighOccupancy', 3),
        criticalOccupancy: getSetting<number>('ai.congestionCriticalOccupancy', 4),
        criticalForecast10m: getSetting<number>('ai.congestionCriticalForecast10m', 5),
      },
    });
  });

  // ---------------- EVENTS & DATA EXPLORER ----------------
  router.get('/events', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const limit = Math.min(200, Math.max(10, Number(req.query.limit || 100)));
    const search = String(req.query.search || '').trim().toLowerCase();
    const typeFilter = String(req.query.type || 'ALL');

    const normEvents = db
      .prepare(
        `SELECT n.event_uid as event_id, n.ts_utc as timestamp,
                CASE WHEN n.transition_label LIKE '%->%' THEN 'Zone Transition' ELSE 'Asset Movement' END as event_type,
                n.asset_id, n.beacon_id, n.gateway_id, z.name as zone,
                n.transition_label || ' (conf ' || ROUND(n.zone_confidence * 100) || '%)' as description,
                CASE WHEN n.data_mode = 'DEMO' THEN 'Demo Simulator' ELSE 'Live Gateway' END as source,
                n.data_mode, n.zone_probabilities_json as raw_json
         FROM normalized_events n
         LEFT JOIN zones z ON z.id = n.estimated_zone_id
         WHERE n.data_mode = ?
         ORDER BY n.ts_utc DESC LIMIT ?`
      )
      .all(mode, limit) as Array<Record<string, unknown>>;

    const anomEvents = db
      .prepare(
        `SELECT an.anomaly_uid as event_id, an.detection_ts_utc as timestamp,
                'Anomaly Detected' as event_type,
                an.asset_id, NULL as beacon_id, NULL as gateway_id, z.name as zone,
                an.anomaly_type || ': ' || an.explanation as description,
                'Route Anomaly Detection' as source, an.data_mode, an.supporting_obs_json as raw_json
         FROM anomalies an
         LEFT JOIN zones z ON z.id = an.current_zone_id
         WHERE an.data_mode = ?
         ORDER BY an.detection_ts_utc DESC LIMIT 50`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const opEvents = db
      .prepare(
        `SELECT 'ACT-' || id as event_id, created_at_utc as timestamp,
                'Operator Action' as event_type,
                entity_id as asset_id, NULL as beacon_id, NULL as gateway_id, NULL as zone,
                action_type || ' by ' || actor_username || COALESCE(' — ' || comment, '') as description,
                actor_username as source, data_mode, COALESCE(metadata_json, '{}') as raw_json
         FROM operator_actions WHERE data_mode = ?
         ORDER BY created_at_utc DESC LIMIT 50`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const alertEvents = db
      .prepare(
        `SELECT alert_uid as event_id, created_at_utc as timestamp,
                CASE WHEN alert_type LIKE '%Gateway%' THEN 'Gateway Status' WHEN alert_type LIKE '%Battery%' THEN 'Battery Warning' ELSE 'Alert Created' END as event_type,
                asset_id, beacon_id, gateway_id, NULL as zone,
                title || ' — ' || message as description,
                'Alert Engine' as source, data_mode, '{}' as raw_json
         FROM alerts WHERE data_mode = ?
         ORDER BY created_at_utc DESC LIMIT 50`
      )
      .all(mode) as Array<Record<string, unknown>>;

    const bleHistoryEvents = db
      .prepare(
        `SELECT 'BLE-' || r.id as event_id, r.ts_utc as timestamp,
                'BLE Telemetry' as event_type,
                a.asset_id, r.beacon_id, r.gateway_id,
                (SELECT GROUP_CONCAT(z.name, ', ')
                 FROM gateway_zones gz
                 JOIN zones z ON z.id = gz.zone_id AND z.data_mode = gz.data_mode
                 WHERE gz.gateway_id = r.gateway_id AND gz.data_mode = r.data_mode) as zone,
                'Tag ' || r.beacon_id || ' observed via ' || r.gateway_id || ' (' || r.rssi_dbm || ' dBm)' ||
                  CASE WHEN r.source_endpoint IS NOT NULL THEN ' [' || r.source_endpoint || ']' ELSE '' END as description,
                COALESCE(r.source_endpoint, CASE WHEN r.data_mode = 'DEMO' THEN 'Demo Simulator' ELSE 'Gateway API' END) as source,
                r.data_mode, r.payload_json as raw_json
         FROM telemetry_ble_observations r
         LEFT JOIN assets a ON a.beacon_id = r.beacon_id AND a.data_mode = r.data_mode
         WHERE r.data_mode = ? AND r.is_duplicate = 0
         ORDER BY r.ts_utc DESC LIMIT ?`
      )
      .all(mode, limit) as Array<Record<string, unknown>>;

    let merged = [...normEvents, ...anomEvents, ...opEvents, ...alertEvents, ...bleHistoryEvents].sort(
      (a, b) => new Date(String(b.timestamp)).getTime() - new Date(String(a.timestamp)).getTime()
    );

    if (typeFilter !== 'ALL') {
      merged = merged.filter((e) => e.event_type === typeFilter);
    }
    if (search) {
      merged = merged.filter((e) =>
        `${e.event_id} ${e.event_type} ${e.asset_id || ''} ${e.beacon_id || ''} ${e.gateway_id || ''} ${e.zone || ''} ${e.description}`
          .toLowerCase()
          .includes(search)
      );
    }

    res.json({ events: merged.slice(0, limit) });
  });

  router.get('/explorer', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const requestedLimit = Number(req.query.limit ?? 60);
    const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(10, Math.trunc(requestedLimit))) : 60;
    const boundaries = [req.query.rawFrom, req.query.rawBefore];
    if (boundaries.some(value => value !== undefined && (
      typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value))
    ))) {
      return res.status(400).json({ error: 'Use UTC timestamps for the raw BLE observation range.' });
    }
    const [from, before] = boundaries.map(value => typeof value === 'string' ? new Date(value).toISOString() : null);
    if (from && before && from >= before) {
      return res.status(400).json({ error: 'The end of the range must be after its start.' });
    }

    const rawObservations = db
      .prepare(`SELECT * FROM telemetry_ble_observations WHERE data_mode = ?
        ${from ? 'AND ts_utc >= ?' : ''}
        ${before ? 'AND ts_utc < ?' : ''}
        ORDER BY ts_utc DESC, id DESC LIMIT ?`)
      .all(mode, ...[from, before].filter(Boolean), limit);

    const normalizedEvents = db
      .prepare(
        `SELECT n.*, z.name as estimated_zone_name FROM normalized_events n
         LEFT JOIN zones z ON z.id = n.estimated_zone_id
         WHERE n.data_mode = ? ORDER BY n.ts_utc DESC LIMIT ?`
      )
      .all(mode, limit);

    const aiInference = db
      .prepare(
        `SELECT a.asset_id, a.anomaly_score, a.anomaly_status, s.zone_probabilities_json, s.confidence, s.uncertainty_reason,
                e.predicted_dispatch_sec, e.interval_low_sec, e.interval_high_sec, e.delay_risk, e.sla_status, e.is_data_insufficient, e.updated_at_utc
         FROM assets a
         LEFT JOIN asset_zone_states s ON s.asset_id = a.asset_id AND s.data_mode = a.data_mode
         LEFT JOIN eta_predictions e ON e.asset_id = a.asset_id AND e.data_mode = a.data_mode
         WHERE a.data_mode = ?`
      )
      .all(mode);

    const uhfObservations = db
      .prepare('SELECT * FROM uhf_rfid_observations WHERE data_mode = ? ORDER BY received_at_utc DESC, id DESC LIMIT ?')
      .all(mode, limit);

    res.json({ rawObservations, normalizedEvents, aiInference, uhfObservations });
  });

  // ---------------- EXTERNAL GATEWAY REST API & LIVE TELEMETRY STREAM ----------------
  router.get('/live-tracking/stream', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const limit = Math.min(500, Math.max(20, Number(req.query.limit || 300)));
    if (mode === 'DEMO') {
      return res.json({
        dataMode: 'DEMO',
        tags: [],
        endpoints: [],
        dataSufficiency: gatewayApiService.getDataSufficiencyReport('DEMO'),
      });
    }
    const tags = gatewayApiService.getLiveObservedTags(limit);
    const endpoints = gatewayApiService.getAllEndpointStatuses();
    return res.json({
      dataMode: 'LIVE',
      tags,
      endpoints,
      dataSufficiency: gatewayApiService.getDataSufficiencyReport('LIVE'),
    });
  });

  router.get('/gateway-api/status', (_req: AuthedRequest, res: Response) => {
    res.json({
      config: gatewayApiService.getSafeConfig(),
      endpoints: gatewayApiService.getAllEndpointStatuses(),
      dataSufficiency: gatewayApiService.getDataSufficiencyReport('LIVE'),
    });
  });

  router.put('/gateway-api/config', requirePermission('write:gateways'), (req: AuthedRequest, res: Response) => {
    try {
      const updated = gatewayApiService.updateConfig(req.body || {});
      logAudit({
        user: req.user,
        action: 'UPDATE_GATEWAY_API_CONFIG',
        resourceType: 'gateway_api',
        details: {
          base_url: updated.base_url,
          timeout_ms: updated.timeout_ms,
          poll_interval_ms: updated.poll_interval_ms,
          auto_poll_enabled: updated.auto_poll_enabled,
          auth_type: updated.auth_type,
        },
        ip: req.ip,
        dataMode: 'LIVE',
      });
      res.json({ config: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Gateway API configuration' });
    }
  });

  router.get('/gateway-api/raw/:endpointKey', (req: AuthedRequest, res: Response) => {
    const key = req.params.endpointKey as GatewayApiEndpointKey;
    if (!['ble_latest', 'ble_history'].includes(key)) {
      return res.status(400).json({ error: 'Invalid endpoint key' });
    }
    const raw = gatewayApiService.getRawEndpointResponse(key);
    res.json({ endpoint_key: key, raw_response_json: raw });
  });

  router.post('/gateway-api/test/:endpointKey', requirePermission('write:gateways'), async (req: AuthedRequest, res: Response) => {
    const key = req.params.endpointKey;
    const ingest = req.body?.ingest !== false;
    const validKeys: GatewayApiEndpointKey[] = ['ble_latest', 'ble_history'];

    if (key === 'all') {
      const results = [];
      for (const k of validKeys) {
        results.push(await gatewayApiService.fetchAndProcessEndpoint(k, { ingest }));
      }
      return res.json({
        results,
        endpoints: gatewayApiService.getAllEndpointStatuses(),
        dataSufficiency: gatewayApiService.getDataSufficiencyReport('LIVE'),
      });
    }

    if (!validKeys.includes(key as GatewayApiEndpointKey)) {
      return res.status(400).json({ error: 'Unknown endpointKey. Expected ble_latest, ble_history, or all.' });
    }

    const result = await gatewayApiService.fetchAndProcessEndpoint(key as GatewayApiEndpointKey, { ingest });
    logAudit({
      user: req.user,
      action: 'TEST_GATEWAY_API_ENDPOINT',
      resourceType: 'gateway_api',
      resourceId: key,
      details: { status: result.status, http_status: result.http_status, records_received: result.records_received },
      ip: req.ip,
      dataMode: 'LIVE',
    });
    return res.json({
      result,
      endpoints: gatewayApiService.getAllEndpointStatuses(),
      dataSufficiency: gatewayApiService.getDataSufficiencyReport('LIVE'),
    });
  });

  router.post('/gateway-api/refresh', async (req: AuthedRequest, res: Response) => {
    const includeHistory = req.body?.includeHistory !== false;
    const out = await gatewayApiService.refreshAllEndpoints(includeHistory);
    return res.json({
      ...out,
      endpoints: gatewayApiService.getAllEndpointStatuses(),
      dataSufficiency: gatewayApiService.getDataSufficiencyReport('LIVE'),
    });
  });

  // ---------------- ALERTS ----------------
  router.get('/alerts', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const alerts = db.prepare('SELECT * FROM alerts WHERE data_mode = ? ORDER BY created_at_utc DESC LIMIT 100').all(mode) as Array<Record<string, unknown>>;
    res.json({
      alerts: alerts.map((a) => ({
        ...a,
        severity: normalizeAlertSeverity(String(a.severity || 'Low')),
      })),
      ...(req.query.includeStatus === 'false' ? {} : { systemStatus: getSystemStatusSummary(mode, false) }),
    });
  });

  router.post('/alerts/:alertUid/action', requirePermission('write:anomalies'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { alertUid } = req.params;
    const { action, assigned_to_user_id } = req.body || {};
    const now = new Date().toISOString();

    if (action === 'acknowledge') {
      db.prepare(
        "UPDATE alerts SET status = 'Acknowledged', acknowledged_by = ?, acknowledged_at_utc = ? WHERE alert_uid = ? AND data_mode = ?"
      ).run(req.user?.username ?? 'operator', now, alertUid, mode);
    } else if (action === 'resolve') {
      db.prepare("UPDATE alerts SET status = 'Resolved' WHERE alert_uid = ? AND data_mode = ?").run(alertUid, mode);
    } else if (action === 'assign' && assigned_to_user_id) {
      db.prepare('UPDATE alerts SET assigned_to_user_id = ? WHERE alert_uid = ? AND data_mode = ?').run(Number(assigned_to_user_id), alertUid, mode);
    }
    res.json({ updated: true });
  });

  // ---------------- REPORTS ----------------
  router.get('/reports/:reportType', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { reportType } = req.params;
    const { assetId, zoneName } = req.query;

    let rows: unknown[] = [];
    switch (reportType) {
      case 'asset-movement':
        rows = db
          .prepare(
            `SELECT m.id, m.asset_id, fz.name as from_zone, tz.name as to_zone, m.transition_ts_utc, m.dwell_in_prev_sec, m.confidence, m.is_expected
             FROM movement_history m
             LEFT JOIN zones fz ON fz.id = m.from_zone_id
             LEFT JOIN zones tz ON tz.id = m.to_zone_id
             WHERE m.data_mode = ? ORDER BY m.transition_ts_utc DESC LIMIT 500`
          )
          .all(mode);
        break;
      case 'workflow-performance':
        rows = db
          .prepare(
            `SELECT a.asset_id, a.name, a.asset_type, z.name as current_zone, a.workflow_status, a.anomaly_status,
                    CASE WHEN e.is_data_insufficient = 1 OR e.predicted_dispatch_sec < 0 THEN 'Data Insufficient' ELSE CAST(e.predicted_dispatch_sec AS TEXT) END as predicted_dispatch_sec,
                    e.sla_status
             FROM assets a
             LEFT JOIN zones z ON z.id = a.current_zone_id
             LEFT JOIN eta_predictions e ON e.asset_id = a.asset_id AND e.data_mode = a.data_mode
             WHERE a.data_mode = ?`
          )
          .all(mode);
        break;
      case 'zone-occupancy':
        rows = db
          .prepare(
            `SELECT z.zone_code, z.name, z.zone_type, COUNT(a.id) as current_assets, z.expected_dwell_sec, z.max_dwell_sec
             FROM zones z LEFT JOIN assets a ON a.current_zone_id = z.id AND a.data_mode = z.data_mode
             WHERE z.data_mode = ? GROUP BY z.id`
          )
          .all(mode);
        break;
      case 'dwell-time':
        rows = db
          .prepare(
            `SELECT m.asset_id, fz.name as zone_name, ROUND(AVG(m.dwell_in_prev_sec)) as avg_dwell_sec, MAX(m.dwell_in_prev_sec) as max_dwell_sec, COUNT(*) as transitions
             FROM movement_history m JOIN zones fz ON fz.id = m.from_zone_id
             WHERE m.data_mode = ? AND m.dwell_in_prev_sec > 0 GROUP BY m.asset_id, fz.name`
          )
          .all(mode);
        break;
      case 'anomalies':
        rows = db
          .prepare(
            `SELECT an.anomaly_uid, an.asset_id, an.anomaly_type, an.severity, an.status, an.anomaly_score, an.markov_score, an.rules_score, an.detection_ts_utc, cz.name as current_zone
             FROM anomalies an LEFT JOIN zones cz ON cz.id = an.current_zone_id
             WHERE an.data_mode = ? ORDER BY an.detection_ts_utc DESC LIMIT 500`
          )
          .all(mode);
        break;
      case 'eta-delay':
        rows = db
          .prepare(
            `SELECT e.asset_id, z.name as current_zone,
                    CASE WHEN e.is_data_insufficient = 1 OR e.predicted_dispatch_sec < 0 THEN 'Data Insufficient' ELSE CAST(e.predicted_dispatch_sec AS TEXT) END as predicted_dispatch_sec,
                    CASE WHEN e.is_data_insufficient = 1 OR e.predicted_dispatch_sec < 0 THEN '—' ELSE CAST(e.interval_low_sec AS TEXT) END as interval_low_sec,
                    CASE WHEN e.is_data_insufficient = 1 OR e.predicted_dispatch_sec < 0 THEN '—' ELSE CAST(e.interval_high_sec AS TEXT) END as interval_high_sec,
                    e.delay_risk, e.sla_status, e.reason, e.updated_at_utc
             FROM eta_predictions e LEFT JOIN zones z ON z.id = e.current_zone_id
             WHERE e.data_mode = ?`
          )
          .all(mode);
        break;
      case 'gateway-health':
        rows = db
          .prepare(
            `SELECT g.gateway_id, g.name, g.protocol, g.status,
                    COALESCE(
                      (SELECT GROUP_CONCAT(z.name, ', ')
                       FROM gateway_zones gz
                       JOIN zones z ON z.id = gz.zone_id AND z.data_mode = gz.data_mode
                       WHERE gz.gateway_id = g.gateway_id AND gz.data_mode = g.data_mode),
                      z.name
                    ) as assigned_zone,
                    g.obs_per_min, g.last_heartbeat_utc, g.last_data_utc, g.connection_error
             FROM gateways g LEFT JOIN zones z ON z.id = g.assigned_zone_id
             WHERE g.data_mode = ?`
          )
          .all(mode);
        break;
      case 'beacon-battery':
        rows = db
          .prepare(
            `SELECT b.beacon_id, b.device_model, b.battery_level, b.status, b.signal_status, b.last_rssi, b.last_seen_utc, a.asset_id as assigned_asset, z.name as current_zone
             FROM beacons b LEFT JOIN assets a ON a.beacon_id = b.beacon_id AND a.data_mode = b.data_mode
             LEFT JOIN zones z ON z.id = a.current_zone_id AND z.data_mode = b.data_mode
             WHERE b.data_mode = ?`
          )
          .all(mode);
        break;
      default:
        rows = db
          .prepare('SELECT id, username, action, resource_type, resource_id, data_mode, created_at_utc FROM audit_logs WHERE data_mode = ? ORDER BY created_at_utc DESC LIMIT 300')
          .all(mode);
        break;
    }

    let filtered = rows as Array<Record<string, unknown>>;
    if (reportType === 'gateway-health') {
      const connectivity = getSystemStatusSummary(mode, false);
      const detailsById = new Map(connectivity.gateways.map((gateway) => [gateway.gateway_id, gateway]));
      const mappings = getGatewayZonesMap(mode);
      filtered = filtered
        .filter((row) => !zoneName || zoneName === 'ALL' ||
          mappings.get(String(row.gateway_id))?.some((zone) => zone.zone_name === zoneName))
        .map((row) => {
          const detail = detailsById.get(String(row.gateway_id));
          return {
            ...row,
            status: detail?.status ?? 'Disabled',
            offline_threshold_sec: mode === 'LIVE' ? detail?.offline_threshold_sec ?? null : null,
          };
        });
    }
    if (assetId && assetId !== 'ALL') {
      filtered = filtered.filter((r) => r.asset_id === assetId || r.assigned_asset === assetId);
    }
    if (reportType !== 'gateway-health' && zoneName && zoneName !== 'ALL') {
      filtered = filtered.filter((r) => r.current_zone === zoneName || r.zone_name === zoneName || r.to_zone === zoneName || r.name === zoneName);
    }
    res.json({
      reportType,
      dataMode: mode,
      generatedAtUtc: new Date().toISOString(),
      rows: filtered,
      ...(reportType === 'beacon-battery' ? { batteryThresholds: getBatteryThresholds() } : {}),
    });
  });

  // ---------------- SETTINGS, MODELS & USERS ----------------
  router.get('/settings/presentation', (_req, res) => {
    const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(presentationKey) as
      { value_json: string } | undefined;
    res.vary('Authorization').set('Cache-Control', 'private, no-cache')
      .json({ presentation: readPresentation(row ? JSON.parse(row.value_json) : null) ?? defaultPresentation });
  });

  const retentionTables = [
    ['raw_ble_observations', 'ts_utc < ?'],
    ['normalized_events', 'ts_utc < ?'],
    ['movement_history', 'transition_ts_utc < ?'],
    ['audit_logs', 'created_at_utc < ?'],
    ['anomalies', "detection_ts_utc < ? AND status IN ('Resolved', 'Dismissed')"],
  ] as const;

  router.post('/settings/retention', (req: AuthedRequest, res: Response) => {
    const role = db.prepare('SELECT r.name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.is_active = 1')
      .get(req.user?.userId ?? null) as { name: string } | undefined;
    if (role?.name !== 'Administrator') {
      return res.status(403).json({ error: 'Only an administrator can manage historical deletion.' });
    }
    const { days, mode, confirm } = req.body ?? {};
    if (!Number.isInteger(days) || days < 1 || days > 3650 || !['LIVE', 'DEMO'].includes(mode) ||
        mode !== getDataMode(req) || typeof confirm !== 'boolean') {
      return res.status(400).json({ error: 'Use a valid data mode and a whole retention period between 1 and 3650 days.' });
    }
    const latestCutoff = Date.now() - days * 86_400_000;
    const requestedCutoff = typeof req.body.cutoff === 'string' ? Date.parse(req.body.cutoff) : NaN;
    if (confirm && (!Number.isFinite(requestedCutoff) || requestedCutoff > latestCutoff || requestedCutoff < latestCutoff - 600_000)) {
      return res.status(400).json({ error: 'Preview the cleanup again before confirming deletion.' });
    }
    const cutoff = new Date(confirm ? requestedCutoff : latestCutoff).toISOString();
    const counts = db.transaction(() => {
      const results: Record<string, number> = {};
      for (const [table, condition] of retentionTables) {
        const where = `WHERE data_mode = ? AND ${condition}`;
        if (confirm) {
          results[table] = Number(db.prepare(`DELETE FROM ${table} ${where}`).run(mode, cutoff).changes);
        } else {
          const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${where}`).get(mode, cutoff) as { count: number };
          results[table] = Number(row.count);
        }
      }
      if (confirm) {
        bumpDbMutationEpoch();
        logAudit({ user: req.user, action: 'DELETE_OLD_DATA', resourceType: 'retention',
          details: { days, cutoff, counts: results }, ip: req.ip, dataMode: mode });
      }
      return results;
    })();
    res.json({ cutoff, counts });
  });

  router.get('/settings', (_req: AuthedRequest, res: Response) => {
    const settingsRows = db.prepare('SELECT * FROM system_settings').all() as Array<{ key: string; value_json: string; category: string }>;
    const settings: Record<string, unknown> = {};
    for (const s of settingsRows) {
      settings[s.key] = JSON.parse(s.value_json);
    }
    const models = (db.prepare('SELECT * FROM model_versions ORDER BY id ASC').all() as Array<Record<string, unknown>>).map((m) => ({
      ...m,
      is_active: Boolean(m.is_active),
    }));
    res.json({ settings, models });
  });

  router.put('/settings', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const updates = (req.body?.settings || {}) as Record<string, unknown>;
    if (presentationKey in updates) {
      const presentation = readPresentation(updates[presentationKey]);
      if (!presentation) return res.status(400).json({ error: 'Invalid theme or branding settings.' });
      updates[presentationKey] = presentation;
    }
    if ('alerts.criticalBatteryPercent' in updates || 'alerts.lowBatteryPercent' in updates) {
      const saved = getBatteryThresholds();
      const critical = 'alerts.criticalBatteryPercent' in updates ? updates['alerts.criticalBatteryPercent'] : saved.critical;
      const low = 'alerts.lowBatteryPercent' in updates ? updates['alerts.lowBatteryPercent'] : saved.low;
      if (typeof critical !== 'number' || !Number.isInteger(critical) || critical < 1 || critical > 50 ||
          typeof low !== 'number' || !Number.isInteger(low) || low < 5 || low > 80 || low <= critical) {
        return res.status(400).json({ error: 'Use whole percentages. Critical must be 1–50%, and Low must be 5–80% and higher than Critical.' });
      }
    }
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `INSERT INTO system_settings (key, value_json, category, updated_at_utc) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
    );
    for (const [k, v] of Object.entries(updates)) {
      const cat = k.split('.')[0] || 'General';
      stmt.run(k, JSON.stringify(v), cat.charAt(0).toUpperCase() + cat.slice(1), now);
    }

    // Sync enabled flags onto registered model_versions
    const syncPairs: Array<[string, string]> = [
      ['ai.anomalyDetectionEnabled', 'markov-dd-v2.0'],
      ['ai.rulesBaselineEnabled', 'rules-v1.0'],
      ['ai.etaPredictionEnabled', 'eta-baseline-v1.1'],
      ['ai.congestionForecastEnabled', 'congestion-queue-v0.9'],
    ];
    for (const [settingKey, version] of syncPairs) {
      if (settingKey in updates) {
        db.prepare('UPDATE model_versions SET is_active = ? WHERE version = ?').run(updates[settingKey] ? 1 : 0, version);
      }
    }

    let etaUpdated = 0;
    if (Object.keys(updates).some((key) => key !== presentationKey)) {
      etaUpdated = recomputeAllEtaPredictions(mode).updatedCount;
      updateCongestionSnapshot(mode);
      realtimeHub.broadcast('telemetry:updated', { source: 'settings_updated', ts_utc: now }, mode);
    }
    const models = (db.prepare('SELECT * FROM model_versions ORDER BY id ASC').all() as Array<Record<string, unknown>>).map((m) => ({
      ...m,
      is_active: Boolean(m.is_active),
    }));
    const auditUpdates = { ...updates };
    if (presentationKey in auditUpdates) {
      const { logo, ...presentation } = readPresentation(auditUpdates[presentationKey])!;
      auditUpdates[presentationKey] = { ...presentation, customLogo: Boolean(logo) };
    }
    logAudit({ user: req.user, action: 'UPDATE_SETTINGS', resourceType: 'settings', details: auditUpdates, ip: req.ip, dataMode: mode });
    res.json({ updated: true, etaUpdated, models });
  });

  router.put('/models/:version', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const version = String(req.params.version || '').trim();
    const existing = db.prepare('SELECT * FROM model_versions WHERE version = ?').get(version) as Record<string, unknown> | undefined;
    if (!existing) {
      return res.status(404).json({ error: `Model version "${version}" not found.` });
    }

    const allowedStatuses = ['Active', 'Baseline', 'Experimental', 'Archived'] as const;
    const requestedStatus = req.body?.status !== undefined ? String(req.body.status) : String(existing.status);
    if (!allowedStatuses.includes(requestedStatus as (typeof allowedStatuses)[number])) {
      return res.status(400).json({ error: 'Invalid model status. Must be Active, Baseline, Experimental, or Archived.' });
    }
    const nextIsActive = req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : Number(existing.is_active);
    const nextNotes =
      req.body?.calibration_notes !== undefined
        ? String(req.body.calibration_notes).trim()
        : String(existing.calibration_notes || '');

    db.prepare('UPDATE model_versions SET status = ?, is_active = ?, calibration_notes = ? WHERE version = ?').run(
      requestedStatus,
      nextIsActive,
      nextNotes,
      version
    );

    // Sync corresponding AI feature flag in system_settings when toggled
    const now = new Date().toISOString();
    const settingMap: Record<string, string> = {
      'markov-dd-v2.0': 'ai.anomalyDetectionEnabled',
      'rules-v1.0': 'ai.rulesBaselineEnabled',
      'eta-baseline-v1.1': 'ai.etaPredictionEnabled',
      'congestion-queue-v0.9': 'ai.congestionForecastEnabled',
    };
    const mappedSetting = settingMap[version];
    if (mappedSetting) {
      db.prepare(
        `INSERT INTO system_settings (key, value_json, category, updated_at_utc) VALUES (?, ?, 'AI', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
      ).run(mappedSetting, JSON.stringify(Boolean(nextIsActive)), now);
    }

    if (version === 'eta-baseline-v1.1') {
      recomputeAllEtaPredictions(mode);
    } else if (version === 'congestion-queue-v0.9') {
      updateCongestionSnapshot(mode);
    }
    realtimeHub.broadcast('telemetry:updated', { source: 'model_updated', version, ts_utc: now }, mode);

    const updatedModel = db.prepare('SELECT * FROM model_versions WHERE version = ?').get(version) as Record<string, unknown>;
    const models = (db.prepare('SELECT * FROM model_versions ORDER BY id ASC').all() as Array<Record<string, unknown>>).map((m) => ({
      ...m,
      is_active: Boolean(m.is_active),
    }));
    logAudit({
      user: req.user,
      action: 'UPDATE_MODEL_VERSION',
      resourceType: 'model_version',
      resourceId: version,
      details: { status: requestedStatus, is_active: Boolean(nextIsActive) },
      ip: req.ip,
      dataMode: mode,
    });
    res.json({
      model: { ...updatedModel, is_active: Boolean(updatedModel.is_active) },
      models,
    });
  });

  router.post('/models/recompute', requirePermission('write:settings'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const etaRes = recomputeAllEtaPredictions(mode);
    updateCongestionSnapshot(mode);
    const now = new Date().toISOString();
    realtimeHub.broadcast('telemetry:updated', { source: 'models_recomputed', ts_utc: now }, mode);
    logAudit({
      user: req.user,
      action: 'RECOMPUTE_AI_FORECASTS',
      resourceType: 'model_version',
      details: { etaUpdated: etaRes.updatedCount, completedCyclesCount: etaRes.completedCyclesCount },
      ip: req.ip,
      dataMode: mode,
    });
    res.json({
      recomputed: true,
      etaUpdated: etaRes.updatedCount,
      etaEnabled: etaRes.enabled,
      completedCyclesCount: etaRes.completedCyclesCount,
      congestionUpdated: true,
    });
  });

  router.get('/users', requirePermission('read:all'), (_req: AuthedRequest, res: Response) => {
    const users = db
      .prepare(
        `SELECT u.id, u.username, u.email, u.full_name, u.role_id, u.is_active, u.created_at, u.last_login_at, r.name as role_name, r.permissions_json
         FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.id ASC`
      )
      .all() as Array<Record<string, unknown>>;
    const roles = db.prepare('SELECT * FROM roles ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    res.json({
      users: users.map((u) => ({ ...u, is_active: Boolean(u.is_active), permissions: JSON.parse(String(u.permissions_json)) })),
      roles: roles.map((r) => ({ ...r, permissions: JSON.parse(String(r.permissions_json)) })),
    });
  });

  router.post('/users', requirePermission('write:users'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const { username, email, full_name, password, role_id } = req.body || {};
    if (!username || !email || !full_name || !password || !role_id) {
      return res.status(400).json({ error: 'username, email, full_name, password, and role_id are required' });
    }
    const cleanUser = String(username).trim();
    const cleanEmail = String(email).trim();
    const cleanPass = String(password);
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(cleanUser)) {
      return res.status(400).json({ error: 'Username must be 3-64 characters (letters, numbers, ., _, -).' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Valid email address is required.' });
    }
    if (cleanPass.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    if (isKnownDefaultPassword(cleanPass)) {
      return res.status(400).json({ error: 'Known default passwords are not permitted.' });
    }
    const roleRow = db.prepare('SELECT id FROM roles WHERE id = ?').get(Number(role_id));
    if (!roleRow) {
      return res.status(400).json({ error: 'Specified role_id does not exist.' });
    }

    try {
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`
        )
        .run(cleanUser, cleanEmail, String(full_name).trim(), hashPassword(cleanPass), Number(role_id), now);
      logAudit({ user: req.user, action: 'CREATE_USER', resourceType: 'user', resourceId: cleanUser, ip: req.ip, dataMode: mode });
      res.status(201).json({ id: result.lastInsertRowid });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create user' });
    }
  });

  router.put('/users/:id', requirePermission('write:users'), (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const id = Number(req.params.id);
    const { full_name, email, role_id, is_active } = req.body || {};
    db.prepare(
      `UPDATE users SET
         full_name = COALESCE(?, full_name),
         email = COALESCE(?, email),
         role_id = COALESCE(?, role_id),
         is_active = COALESCE(?, is_active)
       WHERE id = ?`
    ).run(full_name ?? null, email ?? null, role_id ?? null, is_active === undefined ? null : is_active ? 1 : 0, id);
    logAudit({ user: req.user, action: 'UPDATE_USER', resourceType: 'user', resourceId: String(id), details: req.body, ip: req.ip, dataMode: mode });
    res.json({ updated: true });
  });

  router.get('/audit-logs', (req: AuthedRequest, res: Response) => {
    const mode = getDataMode(req);
    const logs = db.prepare('SELECT * FROM audit_logs WHERE data_mode = ? ORDER BY created_at_utc DESC LIMIT 100').all(mode);
    res.json({ logs });
  });

  // ---------------- SIMULATOR (STRICTLY DEMO MODE ISOLATED) ----------------
  router.get('/simulator/status', (_req: AuthedRequest, res: Response) => {
    res.json({ simulator: demoSimulator.getState(), disabled: false });
  });

  router.post('/simulator/start', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.start(req.body || {});
    logAudit({ user: req.user, action: 'SIMULATOR_START', resourceType: 'simulator', details: simulator, ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/pause', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.pause();
    logAudit({ user: req.user, action: 'SIMULATOR_PAUSE', resourceType: 'simulator', ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/resume', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.resume();
    logAudit({ user: req.user, action: 'SIMULATOR_RESUME', resourceType: 'simulator', ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/stop', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.stop();
    logAudit({ user: req.user, action: 'SIMULATOR_STOP', resourceType: 'simulator', ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/reset', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.reset();
    rebuildMarkovFromHistory('DEMO');
    logAudit({ user: req.user, action: 'SIMULATOR_RESET', resourceType: 'simulator', ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/replay', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.replay();
    logAudit({ user: req.user, action: 'SIMULATOR_REPLAY', resourceType: 'simulator', ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.put('/simulator/config', requirePermission('control:simulator'), (req: AuthedRequest, res: Response) => {
    const simulator = demoSimulator.updateConfig(req.body || {});
    logAudit({ user: req.user, action: 'SIMULATOR_CONFIG', resourceType: 'simulator', details: req.body, ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/inject', requirePermission('control:simulator'), async (req: AuthedRequest, res: Response) => {
    const scenarioId = req.body?.scenario;
    if (!scenarioId) {
      return res.status(400).json({ error: 'scenario is required' });
    }
    const simulator = await demoSimulator.injectScenario(scenarioId);
    logAudit({ user: req.user, action: 'SIMULATOR_SCENARIO', resourceType: 'simulator', resourceId: String(scenarioId), ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  router.post('/simulator/scenario', requirePermission('control:simulator'), async (req: AuthedRequest, res: Response) => {
    const scenarioId = req.body?.scenario;
    if (!scenarioId) {
      return res.status(400).json({ error: 'scenario is required' });
    }
    const simulator = await demoSimulator.injectScenario(scenarioId);
    logAudit({ user: req.user, action: 'SIMULATOR_SCENARIO', resourceType: 'simulator', resourceId: String(scenarioId), ip: req.ip, dataMode: 'DEMO' });
    res.json({ simulator });
  });

  return router;
}
