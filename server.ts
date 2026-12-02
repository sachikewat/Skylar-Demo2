import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { db, initDatabase } from './src/server/db.ts';
import { createApiRouter } from './src/server/routes.ts';
import { realtimeHub } from './src/server/realtime.ts';
import { processObservation, recordRejectedPacket, touchLiveGatewayHeartbeat } from './src/server/analytics.ts';
import { normalizeGaoIngestion } from './src/server/gaoAdapter.ts';
import { liveManager } from './src/server/liveManager.ts';
import { gatewayApiService } from './src/server/gatewayApiService.ts';
import { decryptCredential } from './src/server/crypto.ts';

const PORT = Number(process.env.PORT || 3000);
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const IS_PROD =
  process.env.NODE_ENV === 'production' ||
  process.env.npm_lifecycle_event === 'start' ||
  (Boolean(process.env.K_SERVICE) && fs.existsSync(DIST_DIR));

async function bootstrap() {
  initDatabase();
  liveManager.startWatchdog();
  gatewayApiService.startPolling();

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(express.text({ type: ['text/plain', 'application/ndjson', '*+json'], limit: '2mb' }));

  // Healthcheck
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'ble-asset-analytics', ts: new Date().toISOString() });
  });

  // Mount REST API
  app.use('/api', createApiRouter());

  // Always return structured JSON on unexpected API errors instead of HTML
  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error('[API Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: message });
    }
  });

  const httpServer = http.createServer(app);

  // Attach WebSockets (/ws for dashboard broadcasts, /ws/ingest for live hardware telemetry)
  realtimeHub.init(
    httpServer,
    async (raw, meta) => {
      const batch = normalizeGaoIngestion(raw, { defaultGatewayId: meta.gatewayIdHint });
      if (batch.observations.length === 0 && !batch.isHeartbeat) {
        const reason = 'WebSocket observation requires beacon_id/mac, gateway_id/gmac, and numeric rssi (-120..20 dBm)';
        recordRejectedPacket({
          gatewayId: meta.gatewayIdHint || batch.gatewayIds[0],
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
        results.push(await processObservation(item, 'LIVE'));
      }
      return results;
    },
    async (req) => {
      const url = new URL(req.url || '/ws/ingest', 'http://localhost');
      const gwHint = url.searchParams.get('gateway_id') || undefined;
      const provided =
        (req.headers['x-api-key'] as string | undefined) ||
        (req.headers.authorization ? req.headers.authorization.replace(/^Bearer\s+/i, '') : undefined) ||
        url.searchParams.get('api_key') ||
        url.searchParams.get('token') ||
        undefined;

      const globalKey = process.env.LIVE_INGEST_API_KEY;
      if (globalKey && provided !== globalKey) {
        recordRejectedPacket({ gatewayId: gwHint, reason: 'WebSocket /ws/ingest unauthorized API key', dataMode: 'LIVE' });
        return { ok: false, reason: 'Invalid ingestion API key' };
      }

      if (gwHint) {
        const gw = db
          .prepare("SELECT auth_type, auth_credentials_enc FROM gateways WHERE gateway_id = ? AND data_mode = 'LIVE'")
          .get(gwHint) as { auth_type: string; auth_credentials_enc: string } | undefined;
        if (gw && gw.auth_type !== 'none' && gw.auth_credentials_enc) {
          const expected = decryptCredential(gw.auth_credentials_enc);
          if (expected && provided !== expected) {
            recordRejectedPacket({ gatewayId: gwHint, reason: 'WebSocket gateway credential mismatch', dataMode: 'LIVE' });
            return { ok: false, reason: 'Gateway credential mismatch' };
          }
        }
      }
      return { ok: true, gatewayIdHint: gwHint };
    }
  );

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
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
