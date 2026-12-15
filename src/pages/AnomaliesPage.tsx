import React, { useEffect, useState } from 'react';
import { Download, Check, Search as SearchIcon, MessageSquare, ShieldAlert, AlertTriangle, X } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import { useApp } from '../context/AppContext.js';
import {
  AnalyticsProvenanceBar,
  ConfidenceBadge,
  PageErrorBanner,
  PageLoadingPanel,
  SeverityBadge,
  StatusLabel,
} from '../components/StatusBadge.js';
import type {
  AnalyticsProvenanceMeta,
  Anomaly,
  DataSufficiencyReport,
  OperatorAction,
} from '../types/index.js';

interface AnomaliesResponse {
  anomalies: Anomaly[];
  operatorActions: OperatorAction[];
  movementEvidence?: { sample_size: number; last_observed_utc: string | null };
  analyticsMeta?: AnalyticsProvenanceMeta;
  dataSufficiency?: DataSufficiencyReport;
  methodology?: { enabled: boolean; threshold: number };
  markovSummary?: { total_transitions: number; min_required_transitions: number; learning_status: string };
}

export const AnomaliesPage: React.FC = () => {
  const { dataMode, refreshTick, notify, setActivePage, user } = useApp();
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [severityFilter, setSeverityFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [commentText, setCommentText] = useState('');

  const canActionAnomalies = hasPermission(user, 'write:anomalies');

  const { data, loading, error, reload } = useModeData<AnomaliesResponse>(
    dataMode,
    refreshTick,
    (mode) => apiFetch<AnomaliesResponse>('/api/anomalies', { modeOverride: mode })
  );

  // Clear selected anomaly when switching between LIVE and DEMO modes
  useEffect(() => {
    setSelectedUid(null);
  }, [dataMode]);

  const anomalies = data?.anomalies || [];
  const actions = data?.operatorActions || [];
  const movementEvidence = data?.movementEvidence ?? null;
  const dataSufficiency = data?.dataSufficiency || null;
  const selected = selectedUid ? anomalies.find((a) => a.anomaly_uid === selectedUid) || null : null;

  const handleAction = async (anomalyUid: string, action: string, comment?: string) => {
    try {
      await apiFetch(`/api/anomalies/${anomalyUid}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, comment }),
      });
      notify('success', `Anomaly ${anomalyUid} updated (${action})`);
      setCommentText('');
      await reload();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Action failed');
    }
  };

  const filtered = anomalies.filter((a) => {
    if (severityFilter !== 'ALL' && a.severity !== severityFilter) return false;
    if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
    if (
      search &&
      !`${a.anomaly_uid} ${a.asset_id} ${a.anomaly_type} ${a.explanation} ${a.trigger_condition || ''}`
        .toLowerCase()
        .includes(search.toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  const selectedActions = selected ? actions.filter((act) => act.entity_id === selected.anomaly_uid) : [];

  const handleRowPointerClick = (e: React.MouseEvent<HTMLTableRowElement>, anomalyUid: string) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea, [role="tooltip"], [data-row-isolate="true"]')) {
      return;
    }
    setSelectedUid(anomalyUid);
  };

  const renderEmptyState = () => {
    if (anomalies.length === 0 && !movementEvidence?.sample_size) {
      return (
        <div className="p-12 text-center space-y-2">
          <ShieldAlert className="w-7 h-7 text-slate-500 mx-auto" aria-hidden="true" />
          <div className="text-sm font-medium text-slate-800">No movement data available.</div>
          <p className="text-xs text-slate-600 max-w-md mx-auto">
            Workflow compliance cannot be verified until BLE observations and zone transitions are recorded in{' '}
            {dataMode === 'DEMO' ? 'SIMULATED' : 'LIVE'} mode.
          </p>
        </div>
      );
    }
    if (anomalies.length === 0) {
      return (
        <div className="p-12 text-center space-y-2">
          <ShieldAlert className="w-7 h-7 text-emerald-600 mx-auto" aria-hidden="true" />
          <div className="text-sm font-medium text-slate-900">
            {dataMode === 'DEMO'
              ? 'No anomalies detected in observed simulated movements.'
              : 'No anomalies detected in observed movements.'}
          </div>
          <p className="text-xs text-slate-600">
            n={movementEvidence?.sample_size} observed zone transitions · {dataMode === 'DEMO' ? 'SIMULATED' : 'REAL'} · Last transition{' '}
            {movementEvidence?.last_observed_utc ? formatLocalTime(movementEvidence.last_observed_utc) : 'unavailable'}
          </p>
        </div>
      );
    }
    return (
      <div className="p-12 text-center space-y-2">
        <ShieldAlert className="w-7 h-7 text-slate-500 mx-auto" aria-hidden="true" />
        <div className="text-sm font-medium text-slate-800">No anomalies match the selected filters</div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Workflow Anomaly Detection</h1>
          <p className="text-sm text-slate-600">
            Flags unusual asset movement and deviations from expected workflows ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <button
          type="button"
          disabled={filtered.length === 0}
          onClick={() =>
            exportRowsToCsv(`anomalies_${dataMode.toLowerCase()}.csv`, filtered as unknown as Array<Record<string, unknown>>)
          }
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" /> Export Incidents CSV
        </button>
      </div>

      <details open className="group rounded-xl border border-slate-200 bg-white px-4 py-3.5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
        <summary className="cursor-pointer flex flex-wrap items-center justify-between gap-2 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0D597C] dark:text-slate-100">
          <span>How anomalies are detected and evaluated</span>
          <span className="flex flex-wrap items-center gap-2 text-xs font-normal">
            {data?.methodology && (
              <span className="rounded-md bg-[#EBF6FB] border border-[#B6DFEF] px-2 py-0.5 font-mono font-semibold text-[#09415B]">
                {data.methodology.enabled ? `Alert at ≥ ${data.methodology.threshold}/100` : 'Detection paused'}
              </span>
            )}
            {data?.markovSummary && (
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                Markov: {data.markovSummary.total_transitions}/{data.markovSummary.min_required_transitions} transitions ({data.markovSummary.learning_status === 'ACTIVE' ? 'Active' : 'Learning'})
              </span>
            )}
          </span>
        </summary>

        <div className="mt-4 space-y-4">
          <ol className="grid list-inside list-decimal gap-3 text-xs leading-relaxed text-slate-700 dark:text-slate-300 md:grid-cols-2">
            <li className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800/60">
              <strong>Establish movement.</strong> After at least two non-duplicate BLE observations inside a 15s RSSI softmax window, compare the estimated zone (transition confidence ≥ 52%; top-2 gateway margin &lt; 3.5 dB flags Needs Check) and asset route against the configured workflow.
            </li>
            <li className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800/60">
              <strong>Apply deterministic rules.</strong> Score Sequence Regression (90), Out-of-Sequence / Skipped Stage (88), Route Deviation (85), Repeated Zone Visit (76), Extended Dwell (&gt; zone max_dwell_sec, 65–95), and Irregular IMU Movement (accelerometer delta &gt; 4.2 m/s², 78).
            </li>
            <li className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800/60">
              <strong>Score transition rarity (Markov).</strong> A first-order Laplace-smoothed Markov chain (α = 1.0) learns zone transition probabilities across Receiving, Storage, Dispatch, and Other. Rare or unseen transitions produce higher surprisal scores.
              {data?.markovSummary && (
                <> ({data.markovSummary.total_transitions}/{data.markovSummary.min_required_transitions} transitions recorded.)</>
              )}
            </li>
            <li className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800/60">
              <strong>Combine &amp; classify severity.</strong> When Markov is active, Composite Score = 0.55 × Markov + 0.45 × Rules (otherwise 100% Rules). Qualifying incidents (≥ {data?.methodology?.threshold ?? 60}) are classified as <strong>High (≥ 75)</strong>, <strong>Medium (45–74)</strong>, or <strong>Low (&lt; 45)</strong>.
            </li>
          </ol>

          <div className="grid gap-2 text-[11px] sm:grid-cols-3">
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-800">
              <div className="font-semibold text-slate-900 dark:text-slate-100">Grouped Validation Splits</div>
              <div className="text-slate-600 dark:text-slate-400">Ground-truth labels grouped by day, site, or location to prevent temporal/spatial leakage across train and eval sets.</div>
            </div>
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-800">
              <div className="font-semibold text-slate-900 dark:text-slate-100">Classification &amp; Calibration Metrics</div>
              <div className="text-slate-600 dark:text-slate-400">Precision, Recall, F1, false alerts/shift, missed-anomaly rate, Wilson 95% CIs, ECE reliability bins, and Risk-Coverage curves.</div>
            </div>
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-800">
              <div className="font-semibold text-slate-900 dark:text-slate-100">Baseline Significance &amp; Isolation</div>
              <div className="text-slate-600 dark:text-slate-400">Exact paired McNemar test compares Markov vs. Rules-only baseline; REAL and SIMULATED datasets remain strictly isolated.</div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs leading-relaxed text-slate-700 dark:border-slate-800 dark:text-slate-300">
            <p className="max-w-3xl">
              <strong>Review &amp; auditability:</strong> Open any incident row below to inspect its exact trigger condition, component Markov/Rules scores, localization confidence, and supporting raw packets before acknowledging or resolving.
            </p>
            <button type="button" onClick={() => setActivePage('forecast-performance')} className="inline-flex items-center gap-1 rounded-lg bg-[#EBF6FB] border border-[#B6DFEF] px-3 py-1.5 font-semibold text-[#09415B] hover:bg-[#DCF0F9] focus-visible:outline-2 focus-visible:outline-[#0D597C]">
              Open Forecast Performance
            </button>
          </div>
        </div>
      </details>

      {data?.analyticsMeta && (
        <AnalyticsProvenanceBar meta={data.analyticsMeta} label="Route Anomaly Detection basis" />
      )}

      {error && data && <PageErrorBanner message={error} onRetry={() => void reload()} />}

      {dataMode === 'LIVE' && dataSufficiency && !dataSufficiency.sufficient_for_anomaly && (
        <div className="bg-white border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <div className="font-semibold text-slate-900">Zone-Sequence Anomaly Scoring: Data Insufficient</div>
              <div className="text-slate-700 mt-0.5">{dataSufficiency.reasons.join(' · ')}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActivePage('gateways')}
            className="px-3 py-1.5 font-semibold bg-[#0D597C] hover:bg-[#09415B] text-white rounded-lg shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
          >
            Configure Gateway Zones
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <SearchIcon className="w-4 h-4 text-slate-600 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="text"
            aria-label="Search anomalies"
            placeholder="Search Anomaly ID, Asset, Trigger, Type..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white border border-slate-300 text-slate-900 placeholder:text-slate-600 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
          />
        </div>
        <select
          aria-label="Filter by severity"
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value)}
          className="text-sm border border-slate-300 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <option value="ALL">All Severities</option>
          <option value="High">High</option>
          <option value="Medium">Medium</option>
          <option value="Low">Low</option>
        </select>
        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm border border-slate-300 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
        >
          <option value="ALL">All Statuses</option>
          <option value="Open">Open</option>
          <option value="Acknowledged">Acknowledged</option>
          <option value="Under Investigation">Under Investigation</option>
          <option value="Resolved">Resolved</option>
          <option value="Dismissed">Dismissed</option>
        </select>
      </div>

      {loading && !data ? (
        <PageLoadingPanel label={`Loading ${dataMode === 'DEMO' ? 'simulated' : 'live'} anomalies...`} />
      ) : error && !data ? (
        <PageErrorBanner message={error} onRetry={() => void reload()} blocking />
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-start">
          <div
            className={`${
              selected ? 'xl:col-span-2' : 'xl:col-span-3'
            } bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden`}
          >
            {filtered.length === 0 ? (
              renderEmptyState()
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <caption className="sr-only">
                    Detected workflow anomalies. Activate an Anomaly ID button to inspect incident details.
                  </caption>
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-700 font-semibold">
                      <th scope="col" className="py-2.5 px-4">Anomaly ID</th>
                      <th scope="col" className="py-2.5 px-3">Asset</th>
                      <th scope="col" className="py-2.5 px-3">Type</th>
                      <th scope="col" className="py-2.5 px-3">Detected</th>
                      <th scope="col" className="py-2.5 px-3">Observed / Expected Zone</th>
                      <th scope="col" className="py-2.5 px-3 text-right">Risk Index</th>
                      <th scope="col" className="py-2.5 px-3">Confidence</th>
                      <th scope="col" className="py-2.5 px-3">Severity</th>
                      <th scope="col" className="py-2.5 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filtered.map((an) => {
                      const evidenceNote = an.abstention_reason || an.uncertainty_note || null;
                      const isSelected = selected?.anomaly_uid === an.anomaly_uid;
                      return (
                        <tr
                          key={an.anomaly_uid}
                          onClick={(e) => handleRowPointerClick(e, an.anomaly_uid)}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? 'bg-[#EBF6FB]' : 'hover:bg-slate-50'
                          }`}
                        >
                          <th scope="row" className="py-2.5 px-4 text-left font-normal">
                            <button
                              type="button"
                              aria-expanded={isSelected}
                              aria-label={`Inspect anomaly ${an.anomaly_uid} for asset ${an.asset_id} (${an.anomaly_type})`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedUid(an.anomaly_uid);
                              }}
                              className="inline-flex items-center rounded px-1 -mx-1 py-0.5 font-mono font-semibold text-[#0D597C] hover:text-[#09415B] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                            >
                              {an.anomaly_uid}
                            </button>
                          </th>
                          <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">{an.asset_id}</td>
                          <td className="py-2.5 px-3 font-medium text-slate-900">{an.anomaly_type}</td>
                          <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                            {formatLocalTime(an.detection_ts_utc)}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {an.current_zone_name || '—'} / {an.expected_zone_name || '—'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <span className="font-bold text-slate-900">{an.anomaly_score}</span>
                            <span className="text-slate-600"> ({an.markov_score}/{an.rules_score})</span>
                          </td>
                          <td className="py-2.5 px-3">
                            <ConfidenceBadge
                              category={an.confidence_category}
                              score={an.confidence_score}
                              uncertaintyReason={evidenceNote}
                              compact
                            />
                          </td>
                          <td className="py-2.5 px-3">
                            <SeverityBadge severity={an.severity} compact />
                          </td>
                          <td className="py-2.5 px-4">
                            <StatusLabel label={an.status} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Anomaly Detail View & Operator Actions */}
          {selected && (
            <section
              aria-labelledby="anomaly-detail-heading"
              className="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-4"
            >
              <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-3">
                <div className="min-w-0">
                  <div className="text-xs font-mono font-semibold text-[#0D597C]">
                    {selected.anomaly_uid} · {selected.asset_id}
                  </div>
                  <h2 id="anomaly-detail-heading" className="text-base font-bold text-slate-900">
                    {selected.anomaly_type}
                  </h2>
                </div>
                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setSelectedUid(null)}
                    aria-label={`Close details for ${selected.anomaly_uid}`}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" /> Close
                  </button>
                  <SeverityBadge severity={selected.severity} />
                  <ConfidenceBadge
                    category={selected.confidence_category}
                    score={selected.confidence_score}
                    uncertaintyReason={selected.abstention_reason || selected.uncertainty_note}
                  />
                </div>
              </div>

              <div className="space-y-2 text-xs">
                {selected.trigger_condition && (
                  <div className="p-2.5 bg-slate-100 rounded-lg border border-slate-200">
                    <div className="font-semibold text-slate-900">Trigger Condition</div>
                    <div className="text-slate-700 mt-0.5">{selected.trigger_condition}</div>
                  </div>
                )}
                <div className="p-3 bg-slate-50 rounded-lg space-y-1">
                  <div className="font-semibold text-slate-900">Why Classified as Anomalous</div>
                  <p className="text-slate-700 leading-relaxed">{selected.explanation}</p>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-center">
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-600">Composite</div>
                    <div className="text-sm font-bold text-slate-900">{selected.anomaly_score}</div>
                  </div>
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-600">Route History</div>
                    <div className="text-sm font-bold text-[#0D597C]">{selected.markov_score}</div>
                  </div>
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-600">Rules</div>
                    <div className="text-sm font-bold text-slate-900">{selected.rules_score}</div>
                  </div>
                </div>
                <div>
                  <span className="font-semibold text-slate-800">Expected Route:</span>{' '}
                  <span className="font-mono text-slate-700">{selected.expected_route.join(' → ')}</span>
                </div>
                <div>
                  <span className="font-semibold text-slate-800">Actual Route:</span>{' '}
                  <span className="font-mono text-red-700">{selected.actual_route.join(' → ') || 'N/A'}</span>
                </div>
                <div className="p-2.5 bg-[#EBF6FB] border border-[#B6DFEF] rounded-lg text-slate-900">
                  <strong>Recommended Action:</strong> {selected.recommended_action}
                </div>
                {(selected.abstention_reason || selected.uncertainty_note) && (
                  <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-lg text-amber-950">
                    <strong>Evidence-Backed Uncertainty / Abstention:</strong>{' '}
                    {selected.abstention_reason || selected.uncertainty_note}
                  </div>
                )}
              </div>

              {/* Operator Action Buttons */}
              <div className="space-y-2 pt-2 border-t border-slate-200">
                <div className="text-xs font-semibold text-slate-800">Operator Actions</div>
                {canActionAnomalies ? (
                  <>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleAction(selected.anomaly_uid, 'acknowledge')}
                        className="px-2.5 py-1.5 text-xs font-medium bg-amber-50 border border-amber-300 text-amber-900 hover:bg-amber-100 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      >
                        Acknowledge
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleAction(selected.anomaly_uid, 'investigate')}
                        className="px-2.5 py-1.5 text-xs font-medium bg-[#EBF6FB] border border-[#B6DFEF] text-[#09415B] hover:bg-[#DCF0F9] rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      >
                        Investigate
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleAction(selected.anomaly_uid, 'resolve', commentText || 'Resolved by operator')
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-emerald-700 text-white hover:bg-emerald-800 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      >
                        <Check className="w-3 h-3" aria-hidden="true" /> Resolve
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleAction(selected.anomaly_uid, 'dismiss', commentText || 'Dismissed as false positive')
                        }
                        className="px-2.5 py-1.5 text-xs font-medium bg-slate-100 text-slate-800 hover:bg-slate-200 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      >
                        Dismiss
                      </button>
                    </div>

                    <div className="flex gap-2 pt-1">
                      <input
                        type="text"
                        aria-label="Operator note"
                        placeholder="Add operator note or resolution reason..."
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        className="flex-1 text-xs bg-white border border-slate-300 text-slate-900 placeholder:text-slate-600 rounded-lg px-2.5 py-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          commentText.trim() && void handleAction(selected.anomaly_uid, 'comment', commentText)
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 text-white rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
                      >
                        <MessageSquare className="w-3 h-3" aria-hidden="true" /> Note
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-slate-600">
                    Read-only access ({user?.role_name}). Operator, Manager, or Administrator role is required to acknowledge or resolve anomalies.
                  </p>
                )}
              </div>

              {/* Operator Audit Trail */}
              <div className="pt-2 border-t border-slate-200">
                <div className="text-xs font-semibold text-slate-800 mb-2">Operator Audit Trail</div>
                {selectedActions.length === 0 ? (
                  <div className="text-xs text-slate-600">No operator actions recorded yet.</div>
                ) : (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto text-xs">
                    {selectedActions.map((act) => (
                      <div key={act.id} className="p-2 bg-slate-50 rounded border border-slate-200">
                        <div className="flex justify-between font-medium text-slate-900">
                          <span>
                            {act.action_type} · {act.actor_username}
                          </span>
                          <span className="font-mono text-[11px] text-slate-600">
                            {formatLocalTime(act.created_at_utc)}
                          </span>
                        </div>
                        {act.comment && <div className="text-slate-700 mt-0.5">{act.comment}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
