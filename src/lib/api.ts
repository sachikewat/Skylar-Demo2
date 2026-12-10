import type { DataMode } from '../types/index.js';

let authToken: string | null = localStorage.getItem('ble_auth_token');
let currentMode: DataMode = localStorage.getItem('ble_data_mode') === 'DEMO' ? 'DEMO' : 'LIVE';

export function setApiToken(token: string | null) {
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

export async function apiFetch<T = unknown>(
  url: string,
  options: RequestInit & { modeOverride?: DataMode; retries?: number } = {}
): Promise<T> {
  const { modeOverride, headers, retries, ...rest } = options;
  const mode = modeOverride || currentMode;
  const sep = url.includes('?') ? '&' : '?';
  const fullUrl = url.startsWith('/api/auth') ? url : `${url}${sep}mode=${mode}`;
  const method = (rest.method || 'GET').toUpperCase();
  const maxRetries = retries ?? (method === 'GET' || method === 'HEAD' ? 2 : 0);

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(fullUrl, {
        ...rest,
        headers: {
          'Content-Type': 'application/json',
          'x-data-mode': mode,
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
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
        if (res.status === 401 && !url.startsWith('/api/auth/')) {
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

export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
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

export async function exportRowsToPdf(title: string, subtitle: string, rows: Array<Record<string, unknown>>) {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  doc.setFontSize(14);
  doc.text(title, 40, 40);
  doc.setFontSize(9);
  doc.setTextColor(100);
  doc.text(subtitle, 40, 56);
  doc.setTextColor(20);

  if (!rows.length) {
    doc.text('No records available for the selected filters.', 40, 90);
    doc.save(`${title.toLowerCase().replace(/\s+/g, '_')}.pdf`);
    return;
  }

  const keys = Object.keys(rows[0]).slice(0, 7);
  const startY = 82;
  const colW = Math.floor(760 / keys.length);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  keys.forEach((k, idx) => doc.text(k.slice(0, 18), 40 + idx * colW, startY));
  doc.line(40, startY + 4, 800, startY + 4);

  doc.setFont('helvetica', 'normal');
  let y = startY + 18;
  for (const row of rows.slice(0, 28)) {
    keys.forEach((k, idx) => {
      const val = String(row[k] ?? '').slice(0, 22);
      doc.text(val, 40 + idx * colW, y);
    });
    y += 16;
    if (y > 550) break;
  }
  doc.save(`${title.toLowerCase().replace(/\s+/g, '_')}.pdf`);
}
