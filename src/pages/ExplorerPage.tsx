import React, { useEffect, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import type { NormalizedEvent, RawObservation } from '../types/index.js';

export const ExplorerPage: React.FC = () => {
  const { dataMode, refreshTick } = useApp();
  const [tab, setTab] = useState<'raw' | 'normalized' | 'inference'>('raw');
  const [rawObs, setRawObs] = useState<RawObservation[]>([]);
  const [normEvents, setNormEvents] = useState<NormalizedEvent[]>([]);
  const [inference, setInference] = useState<Array<Record<string, unknown>>>([]);
  const [search, setSearch] = useState('');
  const [selectedJson, setSelectedJson] = useState<string | null>(null);
  const [fromInput, setFromInput] = useState('');
  const [beforeInput, setBeforeInput] = useState('');
  const [range, setRange] = useState({ from: '', before: '' });
  const [rangeError, setRangeError] = useState('');
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({ limit: '150' });
    if (range.from) params.set('rawFrom', range.from);
    if (range.before) params.set('rawBefore', range.before);
    apiFetch<{
      rawObservations: RawObservation[];
      normalizedEvents: NormalizedEvent[];
      aiInference: Array<Record<string, unknown>>;
    }>(`/api/explorer?${params}`, { modeOverride: dataMode, signal: request.signal })
      .then(res => {
        if (request.signal.aborted) return;
        setRawObs(res.rawObservations);
        setNormEvents(res.normalizedEvents);
        setInference(res.aiInference);
        setLoadError('');
      })
      .catch(error => {
        if (!request.signal.aborted) setLoadError(error instanceof Error ? error.message : 'Unable to load telemetry.');
      });
    return () => request.abort();
  }, [dataMode, refreshTick, range]);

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
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Data Explorer</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Technical telemetry workbench inspecting raw BLE packets from the live API, normalized events, and analytics results.
          </p>
        </div>
        <button
          onClick={() => {
            const target =
              tab === 'raw'
                ? filteredRaw
                : tab === 'normalized'
                ? filteredNorm
                : filteredInf;
            exportRowsToCsv(`explorer_${tab}_${dataMode.toLowerCase()}.csv`, target as unknown as Array<Record<string, unknown>>);
          }}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
        >
          <Download className="w-3.5 h-3.5" /> Export Current View
        </button>
      </div>

      {/* Tabs & Search */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
          <button
            onClick={() => setTab('raw')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'raw' ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'}`}
          >
            Raw BLE Observations ({filteredRaw.length})
          </button>
          <button
            onClick={() => setTab('normalized')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'normalized' ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'}`}
          >
            Normalized Events ({filteredNorm.length})
          </button>
          <button
            onClick={() => setTab('inference')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md ${tab === 'inference' ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'}`}
          >
            AI Inference Output ({filteredInf.length})
          </button>
        </div>

        <div className="relative min-w-[240px]">
          <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Filter Tag, EPC, Gateway, Asset..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 rounded-lg"
          />
        </div>
      </div>

      {tab === 'raw' && (
        <form
          className="flex flex-wrap items-end gap-3 text-xs text-slate-700 dark:text-slate-300"
          onSubmit={event => {
            event.preventDefault();
            const from = fromInput ? new Date(`${fromInput}Z`).toISOString() : '';
            const before = beforeInput ? new Date(`${beforeInput}Z`).toISOString() : '';
            if (from && before && from >= before) {
              setRangeError('Choose an end time after the start time.');
              return;
            }
            setRangeError('');
            setRawObs([]);
            setSelectedJson(null);
            setRange({ from, before });
          }}
        >
          <label className="grid gap-1">
            From (UTC)
            <input type="datetime-local" step="1" value={fromInput} onChange={event => setFromInput(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900" />
          </label>
          <label className="grid gap-1">
            Before (UTC)
            <input type="datetime-local" step="1" value={beforeInput} onChange={event => setBeforeInput(event.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900" />
          </label>
          <button type="submit" className="rounded-lg bg-blue-700 px-3 py-2 font-medium text-white">Apply time range</button>
          {(range.from || range.before) && (
            <button type="button" className="px-2 py-2 underline" onClick={() => {
              setFromInput('');
              setBeforeInput('');
              setRangeError('');
              setRawObs([]);
              setSelectedJson(null);
              setRange({ from: '', before: '' });
            }}>Clear time range</button>
          )}
          {rangeError && <p role="alert" className="text-red-700 dark:text-red-400">{rangeError}</p>}
        </form>
      )}
      {loadError && <p role="alert" className="text-xs text-red-700 dark:text-red-400">{loadError}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-start">
        <div className={`${selectedJson ? 'lg:col-span-2' : 'lg:col-span-3'} bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden`}>
          {tab === 'raw' && (
            <div className="overflow-x-auto max-h-[520px]">
              {filteredRaw.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">No raw BLE observations match this view in {dataMode} mode.</div>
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
    </div>
  );
};
