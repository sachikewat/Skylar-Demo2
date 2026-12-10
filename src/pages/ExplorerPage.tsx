import React, { useEffect, useState, useCallback } from 'react';
import { Download, Search } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { useModeData } from '../lib/useModeData.js';
import { PageErrorBanner, PageLoadingPanel } from '../components/StatusBadge.js';
import type { NormalizedEvent, RawObservation } from '../types/index.js';

export const ExplorerPage: React.FC = () => {
  const { dataMode, refreshTick } = useApp();
  const [tab, setTab] = useState<'raw' | 'normalized' | 'inference'>('raw');
  const [search, setSearch] = useState('');
  const [selectedJson, setSelectedJson] = useState<string | null>(null);

  const fetchExplorer = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const res = await apiFetch<{
      rawObservations: RawObservation[];
      normalizedEvents: NormalizedEvent[];
      aiInference: Array<Record<string, unknown>>;
    }>('/api/explorer?limit=150', { modeOverride: mode });
    return {
      rawObservations: Array.isArray(res?.rawObservations) ? res.rawObservations : [],
      normalizedEvents: Array.isArray(res?.normalizedEvents) ? res.normalizedEvents : [],
      aiInference: Array.isArray(res?.aiInference) ? res.aiInference : [],
    };
  }, []);

  const {
    data: explorerData,
    loading,
    refreshing,
    error,
    reload,
  } = useModeData(fetchExplorer, {
    dataMode,
    refreshTick,
  });

  useEffect(() => {
    setSelectedJson(null);
  }, [dataMode]);

  const rawObs = explorerData?.rawObservations ?? [];
  const normEvents = explorerData?.normalizedEvents ?? [];
  const inference = explorerData?.aiInference ?? [];

  const filterMatch = (obj: unknown) => {
    if (!search.trim()) return true;
    return JSON.stringify(obj).toLowerCase().includes(search.toLowerCase());
  };

  const filteredRaw = rawObs.filter(filterMatch);
  const filteredNorm = normEvents.filter(filterMatch);
  const filteredInf = inference.filter(filterMatch);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Data Explorer</h1>
          <p className="text-sm text-slate-500">
            Technical telemetry workbench inspecting raw BLE packets from the live API, normalized events, and analytics results ({dataMode}).
            {refreshing && <span className="ml-2 text-xs text-slate-400">Refreshing…</span>}
          </p>
        </div>
        <button
          disabled={!explorerData}
          onClick={() => {
            const target =
              tab === 'raw'
                ? filteredRaw
                : tab === 'normalized'
                ? filteredNorm
                : filteredInf;
            exportRowsToCsv(`explorer_${tab}_${dataMode.toLowerCase()}.csv`, target as unknown as Array<Record<string, unknown>>);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg disabled:opacity-50"
        >
          <Download className="w-3.5 h-3.5" /> Export Current View
        </button>
      </div>

      {/* Tabs & Search */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          <button
            onClick={() => setTab('raw')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'raw' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
          >
            Raw BLE Observations ({filteredRaw.length})
          </button>
          <button
            onClick={() => setTab('normalized')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'normalized' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
          >
            Normalized Events ({filteredNorm.length})
          </button>
          <button
            onClick={() => setTab('inference')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'inference' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
          >
            Analytics Output ({filteredInf.length})
          </button>
        </div>

        <div className="relative min-w-[240px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Filter Tag, EPC, Gateway, Asset..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-lg"
          />
        </div>
      </div>

      {error && explorerData && (
        <PageErrorBanner
          title="Unable to refresh explorer records"
          message={error}
          onRetry={reload}
          retrying={refreshing}
        />
      )}

      {loading && !explorerData ? (
        <PageLoadingPanel label={`Loading telemetry explorer for ${dataMode} mode...`} />
      ) : error && !explorerData ? (
        <PageErrorBanner
          title={`Could not load explorer data in ${dataMode} mode`}
          message={error}
          onRetry={reload}
          blocking
        />
      ) : (
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
        <div className={`${selectedJson ? 'lg:col-span-2' : 'lg:col-span-3'} bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden`}>
          {tab === 'raw' && (
            <div className="overflow-x-auto max-h-[520px]">
              {filteredRaw.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-500">Confirmed empty: no raw BLE observations recorded in {dataMode} mode yet.</div>
              ) : (
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-2 px-3">Tag / Beacon</th>
                      <th className="py-2 px-3">Gateway</th>
                      <th className="py-2 px-3">Timestamp (UTC)</th>
                      <th className="py-2 px-3 text-right">RSSI</th>
                      <th className="py-2 px-3 text-right">Temp</th>
                      <th className="py-2 px-3 text-right">Bat</th>
                      <th className="py-2 px-3">Source</th>
                      <th className="py-2 px-3 text-right">JSON</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-300">
                    {filteredRaw.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2 px-3 text-blue-700 dark:text-blue-400 font-semibold">
                          <span>{r.beacon_id}</span>
                          {Boolean(r.is_test_packet) && (
                            <span className="ml-1.5 px-1 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700 rounded">
                              TEST
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3">{r.gateway_id}</td>
                        <td className="py-2 px-3 text-slate-500 dark:text-slate-400 whitespace-nowrap" title={r.raw_timestamp ? `Raw: ${r.raw_timestamp}` : undefined}>
                          {r.ts_utc}
                        </td>
                        <td className="py-2 px-3 text-right">{r.rssi_dbm} dBm</td>
                        <td className="py-2 px-3 text-right">{r.temp_c !== null ? `${r.temp_c}°C` : '—'}</td>
                        <td className="py-2 px-3 text-right">{r.battery !== null ? `${r.battery}%` : '—'}</td>
                        <td className="py-2 px-3 text-[11px] text-slate-500 dark:text-slate-400">{r.source_endpoint || 'ingest'}</td>
                        <td className="py-2 px-3 text-right">
                          <button onClick={() => setSelectedJson(r.payload_json)} className="text-blue-600 dark:text-blue-400 hover:underline">
                            View
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'normalized' && (
            <div className="overflow-x-auto max-h-[520px]">
              {filteredNorm.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">No normalized events available.</div>
              ) : (
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-2 px-3">Asset</th>
                      <th className="py-2 px-3">Est. Zone</th>
                      <th className="py-2 px-3 text-right">Prob</th>
                      <th className="py-2 px-3">Transition</th>
                      <th className="py-2 px-3 text-right">Dwell</th>
                      <th className="py-2 px-3">Timestamp</th>
                      <th className="py-2 px-3 text-right">JSON</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-300">
                    {filteredNorm.map((n) => (
                      <tr key={n.event_uid} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2 px-3 font-semibold text-blue-700 dark:text-blue-400">{n.asset_id || '—'}</td>
                        <td className="py-2 px-3">{n.estimated_zone_name || 'Unmapped / Insufficient'}</td>
                        <td className="py-2 px-3 text-right">{Math.round(n.zone_confidence * 100)}%</td>
                        <td className="py-2 px-3 font-sans text-slate-700 dark:text-slate-300">{n.transition_label}</td>
                        <td className="py-2 px-3 text-right">{n.dwell_duration_sec}s</td>
                        <td className="py-2 px-3 text-slate-500 dark:text-slate-400">{formatLocalTime(n.ts_utc)}</td>
                        <td className="py-2 px-3 text-right">
                          <button onClick={() => setSelectedJson(JSON.stringify(n, null, 2))} className="text-blue-600 dark:text-blue-400 hover:underline">
                            View
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'inference' && (
            <div className="overflow-x-auto max-h-[520px]">
              {filteredInf.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">No AI inference records available.</div>
              ) : (
                <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <th className="py-2 px-3">Asset</th>
                      <th className="py-2 px-3">Zone Probabilities</th>
                      <th className="py-2 px-3 text-right">Anomaly Score</th>
                      <th className="py-2 px-3 text-right">ETA (sec)</th>
                      <th className="py-2 px-3">Delay Risk</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-300">
                    {filteredInf.map((inf) => {
                      const isInsufficient = Boolean(inf.is_data_insufficient) || Number(inf.predicted_dispatch_sec) < 0;
                      return (
                        <tr key={String(inf.asset_id)} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                          <td className="py-2 px-3 font-semibold text-blue-700 dark:text-blue-400">{String(inf.asset_id)}</td>
                          <td className="py-2 px-3 text-slate-600 dark:text-slate-400 max-w-xs truncate">{String(inf.zone_probabilities_json || '{}')}</td>
                          <td className="py-2 px-3 text-right">{String(inf.anomaly_score)}</td>
                          <td className="py-2 px-3 text-right">
                            {isInsufficient
                              ? 'Data Insufficient'
                              : inf.predicted_dispatch_sec !== null
                              ? `${inf.predicted_dispatch_sec}s (${inf.interval_low_sec}–${inf.interval_high_sec})`
                              : '—'}
                          </td>
                          <td className="py-2 px-3">{String(inf.delay_risk || '—')}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>

        {selectedJson && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">Raw JSON Inspector</span>
              <button onClick={() => setSelectedJson(null)} className="text-xs text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100">Close</button>
            </div>
            <pre className="bg-slate-900 dark:bg-slate-950 border border-slate-800 text-emerald-300 p-3 rounded-lg text-[11px] font-mono overflow-x-auto max-h-[440px]">
              {(() => {
                try {
                  return JSON.stringify(JSON.parse(selectedJson), null, 2);
                } catch {
                  return selectedJson;
                }
              })()}
            </pre>
          </div>
        )}
      </div>
      )}
    </div>
  );
};
