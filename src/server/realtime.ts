import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server } from 'http';
import type { DataMode } from '../types/index.ts';
import { verifyToken } from './crypto.ts';

export interface BroadcastEvent {
  type: string;
  dataMode?: DataMode;
  payload: unknown;
  ts: string;
}

class RealtimeHub {
  private dashboardWss: WebSocketServer | null = null;
  private ingestWss: WebSocketServer | null = null;
  private onIngestHandler: ((raw: unknown, meta: { gatewayIdHint?: string; url: string }) => Promise<unknown>) | null = null;
  private onIngestAuthCheck: ((req: IncomingMessage) => Promise<{ ok: boolean; reason?: string; gatewayIdHint?: string }>) | null = null;

  init(
    httpServer: Server,
    onIngest: (raw: unknown, meta: { gatewayIdHint?: string; url: string }) => Promise<unknown>,
    onIngestAuth?: (req: IncomingMessage) => Promise<{ ok: boolean; reason?: string; gatewayIdHint?: string }>
  ) {
    this.onIngestHandler = onIngest;
    this.onIngestAuthCheck = onIngestAuth ?? null;
    this.dashboardWss = new WebSocketServer({ noServer: true });
    this.ingestWss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', async (request, socket, head) => {
      const urlStr = request.url || '';
      if (urlStr.startsWith('/ws/ingest')) {
        if (this.onIngestAuthCheck) {
          try {
            const auth = await this.onIngestAuthCheck(request);
            if (!auth.ok) {
              socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
              socket.destroy();
              return;
            }
            (request as IncomingMessage & { _gwHint?: string })._gwHint = auth.gatewayIdHint;
          } catch {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        }
        this.ingestWss?.handleUpgrade(request, socket, head, (ws) => {
          this.ingestWss?.emit('connection', ws, request);
        });
      } else if (urlStr.startsWith('/ws')) {
        // Optional JWT verification when token query param is passed on /ws
        try {
          const parsedUrl = new URL(urlStr, 'http://localhost');
          const token = parsedUrl.searchParams.get('token');
          if (token && !verifyToken(token)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          // ignore URL parse issues
        }
        this.dashboardWss?.handleUpgrade(request, socket, head, (ws) => {
          this.dashboardWss?.emit('connection', ws, request);
        });
      }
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
      const gwHint = (req as IncomingMessage & { _gwHint?: string })._gwHint;
      ws.send(JSON.stringify({ status: 'connected', channel: 'ble-live-ingest', gateway_id: gwHint ?? null }));
      ws.on('message', async (data) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (this.onIngestHandler) {
            const result = await this.onIngestHandler(parsed, {
              gatewayIdHint: gwHint,
              url: req.url || '/ws/ingest',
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
    });
    for (const client of this.dashboardWss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  }
}

export const realtimeHub = new RealtimeHub();
