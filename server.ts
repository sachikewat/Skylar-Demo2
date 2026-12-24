import 'dotenv/config';
import { presentAnalyticsText } from './src/server/analyticsPresentation.ts';
import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import zlib from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { validateProductionSecrets } from './src/server/crypto.ts';
import { db, initDatabase } from './src/server/db.ts';
import { createApiRouter } from './src/server/routes.ts';
import { realtimeHub } from './src/server/realtime.ts';
import { processObservation, recordRejectedPacket, touchLiveGatewayHeartbeat } from './src/server/analytics.ts';
import { normalizeGaoIngestion } from './src/server/gaoAdapter.ts';
import { authorizeLiveGatewayIngest, extractIngestCredentialsFromUpgrade } from './src/server/ingestAuth.ts';
import { liveManager } from './src/server/liveManager.ts';
import { gatewayApiService } from './src/server/gatewayApiService.ts';

const PORT = Number(process.env.PORT || 3001);
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const DIST_INDEX = path.join(DIST_DIR, 'index.html');
const HASHED_BUNDLE = /^[\w.-]+-[\w-]{8}\.(?:js|css)$/;
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const IS_PROD =
  process.env.NODE_ENV === 'production' ||
  process.env.npm_lifecycle_event === 'start' ||
  (process.env.npm_lifecycle_event !== 'dev' && fs.existsSync(DIST_INDEX));

async function initializeStorage() {
  for (let attempt = 1; ; attempt++) {
    try {
      initDatabase();
      return;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      // Render can briefly run the previous instance's live polling during startup.
      if (attempt >= 4 || (code !== '40P01' && code !== '55P03')) throw error;
      console.warn('[DB] Startup lock conflict; retrying initialization.');
      await delay(500 * attempt);
    }
  }
}

async function bootstrap() {
  // Validate production secrets before initializing database or listening on sockets
  validateProductionSecrets();

  await initializeStorage();
  liveManager.startWatchdog();
  gatewayApiService.startPolling();

  const app = express();
  app.use((req, _res, next) => {
    const m = /^\/plesk-site-preview\/[^/]+(?:\/https?\/[^/]+)?(\/.*)?$/i.exec(req.url);
    if (m) {
      req.url = m[1] || '/';
    }
    next();
  });
  app.set('json replacer', presentAnalyticsText);
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(express.text({ type: ['text/plain', 'application/ndjson', '*+json'], limit: '2mb' }));

  // Compress large JSON API payloads when client supports gzip
  app.use('/api', (req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(acceptEnc)) return next();
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.headersSent) return res;
      const replacer = app.get('json replacer');
      const payload = JSON.stringify(body, replacer);
      if (Buffer.byteLength(payload, 'utf8') < 2048) {
        return origJson(body);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.vary('Accept-Encoding');
      return res.send(zlib.gzipSync(payload, { level: 4 }));
    }) as typeof res.json;
    next();
  });

  // Healthcheck
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'ble-asset-analytics', ts: new Date().toISOString() });
  });

  // Mount REST API
  app.use('/api', createApiRouter());

  // Never let unmatched /api/* routes fall through to Vite/SPA HTML fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Always return structured JSON on unexpected API errors instead of HTML
  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error('[API Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: message });
    }
  });

  const httpServer = http.createServer(app);

  // Attach WebSockets (/ws for authenticated dashboard broadcasts, /ws/ingest for authorized live hardware telemetry)
  realtimeHub.init(
    httpServer,
    async (raw, meta) => {
      const auth = authorizeLiveGatewayIngest({
        queryGatewayId: meta.gatewayIdHint,
        rawBody: raw,
        creds: meta.creds,
        requireGatewayIdentity: true,
      });
      if (!auth.ok) {
        const reason = auth.error || 'Unauthorized WebSocket BLE observation';
        recordRejectedPacket({
          gatewayId: meta.gatewayIdHint,
          reason,
          rawSnippet: typeof raw === 'string' ? raw : JSON.stringify(raw),
          dataMode: 'LIVE',
        });
        throw new Error(reason);
      }

      const batch = normalizeGaoIngestion(raw, { defaultGatewayId: auth.primaryGatewayId || meta.gatewayIdHint });
      if (batch.observations.length === 0 && !batch.isHeartbeat) {
        const reason = 'WebSocket observation requires beacon_id/mac, gateway_id/gmac, and numeric rssi (-120..20 dBm)';
        recordRejectedPacket({
          gatewayId: auth.primaryGatewayId || meta.gatewayIdHint || batch.gatewayIds[0],
          reason,
          rawSnippet: typeof raw === 'string' ? raw : JSON.stringify(raw),
          dataMode: 'LIVE',
        });
        throw new Error(reason);
      }

      const results = [];
      if (batch.isHeartbeat && batch.observations.length === 0) {
        for (const gwId of batch.gatewayIds) {
          touchLiveGatewayHeartbeat(gwId);
        }
      }
      for (const item of batch.observations) {
        results.push(
          await processObservation(
            {
              ...item,
              source_endpoint: item.source_endpoint || 'live_ws_ingest',
            },
            'LIVE'
          )
        );
      }
      return results;
    },
    async (req) => {
      const url = new URL(req.url || '/ws/ingest', 'http://localhost');
      const gwHint = url.searchParams.get('gateway_id')?.trim() || undefined;
      const creds = extractIngestCredentialsFromUpgrade(req);
      const auth = authorizeLiveGatewayIngest({
        queryGatewayId: gwHint,
        creds,
        requireGatewayIdentity: false,
      });

      if (!auth.ok) {
        recordRejectedPacket({
          gatewayId: gwHint,
          reason: auth.error || 'WebSocket /ws/ingest unauthorized connection',
          dataMode: 'LIVE',
        });
        return { ok: false, status: auth.status, reason: auth.error };
      }

      return { ok: true, gatewayIdHint: auth.primaryGatewayId || gwHint };
    },
    (decoded) => {
      const activeUser = db
        .prepare('SELECT id FROM users WHERE id = ? AND is_active = 1')
        .get(decoded.userId) as { id: number } | undefined;
      if (!activeUser) {
        return { ok: false, reason: 'User account is inactive or does not exist' };
      }
      return { ok: true };
    }
  );

  if (!IS_PROD || !fs.existsSync(DIST_INDEX)) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const assets = path.join(DIST_DIR, 'assets');
    app.use('/assets', (req, res, next) => {
      const name = req.path.slice(1);
      if (!HASHED_BUNDLE.test(name) || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
      res.vary('Accept-Encoding');
      if (req.headers.range) return next();

      const encoding = req.acceptsEncodings('br', 'gzip', 'identity');
      if (encoding !== 'br' && encoding !== 'gzip') return next();
      const compressedPath = path.join(assets, `${name}.${encoding === 'br' ? 'br' : 'gz'}`);
      if (!fs.existsSync(compressedPath)) return next();
      res.type(path.extname(name));
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Cache-Control', IMMUTABLE_CACHE_CONTROL);
      res.sendFile(compressedPath, { acceptRanges: false, cacheControl: false }, (err) => {
        if (err) next(err);
      });
    });
    app.use(express.static(DIST_DIR, {
      setHeaders(res, assetPath) {
        if (path.dirname(assetPath) === assets && HASHED_BUNDLE.test(path.basename(assetPath))) {
          res.setHeader('Cache-Control', IMMUTABLE_CACHE_CONTROL);
        }
      },
    }));
    app.get('*', (_req, res, next) => {
      if (!fs.existsSync(DIST_INDEX)) {
        res.status(503).send('Application build is in progress. Please retry in a moment.');
        return;
      }
      res.sendFile(DIST_INDEX, (err) => {
        if (err) next(err);
      });
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`BLE Mobile Asset & Workflow Analytics listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = () => {
    try {
      gatewayApiService.stopPolling();
      liveManager.stopWatchdog();
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
