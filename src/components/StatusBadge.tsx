import React, { useId, useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  Info,
  ShieldCheck,
  Gauge,
  HelpCircle,
  AlertOctagon,
  RefreshCw,
  Database,
} from 'lucide-react';
import { formatLocalTime } from '../lib/api.js';
import type { AnalyticsProvenanceMeta, ConfidenceCategory } from '../types/index.js';

export type SemanticTone = 'green' | 'amber' | 'red' | 'blue' | 'slate';

export function getToneForStatus(status: string): SemanticTone {
  const s = status.toLowerCase();
  if (
    [
      'live',
      'online',
      'active',
      'normal',
      'on track',
      'resolved',
      'completed',
      'strong',
      'low',
      'connected',
      'sufficient',
      'mapped zone',
      'sandbox ready',
      'stable',
    ].includes(s)
  ) {
    return 'green';
  }
  if (
    [
      'degraded',
      'warning',
      'medium',
      'moderate',
      'at risk',
      'delayed',
      'stale',
      'stale data',
      'connecting',
      'acknowledged',
      'under investigation',
      'weak',
      'no data',
      'data insufficient',
      'unmapped gateway',
      'needs check',
      'insufficient_data',
      'monitor',
      'experimental',
    ].includes(s)
  ) {
    return 'amber';
  }
  if (
    [
      'offline',
      'critical',
      'high',
      'anomaly',
      'breached',
      'low battery',
      'irregular',
      'error',
      'open',
      'unauthorized',
      'gateway offline',
      'gateway disconnected',
      'drift detected',
    ].includes(s)
  ) {
    return 'red';
  }
  if (['simulated', 'moving', 'in receiving', 'in storage', 'in dispatch', 'baseline', 'uninitialized'].includes(s)) {
    return 'blue';
  }
  return 'slate';
}

export const StatusLabel: React.FC<{ label: string; tone?: SemanticTone }> = ({ label, tone }) => {
  const resolved = tone || getToneForStatus(label);
  const styles: Record<SemanticTone, string> = {
    green: 'text-emerald-700',
    amber: 'text-amber-800',
    red: 'text-red-700',
    blue: 'text-[#0D597C]',
    slate: 'text-slate-700',
  };

  const Icon =
    resolved === 'green'
      ? CheckCircle2
      : resolved === 'amber'
      ? AlertTriangle
      : resolved === 'red'
      ? XCircle
      : resolved === 'blue'
      ? Clock
      : Info;

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${styles[resolved]}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
};

export function toConfidenceCategory(score: number | null | undefined, explicit?: string | null): ConfidenceCategory {
  if (explicit === 'High' || explicit === 'Medium' || explicit === 'Needs Check') {
    return explicit;
  }
  if (score === null || score === undefined || Number.isNaN(Number(score))) {
    return 'Needs Check';
  }
  const n = Number(score);
  if (n >= 0.75) return 'High';
  if (n >= 0.45) return 'Medium';
  return 'Needs Check';
}

/**
 * Accessible Confidence display:
 * - Always presents qualitative category ("High", "Medium", or "Needs Check")
 * - Visually distinct from Severity without relying on color (uses Shield/Gauge/Help icons + dotted underline)
 * - Opens on focus or activation (click/Enter/Space), closes on Escape or blur, and never bubbles activation to parent rows
 */
export const ConfidenceBadge: React.FC<{
  category?: string | null;
  score?: number | null;
  uncertaintyReason?: string | null;
  compact?: boolean;
}> = ({ category, score, uncertaintyReason, compact = false }) => {
  const [open, setOpen] = useState(false);
  const pointerDownRef = React.useRef(false);
  const panelId = useId();
  const resolved = toConfidenceCategory(score, category);
  const numericPct =
    score !== null && score !== undefined && Number.isFinite(Number(score))
      ? `${Math.round(Math.max(0, Math.min(1, Number(score))) * 100)}%`
      : null;
  const evidenceNote = uncertaintyReason && uncertaintyReason.trim() ? uncertaintyReason.trim() : null;

  const styleMap: Record<ConfidenceCategory, { text: string; bg: string; Icon: React.FC<{ className?: string }> }> = {
    High: {
      text: 'text-emerald-800',
      bg: 'bg-emerald-50 border-emerald-300',
      Icon: ShieldCheck,
    },
    Medium: {
      text: 'text-slate-800',
      bg: 'bg-slate-100 border-slate-300',
      Icon: Gauge,
    },
    'Needs Check': {
      text: 'text-amber-900',
      bg: 'bg-amber-50 border-amber-300',
      Icon: HelpCircle,
    },
  };

  const { text, bg, Icon } = styleMap[resolved];

  return (
    <span
      data-row-isolate="true"
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-describedby={open ? panelId : undefined}
        aria-label={`Confidence: ${resolved}${numericPct ? ` (${numericPct})` : ''}. ${open ? 'Hide' : 'Show'} confidence details`}
        onPointerDown={(e) => {
          e.stopPropagation();
          pointerDownRef.current = true;
        }}
        onFocus={() => {
          if (pointerDownRef.current) {
            pointerDownRef.current = false;
            return;
          }
          setOpen(true);
        }}
        onBlur={() => {
          pointerDownRef.current = false;
          setOpen(false);
        }}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === 'Enter' || e.key === ' ') {
            // Isolate native button activation from any ancestor container
            e.stopPropagation();
          }
        }}
        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${bg} ${text}`}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>
          {!compact && <span className="font-normal opacity-90 mr-1">Confidence:</span>}
          <span className="underline decoration-dotted underline-offset-2">{resolved}</span>
        </span>
      </button>

      {open && (
        <span
          id={panelId}
          role="tooltip"
          onClick={(e) => e.stopPropagation()}
          className="confidence-tooltip absolute left-0 top-full mt-1.5 z-40 w-64 rounded-lg border border-slate-700 bg-slate-900 text-white p-2.5 text-[11px] leading-relaxed shadow-lg text-left whitespace-normal"
        >
          <span className="block font-semibold text-white">
            Confidence: {resolved}
            {numericPct ? ` (${numericPct})` : ' (score unavailable)'}
          </span>
          {evidenceNote && (
            <span className="block mt-1 text-amber-200 border-t border-slate-700 pt-1">
              Evidence note: {evidenceNote}
            </span>
          )}
        </span>
      )}
    </span>
  );
};

/**
 * Accessible Severity display:
 * - Distinct from Confidence without relying on color (uses left accent border, bold severity tag, and distinct alert icons)
 */
export const SeverityBadge: React.FC<{ severity: string; compact?: boolean }> = ({ severity, compact = false }) => {
  const s = (severity || 'Medium').toLowerCase();
  const isHigh = s === 'high' || s === 'critical';
  const isLow = s === 'low';
  const label = s === 'critical' ? 'Critical' : isHigh ? 'High' : isLow ? 'Low' : 'Medium';

  const cls = isHigh
    ? 'border-l-4 border-l-red-600 border border-red-200 bg-red-50 text-red-800'
    : isLow
    ? 'border-l-4 border-l-slate-500 border border-slate-300 bg-slate-50 text-slate-800'
    : 'border-l-4 border-l-amber-600 border border-amber-300 bg-amber-50 text-amber-900';

  const Icon = isHigh ? AlertOctagon : isLow ? Info : AlertTriangle;

  return (
    <span className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${cls}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>{compact ? `${label} sev.` : `Severity: ${label}`}</span>
    </span>
  );
};

/**
 * Displays server-computed provenance metadata (source, sample size, observation window/calculation date)
 * or an explicit unavailable message when required data is missing.
 */
export const AnalyticsProvenanceBar: React.FC<{
  meta?: AnalyticsProvenanceMeta | null;
  label?: string;
  className?: string;
}> = ({ meta, label, className = '' }) => {
  if (!meta) return null;
  const sourceText = meta.source === 'SIMULATED' ? 'Simulated (Demo)' : 'Real telemetry (Live)';
  const windowText =
    meta.windowStartUtc && meta.windowEndUtc
      ? `${formatLocalTime(meta.windowStartUtc)} – ${formatLocalTime(meta.windowEndUtc)}`
      : meta.calculatedAtUtc
      ? `Calculated ${formatLocalTime(meta.calculatedAtUtc)}`
      : 'No observation window';

  return (
    <div
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 ${className}`}
    >
      <span className="inline-flex items-center gap-1 font-medium text-slate-800">
        <Database className="w-3.5 h-3.5 text-slate-600 shrink-0" aria-hidden="true" />
        {label ? `${label}: ` : ''}
        {sourceText}
      </span>
      <span className="font-mono tabular-nums text-slate-700">n={meta.sampleSize}</span>
      <span className="text-slate-600">{windowText}</span>
      {!meta.available && meta.unavailableReason && (
        <span className="text-amber-800 font-medium">· Unavailable: {meta.unavailableReason}</span>
      )}
    </div>
  );
};

/**
 * Reusable loading / error+retry / background refresh error banner for telemetry pages.
 */
export const PageErrorBanner: React.FC<{
  title?: string;
  message: string;
  onRetry: () => void;
  retrying?: boolean;
  blocking?: boolean;
}> = ({ title, message, onRetry, retrying = false, blocking = false }) => {
  if (blocking) {
    return (
      <div
        role="alert"
        className="bg-white border border-red-200 rounded-xl p-8 text-center space-y-3 shadow-xs"
      >
        <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-red-50 text-red-700 mx-auto">
          <AlertTriangle className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-slate-900">{title || 'Unable to load telemetry data'}</h2>
          <p className="text-xs text-slate-600 max-w-md mx-auto">{message}</p>
        </div>
        <button
          type="button"
          disabled={retrying}
          onClick={onRetry}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-60 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} aria-hidden="true" />
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950"
    >
      <div className="flex items-center gap-2 min-w-0">
        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
        <span className="truncate sm:whitespace-normal">
          {title ? `${title} — showing last confirmed records.` : 'Refresh failed — showing last confirmed records.'} ({message})
        </span>
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold hover:bg-amber-100 disabled:opacity-60 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
      >
        <RefreshCw className={`w-3 h-3 ${retrying ? 'animate-spin' : ''}`} aria-hidden="true" />
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
};

export const PageLoadingPanel: React.FC<{ label?: string }> = ({ label = 'Loading telemetry...' }) => (
  <div
    role="status"
    aria-live="polite"
    className="bg-white border border-[#E1E6EF] rounded-xl p-10 text-center space-y-2 shadow-xs"
  >
    <div className="inline-block w-5 h-5 border-2 border-[#0D597C] border-t-transparent rounded-full animate-spin" aria-hidden="true" />
    <div className="text-xs font-medium text-slate-600">{label}</div>
  </div>
);
