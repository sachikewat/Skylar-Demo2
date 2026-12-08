import React, { useEffect, useState, useCallback } from 'react';
import { Download, Check, Search as SearchIcon, MessageSquare, ShieldAlert, AlertTriangle } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { Anomaly, DataSufficiencyReport, OperatorAction } from '../types/index.js';

export const AnomaliesPage: React.FC = () => {
  const { dataMode, refreshTick, notify, setActivePage } = useApp();
  const [anomalies, setAnomalies] = useState<Anomaly[]>([]);
  const [actions, setActions] = useState<OperatorAction[]>([]);
  const [movementEvidence, setMovementEvidence] = useState<{ sample_size: number; last_observed_utc: string | null } | null>(null);
  const [dataSufficiency, setDataSufficiency] = useState<DataSufficiencyReport | null>(null);
  const [selected, setSelected] = useState<Anomaly | null>(null);
  const [severityFilter, setSeverityFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [commentText, setCommentText] = useState('');

  const load = useCallback(async () => {
    const res = await apiFetch<{
      anomalies: Anomaly[];
      operatorActions: OperatorAction[];
      movementEvidence?: { sample_size: number; last_observed_utc: string | null };
      dataSufficiency?: DataSufficiencyReport;
    }>('/api/anomalies');
    setAnomalies(res.anomalies);
    setActions(res.operatorActions);
    setMovementEvidence(res.movementEvidence ?? null);
    setDataSufficiency(res.dataSufficiency || null);
    if (selected) {
      const updated = res.anomalies.find((a) => a.anomaly_uid === selected.anomaly_uid);
      if (updated) setSelected(updated);
    }
  }, [selected]);

  useEffect(() => {
    load().catch(() => {});
  }, [dataMode, refreshTick]);

  const handleAction = async (anomalyUid: string, action: string, comment?: string) => {
    try {
      await apiFetch(`/api/anomalies/${anomalyUid}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, comment }),
      });
      notify('success', `Anomaly ${anomalyUid} updated (${action})`);
      setCommentText('');
      load();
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
          <ShieldAlert className="w-7 h-7 text-slate-300 dark:text-slate-600 mx-auto" />
          <div className="text-sm font-medium text-slate-700 dark:text-slate-300">
            No movement data available.
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Workflow compliance cannot be verified until BLE observations and zone transitions are recorded in {dataMode === 'DEMO' ? 'SIMULATED' : 'LIVE'} mode.
          </p>
        </div>
      );
    }
    if (anomalies.length === 0) {
      return (
        <div className="p-12 text-center space-y-2">
          <ShieldAlert className="w-7 h-7 text-emerald-500 dark:text-emerald-400 mx-auto" />
          <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
            {dataMode === 'DEMO'
              ? 'No anomalies detected in observed simulated movements.'
              : 'No anomalies detected in observed movements.'}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            n={movementEvidence?.sample_size} observed zone transitions · {dataMode === 'DEMO' ? 'SIMULATED' : 'REAL'} · Last transition {movementEvidence?.last_observed_utc ? formatLocalTime(movementEvidence.last_observed_utc) : 'unavailable'}
          </p>
        </div>
      );
    }
    return (
      <div className="p-12 text-center space-y-2">
        <ShieldAlert className="w-7 h-7 text-slate-300 dark:text-slate-600 mx-auto" />
        <div className="text-sm font-medium text-slate-700 dark:text-slate-300">No anomalies match the selected filters</div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Workflow Anomaly Detection</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Flags unusual asset movement and deviations from expected workflows ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <button
          onClick={() => exportRowsToCsv(`anomalies_${dataMode.toLowerCase()}.csv`, filtered as unknown as Array<Record<string, unknown>>)}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
        >
          <Download className="w-3.5 h-3.5" /> Export Incidents CSV
        </button>
      </div>

      {dataMode === 'LIVE' && dataSufficiency && !dataSufficiency.sufficient_for_anomaly && (
        <div className="bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800/80 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                Zone-Sequence Anomaly Scoring: Data Insufficient
              </div>
              <div className="text-slate-600 dark:text-slate-300 mt-0.5">
                {dataSufficiency.reasons.join(' · ')}
              </div>
            </div>
          </div>
          <button
            onClick={() => setActivePage('gateways')}
            className="px-3 py-1.5 font-medium bg-amber-600 hover:bg-amber-700 text-white rounded-lg shrink-0"
          >
            Configure Gateway Zones
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <SearchIcon className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search Anomaly ID, Asset, Trigger, Type..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 rounded-lg"
          />
        </div>
        <select
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value)}
          className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
        >
          <option value="ALL">All Severities</option>
          <option value="High">High</option>
          <option value="Medium">Medium</option>
          <option value="Low">Low</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
        >
          <option value="ALL">All Statuses</option>
          <option value="Open">Open</option>
          <option value="Acknowledged">Acknowledged</option>
          <option value="Under Investigation">Under Investigation</option>
          <option value="Resolved">Resolved</option>
          <option value="Dismissed">Dismissed</option>
        </select>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-start">
        <div className={`${selected ? 'xl:col-span-2' : 'xl:col-span-3'} bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden`}>
          {filtered.length === 0 ? (
            renderEmptyState()
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Anomaly ID</th>
                    <th className="py-2.5 px-3">Asset</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-3">Detected</th>
                    <th className="py-2.5 px-3">Current → Expected</th>
                    <th className="py-2.5 px-3 text-right">Score (M / R)</th>
                    <th className="py-2.5 px-3">Confidence</th>
                    <th className="py-2.5 px-3">Severity</th>
                    <th className="py-2.5 px-4">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {filtered.map((an) => (
                    <tr
                      key={an.anomaly_uid}
                      onClick={() => setSelected(an)}
                      className={`cursor-pointer transition-colors ${
                        selected?.anomaly_uid === an.anomaly_uid ? 'bg-blue-50/70 dark:bg-blue-950/40' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="py-2.5 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">{an.anomaly_uid}</td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 dark:text-slate-100">{an.asset_id}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-slate-100">{an.anomaly_type}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">{formatLocalTime(an.detection_ts_utc)}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">
                        {an.current_zone_name || '—'} / {an.expected_zone_name || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        <span className="font-bold text-slate-900 dark:text-slate-100">{an.anomaly_score}</span>
                        <span className="text-slate-400 dark:text-slate-500"> ({an.markov_score}/{an.rules_score})</span>
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusLabel label={an.confidence_category || 'Needs Check'} />
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusLabel label={an.severity} />
                      </td>
                      <td className="py-2.5 px-4">
                        <StatusLabel label={an.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Anomaly Detail View & Operator Actions */}
        {selected && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-4">
            <div className="flex items-start justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <div className="text-xs font-mono font-semibold text-blue-700 dark:text-blue-400">{selected.anomaly_uid} · {selected.asset_id}</div>
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{selected.anomaly_type}</h2>
              </div>
              <div className="flex flex-col items-end gap-1">
                <StatusLabel label={selected.severity} />
                <StatusLabel label={selected.confidence_category || 'Needs Check'} />
              </div>
            </div>

            <div className="space-y-2 text-xs">
              {selected.trigger_condition && (
                <div className="p-2.5 bg-slate-100 dark:bg-slate-800/80 rounded-lg border border-slate-200 dark:border-slate-700">
                  <div className="font-semibold text-slate-800 dark:text-slate-200">Trigger Condition</div>
                  <div className="text-slate-600 dark:text-slate-300 mt-0.5">{selected.trigger_condition}</div>
                </div>
              )}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg space-y-1">
                <div className="font-semibold text-slate-800 dark:text-slate-200">Why Classified as Anomalous</div>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{selected.explanation}</p>
              </div>
              <div className="grid grid-cols-3 gap-2 font-mono tabular-nums text-center">
                <div className="p-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Composite</div>
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-100">{selected.anomaly_score}</div>
                </div>
                <div className="p-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Route History</div>
                  <div className="text-sm font-bold text-blue-700 dark:text-blue-400">{selected.markov_score}</div>
                </div>
                <div className="p-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Rules</div>
                  <div className="text-sm font-bold text-slate-800 dark:text-slate-200">{selected.rules_score}</div>
                </div>
              </div>
              <div>
                <span className="font-semibold text-slate-700 dark:text-slate-300">Expected Route:</span>{' '}
                <span className="font-mono text-slate-600 dark:text-slate-400">{selected.expected_route.join(' → ')}</span>
              </div>
              <div>
                <span className="font-semibold text-slate-700 dark:text-slate-300">Actual Route:</span>{' '}
                <span className="font-mono text-red-700 dark:text-red-400">{selected.actual_route.join(' → ') || 'N/A'}</span>
              </div>
              <div className="p-2.5 bg-blue-50 dark:bg-blue-950/50 border border-blue-100 dark:border-blue-900 rounded-lg text-blue-900 dark:text-blue-200">
                <strong>Recommended Action:</strong> {selected.recommended_action}
              </div>
              {(selected.abstention_reason || selected.uncertainty_note) && (
                <div className="p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-900 rounded-lg text-amber-800 dark:text-amber-300">
                  <strong>Abstention / Uncertainty Reason:</strong> {selected.abstention_reason || selected.uncertainty_note}
                </div>
              )}
            </div>

            {/* Operator Action Buttons */}
            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">Operator Actions</div>
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => handleAction(selected.anomaly_uid, 'acknowledge')}
                  className="px-2.5 py-1.5 text-xs font-medium bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 rounded-lg"
                >
                  Acknowledge
                </button>
                <button
                  onClick={() => handleAction(selected.anomaly_uid, 'investigate')}
                  className="px-2.5 py-1.5 text-xs font-medium bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-lg"
                >
                  Investigate
                </button>
                <button
                  onClick={() => handleAction(selected.anomaly_uid, 'resolve', commentText || 'Resolved by operator')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 rounded-lg"
                >
                  <Check className="w-3 h-3" /> Resolve
                </button>
                <button
                  onClick={() => handleAction(selected.anomaly_uid, 'dismiss', commentText || 'Dismissed as false positive')}
                  className="px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg"
                >
                  Dismiss
                </button>
              </div>

              <div className="flex gap-2 pt-1">
                <input
                  type="text"
                  placeholder="Add operator note or resolution reason..."
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  className="flex-1 text-xs bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 rounded-lg px-2.5 py-1.5"
                />
                <button
                  onClick={() => commentText.trim() && handleAction(selected.anomaly_uid, 'comment', commentText)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-900 dark:bg-slate-700 hover:bg-slate-800 dark:hover:bg-slate-600 text-white rounded-lg"
                >
                  <MessageSquare className="w-3 h-3" /> Note
                </button>
              </div>
            </div>

            {/* Operator Audit Trail */}
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">Operator Audit Trail</div>
              {selectedActions.length === 0 ? (
                <div className="text-xs text-slate-400 dark:text-slate-500">No operator actions recorded yet.</div>
              ) : (
                <div className="space-y-1.5 max-h-36 overflow-y-auto text-xs">
                  {selectedActions.map((act) => (
                    <div key={act.id} className="p-2 bg-slate-50 dark:bg-slate-800/60 rounded border border-slate-100 dark:border-slate-800">
                      <div className="flex justify-between font-medium text-slate-800 dark:text-slate-200">
                        <span>{act.action_type} · {act.actor_username}</span>
                        <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">{formatLocalTime(act.created_at_utc)}</span>
                      </div>
                      {act.comment && <div className="text-slate-600 dark:text-slate-400 mt-0.5">{act.comment}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
