import type { DataMode } from '../types/index.js';

let authToken: string | null = localStorage.getItem('ble_auth_token');
let currentMode: DataMode = localStorage.getItem('ble_data_mode') === 'DEMO' ? 'DEMO' : 'LIVE';
const inFlightReads = new Map<string, Promise<unknown>>();

export function getAppBasePath(): string {
  if (typeof window === 'undefined') return '';
  const m = /^(\/plesk-site-preview\/[^/]+(?:\/https?\/[^/]+)?)(?:\/|$)/i.exec(window.location.pathname);
  return m ? m[1] : '';
}

export function resolveAppUrl(path: string): string {
  if (!path || /^https?:\/\//i.test(path) || path.startsWith('data:') || path.startsWith('blob:')) {
    return path;
  }
  const base = getAppBasePath();
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${base}${normalized}`;
}

export function setApiToken(token: string | null) {
  if (token !== authToken) inFlightReads.clear();
  authToken = token;
  if (token) {
    localStorage.setItem('ble_auth_token', token);
  } else {
    localStorage.removeItem('ble_auth_token');
  }
}

export function getApiToken(): string | null {
  return authToken;
}

export function setApiMode(mode: DataMode) {
  currentMode = mode === 'DEMO' ? 'DEMO' : 'LIVE';
  localStorage.setItem('ble_data_mode', currentMode);
}

export function getApiMode(): DataMode {
  return currentMode;
}

let unauthorizedHandler: (() => void) | null = null;

export function setOnUnauthorized(cb: (() => void) | null) {
  unauthorizedHandler = cb;
}

export class ApiError extends Error {
  status?: number;
  isNetworkError?: boolean;
  constructor(message: string, status?: number, isNetworkError = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.isNetworkError = isNetworkError;
  }
}

type ApiOptions = RequestInit & { modeOverride?: DataMode; retries?: number };

export function apiFetch<T = unknown>(
  url: string,
  options: ApiOptions = {}
): Promise<T> {
  const { modeOverride, retries, method, ...requestOptions } = options;
  const verb = (method || 'GET').toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') {
    inFlightReads.clear();
    return requestApi<T>(url, options, authToken).finally(() => inFlightReads.clear());
  }
  if (verb !== 'GET' || !url.startsWith('/api/') || url.startsWith('/api/auth/') || Object.keys(requestOptions).length) {
    return requestApi<T>(url, options, authToken);
  }

  const mode = modeOverride ?? currentMode;
  const key = JSON.stringify([url, mode, retries ?? 2]);
  const pending = inFlightReads.get(key);
  if (pending) return pending as Promise<T>;
  const request = requestApi<T>(url, { ...options, modeOverride: mode }, authToken).finally(() => {
    if (inFlightReads.get(key) === request) inFlightReads.delete(key);
  });
  inFlightReads.set(key, request);
  return request;
}

async function requestApi<T>(url: string, options: ApiOptions, requestToken: string | null): Promise<T> {
  const { modeOverride, headers, retries, ...rest } = options;
  const mode = modeOverride || currentMode;
  const sep = url.includes('?') ? '&' : '?';
  const fullUrl = url.startsWith('/api/auth') ? url : `${url}${sep}mode=${mode}`;
  const method = (rest.method || 'GET').toUpperCase();
  const maxRetries = retries ?? (method === 'GET' || method === 'HEAD' ? 2 : 0);

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const timeoutSignal =
        !rest.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined;
      const res = await fetch(resolveAppUrl(fullUrl), {
        ...rest,
        signal: rest.signal ?? timeoutSignal,
        headers: {
          'Content-Type': 'application/json',
          'x-data-mode': mode,
          ...(requestToken ? { Authorization: `Bearer ${requestToken}` } : {}),
          ...(headers || {}),
        },
      });

      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }

      const contentType = res.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');
      if (res.ok && url.startsWith('/api') && !isJson) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw new ApiError('API server returned an unexpected non-JSON response.', res.status || 502, true);
      }
      const data = isJson ? await res.json() : await res.text();
      if (!res.ok) {
        if (res.status === 401 && !url.startsWith('/api/auth/') && requestToken === authToken) {
          setApiToken(null);
          unauthorizedHandler?.();
        }
        const errMsg =
          typeof data === 'object' && data && 'error' in data
            ? String((data as { error: unknown }).error)
            : `HTTP ${res.status}`;
        throw new ApiError(errMsg, res.status, false);
      }
      return data as T;
    } catch (err) {
      lastErr = err;
      const isNetworkErr =
        err instanceof TypeError ||
        (err instanceof ApiError && err.isNetworkError);
      if (isNetworkErr && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
        continue;
      }
      if (err instanceof TypeError) {
        throw new ApiError(
          'Unable to reach the backend server right now. Retrying or click Retry to reconnect.',
          undefined,
          true
        );
      }
      throw err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new ApiError('Request failed', undefined, true);
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const localTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const timestamp = Date.parse(iso);
  return Number.isNaN(timestamp) ? '-' : localTime.format(timestamp);
}

export function formatRelativeAge(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Never';
  const diffSec = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (diffSec < 5) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  return `${Math.floor(diffSec / 3600)}h ago`;
}

export function exportRowsToCsv(filename: string, rows: Array<Record<string, unknown>>) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  const escape = (val: unknown) => {
    const str = val === null || val === undefined ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val);
    return `"${str.replace(/"/g, '""')}"`;
  };
  const csv = [keys.join(','), ...rows.map((r) => keys.map((k) => escape(r[k])).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
