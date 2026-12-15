import { reportColumnLabel, type ReportChart, type ReportRow } from './reportCharts.js';
import type { DataMode } from '../types/index.js';
import { resizeBrandLogo } from './brandLogo.js';
import type { Presentation } from './presentation.js';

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

export async function exportRowsToPdf(
  title: string,
  subtitle: string,
  rows: ReportRow[],
  chart: ReportChart | null = null,
  secondaryChart: ReportChart | null = null,
  branding?: Presentation,
) {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
  const margin = 36;
  const contentWidth = doc.internal.pageSize.getWidth() - 2 * margin;
  const pageBottom = doc.internal.pageSize.getHeight() - margin;
  const lineHeight = 10;
  let y = margin;
  let pageContentStart = 0;
  const logo = branding && (branding.logo || await resizeBrandLogo('/gaotek-logo.webp').catch(() => ''));

  const drawPageTitle = () => {
    doc.setTextColor(20);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    let headerY = margin;
    if (branding) {
      let titleX = margin;
      if (logo) {
        try {
          const { width, height } = doc.getImageProperties(logo);
          const scale = 24 / Math.max(width, height);
          doc.addImage(logo, 'PNG', margin, margin - 10, width * scale, height * scale, 'brand-logo');
          titleX += 32;
        } catch { /* An invalid logo must not prevent the report from exporting. */ }
      }
      doc.setFontSize(10);
      doc.text([branding.company, branding.name, branding.subtitle].filter(Boolean).join(' / '), titleX, margin + 3, { maxWidth: contentWidth - (titleX - margin) });
      headerY += 28;
    }
    doc.setFontSize(15);
    doc.text(title, margin, headerY);
    doc.setTextColor(75);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    const details = doc.splitTextToSize(subtitle, contentWidth) as string[];
    doc.text(details, margin, headerY + 16, { lineHeightFactor: lineHeight / 9 });
    y = headerY + 16 + details.length * lineHeight + 12;
    pageContentStart = y;
  };
  const addPage = () => {
    doc.addPage();
    drawPageTitle();
  };
  drawPageTitle();

  const renderChartSection = (c: ReportChart, color = '#0d597c') => {
    if (!c.points.length) return;
    const scale = Math.max(1, ...c.points.map((point) => point.value));
    const labelWidth = 170;
    const barWidth = contentWidth - labelWidth - 65;
    const drawChartTitle = () => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(20);
      doc.text(`${c.title} (${c.unit})`, margin, y);
      y += 14;
    };
    drawChartTitle();
    for (const point of c.points) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      const label = point.label.replaceAll('≥', '>=').replaceAll('≤', '<=');
      const lines = doc.splitTextToSize(label, labelWidth - 10) as string[];
      const height = Math.max(15, lines.length * lineHeight + 3);
      if (y + height > pageBottom) {
        addPage();
        drawChartTitle();
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
      }
      doc.setTextColor(25);
      doc.text(lines, margin, y + 8, { lineHeightFactor: lineHeight / 8 });
      doc.setFillColor(235, 239, 245);
      doc.rect(margin + labelWidth, y, barWidth, 9, 'F');
      if (point.value > 0) {
        doc.setFillColor(point.color || color);
        doc.rect(margin + labelWidth, y, (point.value / scale) * barWidth, 9, 'F');
      }
      doc.text(String(point.value), margin + contentWidth, y + 8, { align: 'right' });
      y += height;
    }
    y += 16;
  };

  if (chart) renderChartSection(chart, branding?.charts.observed);
  if (secondaryChart) renderChartSection(secondaryChart, branding?.charts.expected);

  const keys = Object.keys(rows[0] ?? {});
  if (keys.length) {
    const columnWidth = contentWidth / keys.length;
    const inset = 4;
    const fontSize = 8;
    const writeCells = (cells: string[][]) => {
      cells.forEach((cell, index) => {
        if (cell.length) {
          doc.text(cell, margin + index * columnWidth + inset, y + 10, { lineHeightFactor: lineHeight / fontSize });
        }
      });
    };
    const columnHeaders = keys.map((key) => {
      doc.setFontSize(fontSize);
      doc.setFont('helvetica', 'bold');
      return doc.splitTextToSize(reportColumnLabel(key), columnWidth - 2 * inset) as string[];
    });
    const headerHeight = Math.max(...columnHeaders.map((cell) => cell.length)) * lineHeight + 6;
    const drawTableHeader = () => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(fontSize);
      doc.setTextColor(20);
      doc.setFillColor(226, 232, 240);
      doc.rect(margin, y, contentWidth, headerHeight, 'F');
      writeCells(columnHeaders);
      y += headerHeight;
      doc.setFont('helvetica', 'normal');
    };

    if (y + headerHeight + lineHeight + 6 > pageBottom) addPage();
    drawTableHeader();

    for (const [index, row] of rows.entries()) {
      const cells = keys.map((key) => doc.splitTextToSize(String(row[key] ?? ''), columnWidth - 2 * inset) as string[]);
      const rowLines = Math.max(1, ...cells.map((cell) => cell.length));
      const fullPageLines = Math.floor((pageBottom - pageContentStart - headerHeight - 6) / lineHeight);
      if (rowLines <= fullPageLines && y + rowLines * lineHeight + 6 > pageBottom) {
        addPage();
        drawTableHeader();
      }
      let offset = 0;
      while (offset < rowLines) {
        const availableLines = Math.floor((pageBottom - y - 6) / lineHeight);
        if (availableLines < 1) {
          addPage();
          drawTableHeader();
          continue;
        }
        const lines = Math.min(availableLines, rowLines - offset);
        const height = lines * lineHeight + 6;
        doc.setFillColor(index % 2 === 0 ? '#ffffff' : '#f3f4f6');
        doc.rect(margin, y, contentWidth, height, 'F');
        writeCells(cells.map((cell) => cell.slice(offset, offset + lines)));
        y += height;
        offset += lines;
      }
    }
  } else {
    doc.text('No records available for the selected filters.', margin, y);
  }

  const pageCount = doc.getNumberOfPages();
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page);
    doc.setFontSize(8);
    doc.setTextColor(90);
    doc.text(`Page ${page} of ${pageCount}`, margin + contentWidth, pageBottom + 18, { align: 'right' });
  }
  doc.save(`${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/_$/, '')}.pdf`);
}
