import React, { useCallback, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  FileCheck2,
  FlaskConical,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldQuestion,
} from 'lucide-react';
import { apiFetch, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import {
  PageErrorBanner,
  PageLoadingPanel,
  StatusLabel,
} from '../components/StatusBadge.js';
import type {
  ModelPerformanceDashboardResponse,
  ValidationChecklistItem,
} from '../types/index.js';

function formatRevision(version?: string | null): string {
  if (!version) return 'Rev 1.0';
  const match = version.match(/v(\d+(?:\.\d+)*)/i);
  if (match) return `Rev ${match[1]}`;
  return 'Rev 1.0';
}

function formatPct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Unavailable';
  return `${(value * 100).toFixed(digits)}%`;
}

function formatInterval(ci?: { low: number; high: number } | null): string {
  if (!ci || !Number.isFinite(ci.low) || !Number.isFinite(ci.high)) return '95% CI unavailable';
  return `95% CI: ${(ci.low * 100).toFixed(1)}% – ${(ci.high * 100).toFixed(1)}%`;
}

function formatLearningState(status: ModelPerformanceDashboardResponse['learning_status']): string {
  if (status === 'ACTIVE') return 'Active';
  if (status === 'INSUFFICIENT_DATA') return 'Insufficient Data';
  return 'Uninitialized';
}

function checklistBadge(status: ValidationChecklistItem['status']) {
  if (status === 'Verified') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Verified</span>
      </span>
    );
  }
  if (status === 'Simulated Only') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900 whitespace-nowrap">
        <FlaskConical className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Simulated Only</span>
      </span>
    );
  }
  if (status === 'Pending') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Pending</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 whitespace-nowrap">
      <ShieldQuestion className="w-3.5 h-3.5 shrink-0 text-slate-600" aria-hidden="true" />
      <span>Not Verified</span>
    </span>
  );
}

const SESSION_IMPORT_TEMPLATE = JSON.stringify(
  {
    session_name: 'Warehouse Field Walkthrough — Shift A',
    dataset_source: 'REAL',
    site_name: 'Main Warehouse',
    operator_name: 'independent_observer_name',
    notes: 'Shift A | Gateways GW-01 (Receiving) & GW-02 (Storage) online | Independent stopwatch log',
    observations: [
      {
        asset_id: 'CART-01',
        previous_zone_name: 'Receiving',
        true_zone_name: 'Storage',
        observed_at_utc: '2026-12-10T09:15:00.000Z',
        site_name: 'Main Warehouse',
        is_anomaly: false,
        severity: 'Low',
        notes: 'Tag BC572925C807 | Shift A | Normal Receiving -> Storage handoff',
      },
      {
        asset_id: 'CART-01',
        previous_zone_name: 'Dispatch',
        true_zone_name: 'Receiving',
        observed_at_utc: '2026-12-10T09:32:00.000Z',
        site_name: 'Main Warehouse',
        is_anomaly: true,
        true_anomaly_type: 'Unexpected Return',
        severity: 'High',
        notes: 'Tag BC572925C807 | Shift A | Scripted abnormal return to Receiving',
      },
    ],
  },
  null,
  2
);

import type { liveValidationQuality } from '../server/liveValidationQuality.ts';

type LiveQuality = ReturnType<typeof liveValidationQuality>;

export const ForecastPerformancePage: React.FC = () => {
  const { dataMode, refreshTick, notify, user, confirmAction } = useApp();
  const canManageModels = hasPermission(user, 'write:settings');

  const [splitBy, setSplitBy] = useState<'day' | 'site' | 'location' | 'session' | 'asset'>('day');
  const [evaluating, setEvaluating] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [runbookOpen, setRunbookOpen] = useState(false);

  const fetchPerformance = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const options = { modeOverride: mode };
    const [performance, quality] = await Promise.all([
      apiFetch<ModelPerformanceDashboardResponse>('/api/model-performance', options),
      mode === 'LIVE' ? apiFetch<LiveQuality>('/api/validation/live-quality', options).catch(() => null) : null,
    ]);
    return { ...performance, quality };
  }, []);

  const { data, loading, refreshing, error, reload } = useModeData(fetchPerformance, {
    dataMode,
    refreshTick,
  });

  const handleRunEvaluation = async () => {
    setEvaluating(true);
    try {
      const res = await apiFetch<{
        metrics_sufficient: boolean;
        eval_size: number;
        status_note?: string;
      }>('/api/validation/evaluate', {
        method: 'POST',
        modeOverride: dataMode,
        body: JSON.stringify({
          split_by: dataMode === 'DEMO' && (splitBy === 'session' || splitBy === 'asset') ? 'day' : splitBy,
          dataset_source: dataMode === 'DEMO' ? 'SIMULATED' : 'REAL',
        }),
      });
      notify(
        res.metrics_sufficient ? 'success' : 'warning',
        res.metrics_sufficient
          ? `Held-out evaluation completed across ${res.eval_size} labelled observations (${splitBy} split).`
          : res.status_note || 'Evaluation recorded with insufficient labelled rows.'
      );
      await reload();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Could not run held-out evaluation');
    } finally {
      setEvaluating(false);
    }
  };

  const handleRebuildRouteHistory = async () => {
    setRebuilding(true);
    try {
      await apiFetch('/api/markov/rebuild', {
        method: 'POST',
        modeOverride: dataMode,
      });
      notify('success', 'Route history counts rebuilt from stored warehouse transitions.');
      await reload();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Could not rebuild route history');
    } finally {
      setRebuilding(false);
    }
  };

  const isSimulated = dataMode === 'DEMO' || data?.dataset_source === 'SIMULATED';
  const latestEval = data?.latest_evaluation ?? null;
  const latestAttempt = data?.latest_attempt ?? null;
  const displayName = data?.display_name || 'Route Anomaly Detection';
  const baselineName = data?.baseline_display_name || 'Workflow Rules';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-950">Forecast Performance</h1>
          <p className="mt-1 text-sm text-slate-600">
            Evidence-backed accuracy, rules-only comparison, confidence reliability, and deployment validation status.
            {refreshing && <span className="ml-2 text-xs text-slate-600">Refreshing…</span>}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManageModels ? (
            <>
              <label className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700">
                <span className="font-medium text-slate-700">Held-out split</span>
                <select
                  aria-label="Held-out grouping strategy"
                  value={dataMode === 'DEMO' && (splitBy === 'session' || splitBy === 'asset') ? 'day' : splitBy}
                  onChange={(e) => setSplitBy(e.target.value as typeof splitBy)}
                  className="rounded bg-transparent font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                >
                  <option value="day">By Day</option>
                  <option value="site">By Site</option>
                  {dataMode === 'LIVE' && <><option value="session">By entire session</option><option value="asset">By physical asset</option></>}
                  <option value="location">By Location</option>
                </select>
              </label>

              <button
                type="button"
                disabled={evaluating}
                onClick={handleRunEvaluation}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0D597C] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#09415B] disabled:opacity-60 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{evaluating ? 'Evaluating…' : 'Run Evaluation'}</span>
              </button>

              <button
                type="button"
                disabled={rebuilding}
                onClick={handleRebuildRouteHistory}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${rebuilding ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{rebuilding ? 'Rebuilding…' : 'Refresh History'}</span>
              </button>
            </>
          ) : (
            <span className="rounded-lg border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700">
              Read-only performance view ({user?.role_name || 'Viewer'} role)
            </span>
          )}
        </div>
      </div>

      {/* Mode / Provenance Isolation Banner */}
      {isSimulated ? (
        <div
          role="note"
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950"
        >
          <div className="flex items-start gap-2.5">
            <FlaskConical className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
            <div>
              <div className="font-semibold">
                SIMULATED DIAGNOSTICS ONLY — Excluded from Real-World Performance Claims
              </div>
              <p className="mt-0.5 text-amber-900">
                Metrics on this page are computed exclusively from simulated Demo sessions. Switch to LIVE mode to inspect real physical BLE hardware evidence.
              </p>
            </div>
          </div>
          <span className="rounded-md border border-amber-300 bg-white px-2.5 py-1 font-mono text-[11px] font-semibold text-amber-900">
            Source: SIMULATED · {data?.total_ground_truth_observations ?? 0} labelled obs
          </span>
        </div>
      ) : (
        <div
          role="note"
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-800"
        >
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" aria-hidden="true" />
            <div>
              <div className="font-semibold text-slate-900">
                REAL TELEMETRY EVIDENCE — Simulated Runs Strictly Excluded
              </div>
              <p className="mt-0.5 text-slate-600">
                Only live hardware observations and real-world ground-truth verification records are included below. Simulated demo telemetry is isolated and never mixed into live accuracy claims.
              </p>
            </div>
          </div>
          <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-slate-700">
            Source: REAL · {data?.total_ground_truth_observations ?? 0} labelled obs
          </span>
        </div>
      )}

      {error && data && (
        <PageErrorBanner
          title="Unable to refresh forecast performance"
          message={error}
          onRetry={reload}
          retrying={refreshing}
        />
      )}

      {loading && !data ? (
        <PageLoadingPanel label={`Loading forecast performance evidence for ${dataMode} mode...`} />
      ) : error && !data ? (
        <PageErrorBanner
          title={`Could not load forecast performance in ${dataMode} mode`}
          message={error}
          onRetry={reload}
          blocking
        />
      ) : data ? (
        <>
          {/* Summary Provenance Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="app-panel p-4 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Primary Detector &amp; Revision
              </div>
              <div className="text-base font-bold text-slate-950">{displayName}</div>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <span className="font-mono text-xs text-slate-600">{formatRevision(data.model_version)}</span>
                <StatusLabel label={formatLearningState(data.learning_status)} />
              </div>
            </div>

            <div className="app-panel p-4 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Training Observations
              </div>
              <div className="text-xl font-bold font-mono tabular-nums text-slate-950">
                {data.training_sample_size > 0 ? `${data.training_sample_size} transitions` : 'No training data'}
              </div>
              <div className="text-xs text-slate-600">
                Min active: {data.min_required_training_samples} · Updated:{' '}
                {data.training_date_utc ? formatLocalTime(data.training_date_utc) : 'Not trained'}
              </div>
            </div>

            <div className="app-panel p-4 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Held-Out Evaluation
              </div>
              <div className="text-xl font-bold font-mono tabular-nums text-slate-950">
                {latestEval ? `${latestEval.eval_size} labelled rows` : 'Insufficient Data'}
              </div>
              <div className="text-xs text-slate-600">
                {latestEval ? (
                  <>
                    Split: {latestEval.split_strategy} · Run: {formatLocalTime(latestEval.evaluated_at_utc)}
                  </>
                ) : (
                  <>
                    Requires ≥ {data.min_required_eval_samples} held-out labelled observations ({data.total_ground_truth_observations} recorded)
                  </>
                )}
              </div>
            </div>

            <div className="app-panel p-4 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                Drift &amp; Data Freshness
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <StatusLabel label={data.drift.status} />
                <span className="font-mono text-xs text-slate-600 tabular-nums">
                  Shift index: {Number(data.drift.score ?? 0).toFixed(3)}
                </span>
              </div>
              <div className="text-xs text-slate-600">
                System: <span className="font-semibold text-slate-800">{data.data_freshness.system_status}</span> · Last data:{' '}
                {data.data_freshness.last_data_utc ? formatRelativeAge(data.data_freshness.last_data_utc) : 'None'}
              </div>
            </div>
          </div>

          {/* Held-Out Metrics & Rules-Only Comparison */}
          <section className="app-panel p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-950 flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
                  <span>Evaluated Accuracy &amp; {baselineName} Comparison</span>
                </h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Held-out evaluation comparing {displayName} against {baselineName} on the same labelled test partition.
                </p>
              </div>
              {latestEval && (
                <div className="text-xs font-mono text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5">
                  Split: {latestEval.split_strategy} · Train n={latestEval.train_size} · Eval n={latestEval.eval_size}
                  {latestEval.ci?.group_count ? ` · ${latestEval.ci.group_count} held-out groups` : ''}
                </div>
              )}
            </div>

            {!latestEval ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/80 p-6 text-center space-y-2">
                <AlertTriangle className="w-6 h-6 text-amber-600 mx-auto" aria-hidden="true" />
                <div className="text-sm font-semibold text-slate-900">
                  Evaluated metrics unavailable — insufficient held-out ground-truth data
                </div>
                <p className="text-xs text-slate-600 max-w-xl mx-auto">
                  {latestAttempt?.status_note ||
                    `At least ${data.min_required_eval_samples} held-out labelled observations in ${data.dataset_source} mode are required before reporting accuracy, precision, recall, F1, or business error rates.`}
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                  {[
                    {
                      label: 'Accuracy',
                      value: latestEval.accuracy,
                      baseline: latestEval.baseline_accuracy,
                      ci: latestEval.ci?.accuracy,
                    },
                    {
                      label: 'Precision',
                      value: latestEval.precision_score,
                      baseline: latestEval.baseline_precision,
                      ci: latestEval.ci?.precision,
                    },
                    {
                      label: 'Recall',
                      value: latestEval.recall_score,
                      baseline: latestEval.baseline_recall,
                      ci: latestEval.ci?.recall,
                    },
                    {
                      label: 'F1 Score',
                      value: latestEval.f1_score,
                      baseline: latestEval.baseline_f1,
                      ci: null,
                    },
                  ].map((m) => (
                    <div key={m.label} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-1.5">
                      <div className="text-xs font-semibold text-slate-600">{m.label}</div>
                      <div className="text-2xl font-bold font-mono tabular-nums text-slate-950">
                        {formatPct(m.value)}
                      </div>
                      <div className="text-[11px] font-mono text-slate-600">
                        {m.ci ? formatInterval(m.ci) : 'Point estimate on held-out test set'}
                      </div>
                      <div className="pt-1 border-t border-slate-200 text-xs text-slate-700 flex items-center justify-between">
                        <span>{baselineName} only:</span>
                        <span className="font-mono font-semibold tabular-nums">{formatPct(m.baseline)}</span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Business Error Rates */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="rounded-xl border border-slate-200 bg-white p-4">
                    <div className="text-xs font-medium text-slate-600">False Alerts per Shift</div>
                    <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-950">
                      {latestEval.false_alerts_per_shift !== null
                        ? latestEval.false_alerts_per_shift.toFixed(2)
                        : 'Unavailable'}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-600">
                      Estimated false-positive notifications across {latestEval.ci?.shifts ?? 1} evaluated shift window(s).
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4">
                    <div className="text-xs font-medium text-slate-600">Missed Anomaly Rate</div>
                    <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-950">
                      {formatPct(latestEval.missed_anomaly_rate)}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-600">
                      Share of labelled anomalies not flagged at the active decision threshold.
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-white p-4">
                    <div className="text-xs font-medium text-slate-600">Confidence Calibration Error</div>
                    <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-950">
                      {latestEval.ece !== null ? `${(latestEval.ece * 100).toFixed(2)}%` : 'Insufficient Data'}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-600">
                      {latestEval.ece !== null
                        ? 'Lower error indicates confidence scores closely match observed accuracy.'
                        : `Requires ≥ ${data.min_calibration_samples} held-out labelled rows for calibration reliability.`}
                    </div>
                  </div>
                </div>

                {/* Exact Paired McNemar Comparison on Same Held-Out Predictions */}
                {(() => {
                  const mc = latestEval.mcnemar ?? latestEval.ci?.mcnemar ?? null;
                  return (
                    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-xs font-bold text-slate-950">
                            Paired McNemar Test ({displayName} vs. {baselineName})
                          </h3>
                          <p className="text-[11px] text-slate-600 mt-0.5">
                            Exact two-sided binomial comparison on the same {mc?.total_paired ?? latestEval.eval_size} held-out predictions.
                          </p>
                        </div>
                        <span className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-[11px] font-semibold text-slate-800">
                          {mc && mc.exact_two_sided_p_value !== null
                            ? `Exact p = ${mc.exact_two_sided_p_value.toFixed(4)} · ${mc.discordant_pairs} discordant`
                            : mc && mc.status === 'no_discordant_pairs'
                            ? '0 discordant pairs · p unavailable'
                            : 'Paired test unavailable'}
                        </span>
                      </div>

                      {mc ? (
                        <>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                              <div className="text-[11px] text-slate-600">Both Correct</div>
                              <div className="font-mono font-bold text-slate-950 tabular-nums">{mc.both_correct}</div>
                            </div>
                            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                              <div className="text-[11px] text-slate-600">{displayName} Only</div>
                              <div className="font-mono font-bold text-slate-950 tabular-nums">{mc.model_only_correct}</div>
                            </div>
                            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                              <div className="text-[11px] text-slate-600">{baselineName} Only</div>
                              <div className="font-mono font-bold text-slate-950 tabular-nums">{mc.baseline_only_correct}</div>
                            </div>
                            <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                              <div className="text-[11px] text-slate-600">Both Wrong</div>
                              <div className="font-mono font-bold text-slate-950 tabular-nums">{mc.both_wrong}</div>
                            </div>
                          </div>
                          <p className="text-[11px] text-slate-700 leading-relaxed">{mc.note}</p>
                        </>
                      ) : (
                        <p className="text-[11px] text-slate-600">
                          Run a new held-out evaluation to record paired McNemar counts and exact two-sided p-value.
                        </p>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </section>

          {/* Calibration Reliability & Risk-Coverage */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <section className="app-panel p-5 space-y-3">
              <div>
                <h2 className="text-sm font-bold text-slate-950">Confidence Reliability by Bucket</h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Compares reported confidence levels against observed held-out accuracy.
                </p>
              </div>
              {!latestEval || latestEval.reliability_bins.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-5 text-xs text-slate-600">
                  Reliability breakdown unavailable until at least {data.min_calibration_samples} held-out labelled observations are evaluated.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-600 font-medium">
                        <th scope="col" className="py-2 pr-3">Confidence Range</th>
                        <th scope="col" className="py-2 px-3 text-right">Samples</th>
                        <th scope="col" className="py-2 px-3 text-right">Avg Confidence</th>
                        <th scope="col" className="py-2 px-3 text-right">Observed Accuracy</th>
                        <th scope="col" className="py-2 pl-3 text-right">Gap</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {latestEval.reliability_bins.map((bin) => (
                        <tr key={bin.bin_label}>
                          <td className="py-2 pr-3 text-slate-800">{bin.bin_label}</td>
                          <td className="py-2 px-3 text-right text-slate-700">{bin.count}</td>
                          <td className="py-2 px-3 text-right text-slate-700">
                            {bin.avg_confidence !== null ? formatPct(bin.avg_confidence) : '—'}
                          </td>
                          <td className="py-2 px-3 text-right text-slate-900 font-semibold">
                            {bin.empirical_accuracy !== null ? formatPct(bin.empirical_accuracy) : '—'}
                          </td>
                          <td className="py-2 pl-3 text-right text-slate-600">
                            {bin.gap !== null ? formatPct(bin.gap) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="app-panel p-5 space-y-3">
              <div>
                <h2 className="text-sm font-bold text-slate-950">Selective Automation (Risk vs. Coverage)</h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Shows how deferring low-confidence cases to operator review affects accuracy and coverage.
                </p>
              </div>
              {!latestEval || latestEval.risk_coverage.length === 0 ? (
                <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-5 text-xs text-slate-600">
                  Risk-coverage analysis unavailable until a held-out evaluation with labelled rows is completed.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-600 font-medium">
                        <th scope="col" className="py-2 pr-3">Min Confidence</th>
                        <th scope="col" className="py-2 px-3 text-right">Covered</th>
                        <th scope="col" className="py-2 px-3 text-right">Needs Check</th>
                        <th scope="col" className="py-2 px-3 text-right">Coverage</th>
                        <th scope="col" className="py-2 pl-3 text-right">Selective Accuracy</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {latestEval.risk_coverage.map((pt) => (
                        <tr key={pt.threshold}>
                          <td className="py-2 pr-3 text-slate-800">{Math.round(pt.threshold * 100)}%</td>
                          <td className="py-2 px-3 text-right text-slate-700">{pt.accepted_count}</td>
                          <td className="py-2 px-3 text-right text-slate-600">{pt.abstained_count}</td>
                          <td className="py-2 px-3 text-right text-slate-800">{formatPct(pt.coverage)}</td>
                          <td className="py-2 pl-3 text-right font-semibold text-slate-950">
                            {pt.selective_accuracy !== null ? formatPct(pt.selective_accuracy) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          {/* Operational Forecast Modules Readiness */}
          {data.module_readiness && data.module_readiness.length > 0 && (
            <section className="app-panel p-5 space-y-3">
              <div>
                <h2 className="text-sm font-bold text-slate-950">Operational Forecast Modules</h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Current availability, sample coverage, and lifecycle labels for all active warehouse intelligence modules.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                {data.module_readiness.map((mod) => (
                  <div
                    key={mod.key}
                    className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-900">{mod.display_name}</span>
                      <StatusLabel label={mod.enabled ? mod.status_label : 'Archived'} />
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">{mod.summary}</p>
                    <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 pt-1 border-t border-slate-200">
                      <span>
                        Samples: {mod.sample_size}
                        {mod.required_samples > 0 ? ` / ${mod.required_samples}` : ''}
                      </span>
                      <span>{mod.last_updated_utc ? formatRelativeAge(mod.last_updated_utc) : 'No runs'}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Model Card & Validation Status Checklist */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {data.model_card && (
              <section className="app-panel p-5 space-y-3">
                <h2 className="text-sm font-bold text-slate-950 flex items-center gap-2">
                  <FileCheck2 className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
                  <span>Model Card</span>
                </h2>
                <dl className="space-y-2.5 text-xs">
                  <div>
                    <dt className="font-semibold text-slate-800">Intended Use</dt>
                    <dd className="mt-0.5 text-slate-600 leading-relaxed">{data.model_card.intended_use}</dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-800">Inputs</dt>
                    <dd className="mt-0.5 text-slate-600 leading-relaxed">{data.model_card.inputs}</dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-800">Outputs</dt>
                    <dd className="mt-0.5 text-slate-600 leading-relaxed">{data.model_card.outputs}</dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-800">Provenance Policy</dt>
                    <dd className="mt-0.5 text-slate-600 leading-relaxed">{data.model_card.provenance_policy}</dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-slate-800">Known Limitations</dt>
                    <ul className="mt-1 space-y-1 list-disc pl-4 text-slate-600">
                      {data.model_card.limitations.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                </dl>
              </section>
            )}

            {data.validation_checklist && data.validation_checklist.length > 0 && (
              <section className="app-panel p-5 space-y-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-950 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
                    <span>Validation Status</span>
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Deployment readiness checks. Items remain Not Verified until real-world evidence is collected.
                  </p>
                </div>
                <div className="divide-y divide-slate-100">
                  {data.validation_checklist.map((item) => (
                    <div key={item.key} className="py-2.5 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900">{item.label}</div>
                        <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">{item.detail}</p>
                      </div>
                      <div className="shrink-0">{checklistBadge(item.status)}</div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Expandable Physical Verification Protocol (Field Runbook) */}
          <section className="app-panel overflow-hidden">
            <button
              type="button"
              aria-expanded={runbookOpen}
              aria-controls="physical-verification-runbook"
              onClick={() => setRunbookOpen((prev) => !prev)}
              className="w-full px-5 py-4 flex items-center justify-between gap-3 text-left hover:bg-slate-50 transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0D597C]"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <ClipboardCheck className="w-4 h-4 text-[#0D597C] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <h2 className="text-sm font-bold text-slate-950">
                    Physical Verification Protocol (Field Runbook)
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Step-by-step warehouse walkthrough, outage drill, independent observer labelling template, and required sign-off evidence.
                  </p>
                </div>
              </div>
              <span className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 shrink-0">
                <span>{runbookOpen ? 'Hide Runbook' : 'Open Runbook'}</span>
                {runbookOpen ? (
                  <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </span>
            </button>

            {runbookOpen && (
              <div
                id="physical-verification-runbook"
                className="border-t border-slate-200 px-5 py-5 space-y-5 text-xs text-slate-700"
              >
                {/* Rollout Facts vs Pending Hardware Sign-Off */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-1.5">
                    <div className="font-bold text-emerald-950">Verified Software Rollout Facts (Separate from Hardware Sign-Off)</div>
                    <ul className="list-disc pl-4 space-y-1 text-emerald-900">
                      <li>Forecast Performance view is live and strictly isolates REAL vs. SIMULATED data.</li>
                      <li>System status badge truthfully reported DEGRADED at 1/2 active gateways and recovered to LIVE at 2/2 gateways.</li>
                      <li>Current live evaluation evidence: {data.evaluation_history.length} evaluation run(s) and {data.ground_truth_sessions.length} labelled session(s) in {dataMode} mode.</li>
                    </ul>
                  </div>
                  <div className="rounded-xl border border-amber-300 bg-amber-50/80 p-4 space-y-1.5">
                    <div className="font-bold text-amber-950">Still Pending Field &amp; Cross-Demo Verification</div>
                    <ul className="list-disc pl-4 space-y-1 text-amber-950">
                      <li>Physical warehouse hardware walkthrough with independent human labels across both gateways and reference zones.</li>
                      <li>Multi-shift production sign-off, subgroup robustness slicing, human-override thresholds, and scheduled monitoring.</li>
                      <li>Cross-demo shell consistency across other demos remains unverified and is not claimed here.</li>
                    </ul>
                  </div>
                </div>

                {/* 6-Step Field Procedure */}
                <div className="space-y-2">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-800">
                    On-Site Warehouse Walkthrough Procedure
                  </h3>
                  <ol className="grid grid-cols-1 md:grid-cols-2 gap-3 list-decimal list-inside">
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Verify both gateways &amp; reference zones:</span>{' '}
                      Confirm both physical BLE gateways are powered, mapped to their reference zones (Receiving, Storage, Dispatch), and showing fresh heartbeats in LIVE mode before walking tags.
                    </li>
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Walk normal &amp; abnormal routes:</span>{' '}
                      Carry labelled test assets through normal sequences (Receiving → Storage → Dispatch) and scripted abnormal routes (unexpected return, skipped stage, detour zone, extended dwell) across ≥ 2 separate days/shifts.
                    </li>
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Record independent human observer labels:</span>{' '}
                      An observer logs actual zone entry/exit and true anomaly status directly from the floor. Never copy, echo, or derive ground-truth labels from D2 alerts or predictions.
                    </li>
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Capture required metadata per event:</span>{' '}
                      Include exact UTC timestamp (<code className="font-mono">observed_at_utc</code>), <code className="font-mono">site_name</code>, shift ID, <code className="font-mono">asset_id</code>, <code className="font-mono">previous_zone_name</code>, <code className="font-mono">true_zone_name</code>, and physical BLE tag ID in <code className="font-mono">notes</code>.
                    </li>
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Authorized gateway outage &amp; recovery drill:</span>{' '}
                      During an approved test window, disconnect 1 gateway and confirm <code className="font-mono">DEGRADED</code> status + alert; disconnect all gateways and confirm <code className="font-mono">OFFLINE</code>; reconnect all and confirm <code className="font-mono">LIVE</code> recovery.
                    </li>
                    <li className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 leading-relaxed">
                      <span className="font-semibold text-slate-900">Import &amp; run real-only grouped evaluation:</span>{' '}
                      POST the independent log to <code className="font-mono">/api/validation/sessions</code> in LIVE mode with <code className="font-mono">dataset_source: &quot;REAL&quot;</code>, then run held-out evaluation above (By Day / By Site / By Location) and inspect Wilson CIs + paired McNemar counts vs. {baselineName}.
                    </li>
                  </ol>
                </div>

                {/* Label Import JSON Template */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-slate-800">
                      Current Label Import Workflow (<code className="font-mono normal-case">POST /api/validation/sessions</code> · Header <code className="font-mono normal-case">X-Data-Mode: LIVE</code>)
                    </h3>
                    <span className="text-[11px] font-mono text-slate-600">Requires Administrator role</span>
                  </div>
                  <pre className="overflow-x-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-mono text-[11px] leading-relaxed text-slate-900">
                    {SESSION_IMPORT_TEMPLATE}
                  </pre>
                </div>

                {/* Explicit Evidence Matrix for Open Readiness Items */}
                <div className="space-y-1.5">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-slate-800">
                    Evidence Required to Clear Open Readiness Items
                  </h3>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-slate-700 font-semibold">
                          <th scope="col" className="py-2 px-3">Readiness Item</th>
                          <th scope="col" className="py-2 px-3">Required Real-World Evidence</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Physical hardware walkthrough</td>
                          <td className="py-2 px-3 text-slate-700">Signed observer log covering both gateways, reference zones, normal + abnormal routes, and authorized outage/recovery timestamps.</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Held-out evaluation &amp; calibration</td>
                          <td className="py-2 px-3 text-slate-700">≥ {data.min_required_eval_samples} REAL held-out observations for accuracy/F1 and ≥ {data.min_calibration_samples} for calibration reliability across grouped days/sites.</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Statistical significance vs. {baselineName}</td>
                          <td className="py-2 px-3 text-slate-700">≥ 10 discordant REAL pairs on the same held-out test split with exact two-sided McNemar p &lt; 0.05 across multi-shift data.</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Robustness slicing</td>
                          <td className="py-2 px-3 text-slate-700">Stratified accuracy/false-alert audit broken down by zone, shift, BLE tag model, and single vs. dual gateway coverage.</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Human override &amp; scheduled monitoring</td>
                          <td className="py-2 px-3 text-slate-700">Defined acceptable dismissal/override threshold on operator reviews plus recurring scheduled drift/evaluation cadence.</td>
                        </tr>
                        <tr>
                          <td className="py-2 px-3 font-semibold text-slate-900">Production shift sign-off</td>
                          <td className="py-2 px-3 text-slate-700">Multi-shift live comparison against operational warehouse dispatch logs approved by site operations.</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Evaluation History & Ground-Truth Sessions */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <section className="app-panel overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-950">Evaluation Run History ({data.evaluation_history.length})</h2>
                <span className="text-[11px] font-mono text-slate-600">Source: {data.dataset_source}</span>
              </div>
              {data.evaluation_history.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-600">
                  Confirmed empty: no evaluation runs recorded for {dataMode} mode yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-medium">
                        <th scope="col" className="py-2 px-4">Evaluated</th>
                        <th scope="col" className="py-2 px-3">Split</th>
                        <th scope="col" className="py-2 px-3 text-right">Train / Eval</th>
                        <th scope="col" className="py-2 px-3 text-right">F1</th>
                        <th scope="col" className="py-2 px-4 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.evaluation_history.map((run) => (
                        <tr key={run.id}>
                          <td className="py-2 px-4 font-mono text-slate-700 whitespace-nowrap">
                            {formatLocalTime(run.evaluated_at_utc)}
                          </td>
                          <td className="py-2 px-3 text-slate-800">{run.split_strategy}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700">
                            {run.train_size} / {run.eval_size}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                            {run.metrics_sufficient ? formatPct(run.f1_score) : '—'}
                          </td>
                          <td className="py-2 px-4 text-right">
                            <StatusLabel label={run.metrics_sufficient ? 'Evaluated' : 'Insufficient Data'} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {dataMode === 'LIVE' && <section className="app-panel space-y-2 p-4 text-sm">
              <h2 className="font-bold">Live validation quality</h2>
              {data.quality ? <>
                <p>{data.quality.closedSessions} closed sessions · {data.quality.labelledRows} observations · {data.quality.unmatchedZones} without a recent zone estimate</p>
                <p>Mean detection delay: {data.quality.meanDetectionSeconds === null ? 'Awaiting detected, labelled anomalies' : data.quality.meanDetectionSeconds.toFixed(1) + ' s'}</p>
                <p>False alerts per audited asset-hour: {data.quality.falseAlertsPerAuditedAssetHour === null ? 'Awaiting covered label windows' : data.quality.falseAlertsPerAuditedAssetHour.toFixed(2)}</p>
                <p>Estimated packet gaps in recent sample: {data.quality.packetGapEstimate.estimatedMissing ?? 'Unavailable'} · {data.quality.packetGapEstimate.packets} packets. Gap estimates use the ingest cadence assumption. A measured loss rate needs independent packet counts.</p>
                <h3 className="font-semibold">Zone confusion</h3>
                {data.quality.zoneConfusion.length ? <table className="w-full text-left text-xs">
                  <thead><tr><th>Observed zone</th><th>Estimated zone</th><th>Count</th></tr></thead>
                  <tbody>{data.quality.zoneConfusion.map(cell => <tr key={cell.actual + ':' + cell.predicted}>
                    <td>{cell.actual}</td><td>{cell.predicted}</td><td>{cell.count}</td>
                  </tr>)}</tbody></table> : <p>Import and close an independently labelled Live session.</p>}
              </> : <p>Live quality report unavailable. Refresh to retry.</p>}
            </section>}
            <section className="app-panel overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-950">
                  Labelled Verification Sessions ({data.ground_truth_sessions.length})
                </h2>
                <span className="text-[11px] font-mono text-slate-600">
                  {data.total_ground_truth_observations} total rows
                </span>
              </div>
              {data.ground_truth_sessions.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-600">
                  Confirmed empty: no labelled ground-truth verification sessions recorded in {dataMode} mode yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-medium">
                        <th scope="col" className="py-2 px-4">Session</th>
                        <th scope="col" className="py-2 px-3">Site</th>
                        <th scope="col" className="py-2 px-3">Source</th>
                        <th scope="col" className="py-2 px-3 text-right">Rows</th>
                        <th scope="col" className="py-2 px-4 text-right">Recorded</th>
                        {dataMode === 'LIVE' && <th scope="col" className="py-2 px-4">Status</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.ground_truth_sessions.map((s) => (
                        <tr key={s.id}>
                          <td className="py-2 px-4 font-medium text-slate-900">{s.session_name}</td>
                          <td className="py-2 px-3 text-slate-700">{s.site_name}</td>
                          <td className="py-2 px-3">
                            <StatusLabel label={s.dataset_source === 'SIMULATED' ? 'SIMULATED' : 'LIVE'} />
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-800">
                            {s.observation_count}
                          </td>
                          <td className="py-2 px-4 text-right font-mono text-slate-600 whitespace-nowrap">
                            {formatLocalTime(s.created_at_utc)}
                          </td>
                          {dataMode === 'LIVE' && <td className="py-2 px-4">
                            {s.ended_at_utc ? 'Closed' : canManageModels ? <button type="button" className="font-semibold text-[#0D597C] underline"
                              onClick={() => confirmAction({ title: 'Close verification session', message: 'Use the recorded observation span for Live validation.',
                                confirmLabel: 'Close session', onConfirm: () => {
                                  void apiFetch('/api/validation/sessions/' + s.id + '/close', { method: 'POST', modeOverride: 'LIVE' })
                                    .then(() => { notify('success', 'Live verification session closed.'); return reload(); })
                                    .catch(err => notify('error', err instanceof Error ? err.message : 'Session closeout failed.'));
                                } })}>Close session</button> : 'Open'}
                          </td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
};
