import React, { useEffect, useState } from 'react';
import { Download, Check, Search as SearchIcon, MessageSquare, ShieldAlert, AlertTriangle } from 'lucide-react';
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

  const renderEmptyState = () => {
    if (anomalies.length === 0 && !movementEvidence?.sample_size) {
      return (
        <div className="p-12 text-center space-y-2">
          <ShieldAlert className="w-7 h-7 text-slate-300 mx-auto" aria-hidden="true" />
          <div className="text-sm font-medium text-slate-700">No movement data available.</div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Workflow compliance cannot be verified until BLE observations and zone transitions are recorded in{' '}
            {dataMode === 'DEMO' ? 'SIMULATED' : 'LIVE'} mode.
          </p>
        </div>
      );
    }
    if (anomalies.length === 0) {
      return (
        <div className="p-12 text-center space-y-2">
          <ShieldAlert className="w-7 h-7 text-emerald-500 mx-auto" aria-hidden="true" />
          <div className="text-sm font-medium text-slate-800">
            {dataMode === 'DEMO'
              ? 'No anomalies detected in observed simulated movements.'
              : 'No anomalies detected in observed movements.'}
          </div>
          <p className="text-xs text-slate-500">
            n={movementEvidence?.sample_size} observed zone transitions · {dataMode === 'DEMO' ? 'SIMULATED' : 'REAL'} · Last transition{' '}
            {movementEvidence?.last_observed_utc ? formatLocalTime(movementEvidence.last_observed_utc) : 'unavailable'}
          </p>
        </div>
      );
    }
    return (
      <div className="p-12 text-center space-y-2">
        <ShieldAlert className="w-7 h-7 text-slate-300 mx-auto" aria-hidden="true" />
        <div className="text-sm font-medium text-slate-700">No anomalies match the selected filters</div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Workflow Anomaly Detection</h1>
          <p className="text-sm text-slate-500">
            Flags unusual asset movement and deviations from expected workflows ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <button
          type="button"
          disabled={filtered.length === 0}
          onClick={() =>
            exportRowsToCsv(`anomalies_${dataMode.toLowerCase()}.csv`, filtered as unknown as Array<Record<string, unknown>>)
          }
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" /> Export Incidents CSV
        </button>
      </div>

      {data?.analyticsMeta && (
        <AnalyticsProvenanceBar meta={data.analyticsMeta} label="Route Anomaly Detection basis" />
      )}

      {error && data && <PageErrorBanner message={error} onRetry={() => void reload()} />}

      {dataMode === 'LIVE' && dataSufficiency && !dataSufficiency.sufficient_for_anomaly && (
        <div className="bg-white border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <div className="font-semibold text-slate-900">Zone-Sequence Anomaly Scoring: Data Insufficient</div>
              <div className="text-slate-600 mt-0.5">{dataSufficiency.reasons.join(' · ')}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActivePage('gateways')}
            className="px-3 py-1.5 font-medium bg-amber-600 hover:bg-amber-700 text-white rounded-lg shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
          >
            Configure Gateway Zones
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="text"
            aria-label="Search anomalies"
            placeholder="Search Anomaly ID, Asset, Trigger, Type..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
          />
        </div>
        <select
          aria-label="Filter by severity"
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value)}
          className="text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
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
          className="text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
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
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <th className="py-2.5 px-4">Anomaly ID</th>
                      <th className="py-2.5 px-3">Asset</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Detected</th>
                      <th className="py-2.5 px-3">Current → Expected</th>
                      <th className="py-2.5 px-3 text-right">Risk Index</th>
                      <th className="py-2.5 px-3">Confidence</th>
                      <th className="py-2.5 px-3">Severity</th>
                      <th className="py-2.5 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filtered.map((an) => {
                      const evidenceNote = an.abstention_reason || an.uncertainty_note || null;
                      return (
                        <tr
                          key={an.anomaly_uid}
                          tabIndex={0}
                          onClick={() => setSelectedUid(an.anomaly_uid)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedUid(an.anomaly_uid);
                            }
                          }}
                          className={`cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#EA580C] ${
                            selected?.anomaly_uid === an.anomaly_uid ? 'bg-[#FFF7ED]' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="py-2.5 px-4 font-mono font-semibold text-[#C2410C]">{an.anomaly_uid}</td>
                          <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">{an.asset_id}</td>
                          <td className="py-2.5 px-3 font-medium text-slate-900">{an.anomaly_type}</td>
                          <td className="py-2.5 px-3 font-mono text-slate-500 whitespace-nowrap">
                            {formatLocalTime(an.detection_ts_utc)}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {an.current_zone_name || '—'} / {an.expected_zone_name || '—'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            <span className="font-bold text-slate-900">{an.anomaly_score}</span>
                            <span className="text-slate-400"> ({an.markov_score}/{an.rules_score})</span>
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
            <div className="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-4">
              <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <div className="text-xs font-mono font-semibold text-[#C2410C]">
                    {selected.anomaly_uid} · {selected.asset_id}
                  </div>
                  <h2 className="text-base font-bold text-slate-900">{selected.anomaly_type}</h2>
                </div>
                <div className="flex flex-col items-end gap-1.5">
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
                    <div className="font-semibold text-slate-800">Trigger Condition</div>
                    <div className="text-slate-600 mt-0.5">{selected.trigger_condition}</div>
                  </div>
                )}
                <div className="p-3 bg-slate-50 rounded-lg space-y-1">
                  <div className="font-semibold text-slate-800">Why Classified as Anomalous</div>
                  <p className="text-slate-600 leading-relaxed">{selected.explanation}</p>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-center">
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-500">Composite</div>
                    <div className="text-sm font-bold text-slate-900">{selected.anomaly_score}</div>
                  </div>
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-500">Route History</div>
                    <div className="text-sm font-bold text-[#C2410C]">{selected.markov_score}</div>
                  </div>
                  <div className="p-2 bg-slate-50 rounded-lg">
                    <div className="text-[11px] text-slate-500">Rules</div>
                    <div className="text-sm font-bold text-slate-800">{selected.rules_score}</div>
                  </div>
                </div>
                <div>
                  <span className="font-semibold text-slate-700">Expected Route:</span>{' '}
                  <span className="font-mono text-slate-600">{selected.expected_route.join(' → ')}</span>
                </div>
                <div>
                  <span className="font-semibold text-slate-700">Actual Route:</span>{' '}
                  <span className="font-mono text-red-700">{selected.actual_route.join(' → ') || 'N/A'}</span>
                </div>
                <div className="p-2.5 bg-[#FFF7ED] border border-[#FED7AA] rounded-lg text-slate-800">
                  <strong>Recommended Action:</strong> {selected.recommended_action}
                </div>
                {(selected.abstention_reason || selected.uncertainty_note) && (
                  <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900">
                    <strong>Evidence-Backed Uncertainty / Abstention:</strong>{' '}
                    {selected.abstention_reason || selected.uncertainty_note}
                  </div>
                )}
              </div>

              {/* Operator Action Buttons */}
              <div className="space-y-2 pt-2 border-t border-slate-200">
                <div className="text-xs font-semibold text-slate-700">Operator Actions</div>
                {canActionAnomalies ? (
                  <>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleAction(selected.anomaly_uid, 'acknowledge')}
                        className="px-2.5 py-1.5 text-xs font-medium bg-amber-50 border border-amber-200 text-amber-800 hover:bg-amber-100 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                      >
                        Acknowledge
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleAction(selected.anomaly_uid, 'investigate')}
                        className="px-2.5 py-1.5 text-xs font-medium bg-[#FFF1E6] border border-[#FED7AA] text-[#C2410C] hover:bg-[#FFEDD5] rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                      >
                        Investigate
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleAction(selected.anomaly_uid, 'resolve', commentText || 'Resolved by operator')
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                      >
                        <Check className="w-3 h-3" aria-hidden="true" /> Resolve
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleAction(selected.anomaly_uid, 'dismiss', commentText || 'Dismissed as false positive')
                        }
                        className="px-2.5 py-1.5 text-xs font-medium bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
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
                        className="flex-1 text-xs bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-lg px-2.5 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          commentText.trim() && void handleAction(selected.anomaly_uid, 'comment', commentText)
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-900 hover:bg-slate-800 text-white rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
                      >
                        <MessageSquare className="w-3 h-3" aria-hidden="true" /> Note
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-slate-500">
                    Read-only access ({user?.role_name}). Operator, Manager, or Administrator role is required to acknowledge or resolve anomalies.
                  </p>
                )}
              </div>

              {/* Operator Audit Trail */}
              <div className="pt-2 border-t border-slate-200">
                <div className="text-xs font-semibold text-slate-700 mb-2">Operator Audit Trail</div>
                {selectedActions.length === 0 ? (
                  <div className="text-xs text-slate-400">No operator actions recorded yet.</div>
                ) : (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto text-xs">
                    {selectedActions.map((act) => (
                      <div key={act.id} className="p-2 bg-slate-50 rounded border border-slate-100">
                        <div className="flex justify-between font-medium text-slate-800">
                          <span>
                            {act.action_type} · {act.actor_username}
                          </span>
                          <span className="font-mono text-[11px] text-slate-400">
                            {formatLocalTime(act.created_at_utc)}
                          </span>
                        </div>
                        {act.comment && <div className="text-slate-600 mt-0.5">{act.comment}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
