import React, { useEffect, useState, useCallback } from 'react';
import { Plus, ArrowRight, AlertTriangle, CheckCircle2, Clock } from 'lucide-react';
import { apiFetch, formatDuration } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel, StatusLabel } from '../components/StatusBadge.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import type { Workflow, Zone } from '../types/index.js';

interface AssetJourney {
  asset_id: string;
  asset_name: string;
  asset_type: string;
  current_zone_name: string | null;
  workflow_status: string;
  anomaly_status: string;
  actual_route: string[];
  elapsed_sec: number;
}

export const WorkflowsPage: React.FC = () => {
  const { dataMode, refreshTick, notify, user } = useApp();
  const canManageWorkflows = hasPermission(user, 'write:zones');
  const [showCreate, setShowCreate] = useState(false);
  const [wfName, setWfName] = useState('');
  const [wfType, setWfType] = useState('All');
  const [wfSla, setWfSla] = useState(720);
  const [wfMax, setWfMax] = useState(900);
  const [wfSequence, setWfSequence] = useState('Receiving,Storage,Dispatch');

  const fetchWorkflows = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const [wRes, zRes] = await Promise.all([
      apiFetch<{ workflows: Workflow[]; assetJourneys: AssetJourney[] }>('/api/workflows', { modeOverride: mode }),
      apiFetch<{ zones: Zone[] }>('/api/zones', { modeOverride: mode }),
    ]);
    return {
      workflows: Array.isArray(wRes?.workflows) ? wRes.workflows : [],
      journeys: Array.isArray(wRes?.assetJourneys) ? wRes.assetJourneys : [],
      zones: Array.isArray(zRes?.zones) ? zRes.zones : [],
    };
  }, []);

  const { data: wfBundle, loading, refreshing, error, reload: load } = useModeData(fetchWorkflows, {
    dataMode,
    refreshTick,
  });

  const workflows = wfBundle?.workflows ?? [];
  const journeys = wfBundle?.journeys ?? [];
  const zones = wfBundle?.zones ?? [];

  const activeWf = workflows[0];
  const expectedSequence = activeWf?.expected_sequence || ['Receiving', 'Storage', 'Dispatch'];

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const seq = wfSequence.split(',').map((s) => s.trim()).filter(Boolean);
    if (seq.length < 2) {
      notify('error', 'Specify at least 2 comma-separated zone names');
      return;
    }
    try {
      await apiFetch('/api/workflows', {
        method: 'POST',
        body: JSON.stringify({
          name: wfName,
          asset_type: wfType,
          expected_sequence: seq,
          sla_threshold_sec: wfSla,
          max_duration_sec: wfMax,
        }),
      });
      notify('success', `Workflow "${wfName}" created`);
      setShowCreate(false);
      setWfName('');
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to create workflow');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Workflow Monitoring</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Compare expected sequential zone progression against actual observed asset journeys and SLA thresholds ({dataMode} DATA).
          </p>
        </div>
        {canManageWorkflows && (
          <button
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" /> Define Workflow
          </button>
        )}
      </div>

      {error && wfBundle && (
        <PageErrorBanner title="Unable to refresh workflows" message={error} onRetry={load} retrying={refreshing} />
      )}

      {loading && !wfBundle ? (
        <PageLoadingPanel label={`Loading workflows for ${dataMode} mode...`} />
      ) : error && !wfBundle ? (
        <PageErrorBanner title={`Could not load workflows in ${dataMode} mode`} message={error} onRetry={load} blocking />
      ) : (
      <>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {workflows.map((wf) => (
          <div key={wf.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{wf.name}</h2>
                <div className="text-xs text-slate-500 dark:text-slate-400">Asset Type: {wf.asset_type}</div>
              </div>
              <div className="text-right text-xs font-mono text-slate-600 dark:text-slate-400">
                <div>SLA: {formatDuration(wf.sla_threshold_sec)}</div>
                <div>Max: {formatDuration(wf.max_duration_sec)}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {wf.expected_sequence.map((stage, idx) => (
                <React.Fragment key={`${stage}-${idx}`}>
                  <div className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-medium text-slate-800 dark:text-slate-200">
                    {idx + 1}. {stage}
                  </div>
                  {idx < wf.expected_sequence.length - 1 && <ArrowRight className="w-4 h-4 text-slate-400" />}
                </React.Fragment>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Active Asset Workflow Progress</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">Expected sequence: {expectedSequence.join(' → ')}</span>
        </div>

        {journeys.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">No assets actively tracked in {dataMode} mode.</div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {journeys.map((j) => {
              const currIdx = j.current_zone_name ? expectedSequence.indexOf(j.current_zone_name) : -1;
              const hasRepeated = new Set(j.actual_route).size < j.actual_route.length;
              const isUnexpected = j.anomaly_status === 'Anomaly' || j.anomaly_status === 'Critical' || hasRepeated;

              return (
                <div key={j.asset_id} className="p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-sm font-bold text-slate-900 dark:text-slate-100">{j.asset_id}</span>
                      <span className="text-xs text-slate-600 dark:text-slate-400">{j.asset_name} · {j.asset_type}</span>
                      <StatusLabel label={j.anomaly_status} />
                    </div>
                    <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      <span>Elapsed: {formatDuration(j.elapsed_sec)}</span>
                      <span>Current: {j.current_zone_name || 'Unobserved'}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {expectedSequence.map((stage, idx) => {
                      const visited = j.actual_route.includes(stage);
                      const isCurrent = j.current_zone_name === stage;
                      const completed = visited && !isCurrent && (currIdx > idx || currIdx === -1);
                      return (
                        <div
                          key={stage}
                          className={`p-3 rounded-lg border flex items-center justify-between ${
                            isCurrent
                              ? 'bg-blue-50 dark:bg-blue-950/50 border-blue-300 dark:border-blue-700'
                              : completed
                              ? 'bg-emerald-50/50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800'
                              : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-800'
                          }`}
                        >
                          <div>
                            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">Stage {idx + 1}</div>
                            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">{stage}</div>
                          </div>
                          {completed ? (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5" /> Completed
                            </span>
                          ) : isCurrent ? (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 dark:text-blue-400">
                              <Clock className="w-3.5 h-3.5" /> Current
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400 dark:text-slate-500">Upcoming</span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs pt-1">
                    <span className="font-medium text-slate-500 dark:text-slate-400">Actual observed route:</span>
                    {j.actual_route.length === 0 ? (
                      <span className="text-slate-400 dark:text-slate-500">No transitions observed</span>
                    ) : (
                      j.actual_route.map((z, i) => (
                        <React.Fragment key={`${z}-${i}`}>
                          <span className="font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200">{z}</span>
                          {i < j.actual_route.length - 1 && <ArrowRight className="w-3 h-3 text-slate-400" />}
                        </React.Fragment>
                      ))
                    )}
                    {isUnexpected && (
                      <span className="inline-flex items-center gap-1 text-red-700 dark:text-red-400 font-medium ml-2">
                        <AlertTriangle className="w-3.5 h-3.5" /> Deviation / repeated visit detected
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <form onSubmit={handleCreate} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Define Expected Workflow</h3>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Workflow Name *</label>
              <input required value={wfName} onChange={(e) => setWfName(e.target.value)} placeholder="e.g., Cold-Chain Express Flow" className="w-full text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset Type</label>
              <select value={wfType} onChange={(e) => setWfType(e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2">
                <option value="All">All Asset Types</option>
                <option value="Material Cart">Material Cart</option>
                <option value="Storage Tote">Storage Tote</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Expected Zone Sequence (comma-separated) *</label>
              <input required value={wfSequence} onChange={(e) => setWfSequence(e.target.value)} className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              <div className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">Available zones: {zones.map((z) => z.name).join(', ')}</div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">SLA Threshold (sec)</label>
                <input type="number" value={wfSla} onChange={(e) => setWfSla(Number(e.target.value))} className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Max Duration (sec)</label>
                <input type="number" value={wfMax} onChange={(e) => setWfMax(Number(e.target.value))} className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              </div>
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowCreate(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg">Create Workflow</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
