import { presentAnalyticsText } from './analyticsPresentation.ts';
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server } from 'http';
import type { DataMode } from '../types/index.ts';
import { verifyToken, type JwtPayload } from './crypto.ts';
import { extractIngestCredentialsFromUpgrade, type IngestCredentialBundle } from './ingestAuth.ts';

export interface BroadcastEvent {
  type: string;
  dataMode?: DataMode;
  payload: unknown;
  ts: string;
}

export interface IngestMeta {
  gatewayIdHint?: string;
  url: string;
  creds: IngestCredentialBundle;
}

type AugmentedUpgradeRequest = IncomingMessage & {
  _gwHint?: string;
  _ingestCreds?: IngestCredentialBundle;
  _user?: JwtPayload;
};

export type DashboardWsAuthCheck = (
  payload: JwtPayload,
  req: IncomingMessage
) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };

export type IngestWsAuthCheck = (
  req: IncomingMessage
) => Promise<{ ok: boolean; status?: number; reason?: string; gatewayIdHint?: string }>;

class RealtimeHub {
  private dashboardWss: WebSocketServer | null = null;
  private ingestWss: WebSocketServer | null = null;
  private onIngestHandler: ((raw: unknown, meta: IngestMeta) => Promise<unknown>) | null = null;
  private onIngestAuthCheck: IngestWsAuthCheck | null = null;
  private onDashboardAuthCheck: DashboardWsAuthCheck | null = null;

  init(
    httpServer: Server,
    onIngest: (raw: unknown, meta: IngestMeta) => Promise<unknown>,
    onIngestAuth?: IngestWsAuthCheck,
    onDashboardAuth?: DashboardWsAuthCheck
  ) {
    this.onIngestHandler = onIngest;
    this.onIngestAuthCheck = onIngestAuth ?? null;
    this.onDashboardAuthCheck = onDashboardAuth ?? null;
    this.dashboardWss = new WebSocketServer({ noServer: true });
    this.ingestWss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', async (request, socket, head) => {
      const rejectUpgrade = (statusCode: number, reasonText: string) => {
        if (!socket.destroyed) {
          socket.write(`HTTP/1.1 ${statusCode} ${reasonText}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
        }
      };

      const rawUrl = request.url || '';
      if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\0')) {
        return rejectUpgrade(400, 'Bad Request');
      }

      const upgradeHeader = String(request.headers.upgrade || '').toLowerCase();
      const connectionHeader = String(request.headers.connection || '').toLowerCase();
      if (upgradeHeader !== 'websocket' || !connectionHeader.includes('upgrade')) {
        return rejectUpgrade(400, 'Bad Request');
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        return rejectUpgrade(400, 'Bad Request');
      }

      const pathname = parsedUrl.pathname.replace(/^\/plesk-site-preview\/[^/]+(?:\/https?\/[^/]+)?(?=\/)/i, '') || '/';

      if (pathname === '/ws/ingest') {
        if (this.onIngestAuthCheck) {
          try {
            const auth = await this.onIngestAuthCheck(request);
            if (!auth.ok) {
              const code = auth.status === 403 ? 403 : 401;
              return rejectUpgrade(code, code === 403 ? 'Forbidden' : 'Unauthorized');
            }
            const aug = request as AugmentedUpgradeRequest;
            aug._gwHint = auth.gatewayIdHint;
            aug._ingestCreds = extractIngestCredentialsFromUpgrade(request);
          } catch {
            return rejectUpgrade(401, 'Unauthorized');
          }
        }
        this.ingestWss?.handleUpgrade(request, socket, head, (ws) => {
          this.ingestWss?.emit('connection', ws, request);
        });
        return;
      }

      if (pathname === '/ws') {
        const authHeader = typeof request.headers.authorization === 'string' ? request.headers.authorization : '';
        const headerToken = /^Bearer\s+/i.test(authHeader)
          ? authHeader.replace(/^Bearer\s+/i, '').trim()
          : '';
        const queryToken = parsedUrl.searchParams.get('token')?.trim() || '';
        const token = headerToken || queryToken;

        if (!token) {
          return rejectUpgrade(401, 'Unauthorized');
        }

        const decoded = verifyToken(token);
        if (!decoded) {
          return rejectUpgrade(401, 'Unauthorized');
        }

        if (this.onDashboardAuthCheck) {
          try {
            const check = await this.onDashboardAuthCheck(decoded, request);
            if (!check.ok) {
              return rejectUpgrade(401, 'Unauthorized');
            }
          } catch {
            return rejectUpgrade(401, 'Unauthorized');
          }
        }

        (request as AugmentedUpgradeRequest)._user = decoded;
        this.dashboardWss?.handleUpgrade(request, socket, head, (ws) => {
          this.dashboardWss?.emit('connection', ws, request);
        });
        return;
      }

      return rejectUpgrade(404, 'Not Found');
    });

    this.dashboardWss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'connection:ready',
          payload: { connected: true, ts: new Date().toISOString() },
          ts: new Date().toISOString(),
        })
      );
    });

    this.ingestWss.on('connection', (ws, req) => {
      const aug = req as AugmentedUpgradeRequest;
      const gwHint = aug._gwHint;
      const creds = aug._ingestCreds || extractIngestCredentialsFromUpgrade(req);
      ws.send(JSON.stringify({ status: 'connected', channel: 'ble-live-ingest', gateway_id: gwHint ?? null }));
      ws.on('message', async (data) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (this.onIngestHandler) {
            const result = await this.onIngestHandler(parsed, {
              gatewayIdHint: gwHint,
              url: req.url || '/ws/ingest',
              creds,
            });
            ws.send(JSON.stringify({ status: 'ok', result }));
          }
        } catch (err) {
          ws.send(
            JSON.stringify({
              status: 'error',
              error: err instanceof Error ? err.message : 'Invalid JSON BLE packet',
            })
          );
        }
      });
    });
  }

  broadcast(type: string, payload: unknown, dataMode?: DataMode) {
    if (!this.dashboardWss) return;
    const message = JSON.stringify({
      type,
      dataMode,
      payload,
      ts: new Date().toISOString(),
    }, presentAnalyticsText);
    for (const client of this.dashboardWss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }
}

export const realtimeHub = new RealtimeHub();
