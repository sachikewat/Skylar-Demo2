import type { IncomingMessage } from 'http';
import type { Request } from 'express';
import { db, isGatewayIgnored } from './db.ts';
import { decryptCredential, timingSafeEqualStrings } from './crypto.ts';
import { normalizeHardwareId, stripMacDelimiters } from './gaoAdapter.ts';

export interface IngestCredentialBundle {
  xApiKey?: string;
  xGatewayApiKey?: string;
  bearerToken?: string;
  basicCredentials?: string;
  queryApiKey?: string;
}

export interface IngestAuthResult {
  ok: boolean;
  status: number;
  error?: string;
  canonicalGatewayIds?: string[];
  primaryGatewayId?: string;
}

function getHeaderString(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined;
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].trim() || undefined;
  return undefined;
}

export function extractIngestCredentialsFromExpress(req: Request): IngestCredentialBundle {
  const authHeader = getHeaderString(req.headers.authorization);
  let bearerToken: string | undefined;
  let basicCredentials: string | undefined;

  if (authHeader) {
    if (/^Bearer\s+/i.test(authHeader)) {
      bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim() || undefined;
    } else if (/^Basic\s+/i.test(authHeader)) {
      try {
        basicCredentials = Buffer.from(authHeader.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
      } catch {
        basicCredentials = undefined;
      }
    }
  }

  return {
    xApiKey: getHeaderString(req.headers['x-api-key']),
    xGatewayApiKey: getHeaderString(req.headers['x-gateway-api-key']),
    bearerToken,
    basicCredentials,
    queryApiKey: typeof req.query.api_key === 'string' ? req.query.api_key.trim() || undefined : undefined,
  };
}

export function extractIngestCredentialsFromUpgrade(req: IncomingMessage): IngestCredentialBundle {
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(req.url || '/ws/ingest', 'http://localhost');
  } catch {
    parsedUrl = null;
  }

  const authHeader = getHeaderString(req.headers.authorization);
  let bearerToken: string | undefined;
  let basicCredentials: string | undefined;

  if (authHeader) {
    if (/^Bearer\s+/i.test(authHeader)) {
      bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim() || undefined;
    } else if (/^Basic\s+/i.test(authHeader)) {
      try {
        basicCredentials = Buffer.from(authHeader.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
      } catch {
        basicCredentials = undefined;
      }
    }
  }

  const queryApiKey =
    parsedUrl?.searchParams.get('api_key')?.trim() ||
    parsedUrl?.searchParams.get('token')?.trim() ||
    undefined;

  return {
    xApiKey: getHeaderString(req.headers['x-api-key']),
    xGatewayApiKey: getHeaderString(req.headers['x-gateway-api-key']),
    bearerToken,
    basicCredentials,
    queryApiKey,
  };
}

export function verifyGlobalIngestApiKey(creds: IngestCredentialBundle): { ok: boolean; status: number; error?: string } {
  const configuredKey = process.env.LIVE_INGEST_API_KEY?.trim() || '';
  if (!configuredKey) {
    return {
      ok: false,
      status: 401,
      error: 'Live hardware ingestion requires LIVE_INGEST_API_KEY to be configured on the server.',
    };
  }

  const candidates = [creds.xApiKey, creds.bearerToken, creds.queryApiKey]
    .map((c) => (c || '').trim())
    .filter(Boolean);

  if (candidates.length === 0) {
    return { ok: false, status: 401, error: 'Missing ingestion API key' };
  }

  const matched = candidates.some((candidate) => timingSafeEqualStrings(candidate, configuredKey));
  if (!matched) {
    return { ok: false, status: 401, error: 'Invalid ingestion API key' };
  }

  return { ok: true, status: 200 };
}

function parseRawEntriesForGatewayCheck(rawBody: unknown): unknown[] {
  if (rawBody === undefined || rawBody === null) return [];
  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      const lines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const out: unknown[] = [];
      for (const line of lines) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // ignore malformed line; normalizeGaoIngestion handles strict error reporting
        }
      }
      return out;
    }
  }
  return Array.isArray(rawBody) ? rawBody : [rawBody];
}

export function extractExplicitGatewayIdsFromPayload(rawBody: unknown): string[] {
  const found = new Set<string>();

  const collectFromObject = (obj: Record<string, unknown>, isContainer = false) => {
    const hasNested =
      isContainer ||
      Array.isArray(obj.data) ||
      Array.isArray(obj.devices) ||
      Array.isArray(obj.tags) ||
      Array.isArray(obj.obj) ||
      Array.isArray(obj.beacons) ||
      Array.isArray(obj.scans) ||
      Array.isArray(obj.records);

    const directCandidate =
      obj.gateway_id ??
      obj.gatewayId ??
      obj.gateway_mac ??
      obj.gw_mac ??
      obj.gwMac ??
      obj.gmac ??
      obj.deviceId ??
      obj.gateway ??
      (hasNested ? obj.mac : undefined);

    const normalized = normalizeHardwareId(directCandidate);
    if (normalized) {
      found.add(normalized);
    }
  };

  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;

    if (rec.data && !Array.isArray(rec.data) && typeof rec.data === 'object') {
      collectFromObject(rec, true);
      walk(rec.data);
      return;
    }

    const nestedArray =
      (Array.isArray(rec.data) && rec.data) ||
      (Array.isArray(rec.devices) && rec.devices) ||
      (Array.isArray(rec.tags) && rec.tags) ||
      (Array.isArray(rec.obj) && rec.obj) ||
      (Array.isArray(rec.beacons) && rec.beacons) ||
      (Array.isArray(rec.scans) && rec.scans) ||
      (Array.isArray(rec.records) && rec.records) ||
      null;

    collectFromObject(rec, Boolean(nestedArray));

    if (nestedArray) {
      for (const sub of nestedArray) {
        walk(sub);
      }
    }
  };

  for (const entry of parseRawEntriesForGatewayCheck(rawBody)) {
    walk(entry);
  }

  return Array.from(found);
}

export function findRegisteredLiveGateway(gatewayId: string) {
  const clean = normalizeHardwareId(gatewayId);
  if (!clean) return undefined;
  const stripped = stripMacDelimiters(clean);
  return db
    .prepare(
      `SELECT id, gateway_id, auth_type, auth_credentials_enc, status
       FROM gateways
       WHERE data_mode = 'LIVE'
         AND (gateway_id = ? OR REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?)
       LIMIT 1`
    )
    .get(clean, stripped) as
    | { id: number; gateway_id: string; auth_type: string; auth_credentials_enc: string; status: string }
    | undefined;
}

export function verifyGatewayCredentials(
  gw: { gateway_id: string; auth_type: string; auth_credentials_enc: string },
  creds: IngestCredentialBundle
): { ok: boolean; error?: string } {
  const authType = (gw.auth_type || 'none').toLowerCase();
  if (authType === 'none') {
    return { ok: true };
  }

  if (!gw.auth_credentials_enc) {
    return { ok: false, error: `Gateway ${gw.gateway_id} requires ${authType} credentials, but none are configured` };
  }

  const expected = decryptCredential(gw.auth_credentials_enc);
  if (!expected) {
    return { ok: false, error: `Gateway ${gw.gateway_id} stored credentials could not be decrypted` };
  }

  if (authType === 'basic') {
    if (!creds.basicCredentials || !timingSafeEqualStrings(creds.basicCredentials, expected)) {
      return { ok: false, error: `Gateway ${gw.gateway_id} basic authentication failed` };
    }
    return { ok: true };
  }

  if (authType === 'bearer') {
    const candidate = creds.bearerToken || creds.xGatewayApiKey || creds.xApiKey || '';
    if (!candidate || !timingSafeEqualStrings(candidate, expected)) {
      return { ok: false, error: `Gateway ${gw.gateway_id} bearer credential verification failed` };
    }
    return { ok: true };
  }

  const candidate = creds.xGatewayApiKey || creds.xApiKey || creds.queryApiKey || creds.bearerToken || '';
  if (!candidate || !timingSafeEqualStrings(candidate, expected)) {
    return { ok: false, error: `Gateway ${gw.gateway_id} ${authType} credential verification failed` };
  }
  return { ok: true };
}

export function authorizeLiveGatewayIngest(params: {
  routeGatewayId?: string;
  queryGatewayId?: string;
  rawBody?: unknown;
  creds: IngestCredentialBundle;
  requireGatewayIdentity?: boolean;
}): IngestAuthResult {
  const apiKeyCheck = verifyGlobalIngestApiKey(params.creds);
  if (!apiKeyCheck.ok) {
    return { ok: false, status: apiKeyCheck.status, error: apiKeyCheck.error };
  }

  const routeGw = normalizeHardwareId(params.routeGatewayId);
  const queryGw = normalizeHardwareId(params.queryGatewayId);

  if (routeGw && queryGw && stripMacDelimiters(routeGw) !== stripMacDelimiters(queryGw)) {
    return {
      ok: false,
      status: 400,
      error: `Conflicting gateway identities between path ("${routeGw}") and query ("${queryGw}")`,
    };
  }

  const paramGw = routeGw || queryGw;
  const payloadGwIds = extractExplicitGatewayIdsFromPayload(params.rawBody);

  if (paramGw) {
    for (const payloadGw of payloadGwIds) {
      if (stripMacDelimiters(payloadGw) !== stripMacDelimiters(paramGw)) {
        return {
          ok: false,
          status: 400,
          error: `Conflicting gateway identity: request specifies "${paramGw}" but payload specifies "${payloadGw}"`,
        };
      }
    }
  }

  const targetGatewayIds = paramGw ? [paramGw] : payloadGwIds;

  if (targetGatewayIds.length === 0) {
    if (params.requireGatewayIdentity === false) {
      return { ok: true, status: 200, canonicalGatewayIds: [] };
    }
    return {
      ok: false,
      status: 400,
      error: 'Gateway identity (gateway_id/gmac) is required for live hardware ingestion',
    };
  }

  const canonicalGatewayIds: string[] = [];
  for (const gwId of targetGatewayIds) {
    if (isGatewayIgnored(gwId)) {
      return {
        ok: false,
        status: 403,
        error: `Gateway "${gwId}" is disabled/ignored and not authorized for ingestion`,
      };
    }

    const registered = findRegisteredLiveGateway(gwId);
    if (!registered) {
      return {
        ok: false,
        status: 403,
        error: `Unknown or unregistered gateway "${gwId}". Register the gateway in LIVE mode before ingesting telemetry.`,
      };
    }

    const gwCredCheck = verifyGatewayCredentials(registered, params.creds);
    if (!gwCredCheck.ok) {
      return { ok: false, status: 401, error: gwCredCheck.error };
    }

    canonicalGatewayIds.push(registered.gateway_id);
  }

  return {
    ok: true,
    status: 200,
    canonicalGatewayIds,
    primaryGatewayId: canonicalGatewayIds[0],
  };
}
