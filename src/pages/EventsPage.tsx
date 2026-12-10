import React, { useEffect, useState, useCallback } from 'react';
import { Download, Search, Eye, X } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { useModeData } from '../lib/useModeData.js';
import { PageErrorBanner, PageLoadingPanel } from '../components/StatusBadge.js';

interface EventItem {
  event_id: string;
  timestamp: string;
  event_type: string;
  asset_id: string | null;
  beacon_id: string | null;
  gateway_id: string | null;
  zone: string | null;
  description: string;
  source: string;
  data_mode: string;
  raw_json: string;
}

export const EventsPage: React.FC = () => {
  const { dataMode, refreshTick } = useApp();
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<EventItem | null>(null);
  const pageSize = 20;

  const fetchEvents = useCallback(
    async (mode: 'LIVE' | 'DEMO') => {
      const res = await apiFetch<{ events: EventItem[] }>(
        `/api/events?type=${encodeURIComponent(typeFilter)}&search=${encodeURIComponent(search)}&limit=200`,
        { modeOverride: mode }
      );
      return Array.isArray(res?.events) ? res.events : [];
    },
    [typeFilter, search]
  );

  const {
    data: eventsData,
    loading,
    refreshing,
    error,
    reload,
  } = useModeData(fetchEvents, {
    dataMode,
    refreshTick,
    extraDeps: [typeFilter, search],
  });

  useEffect(() => {
    setSelected(null);
    setPage(1);
  }, [dataMode]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  const events = eventsData ?? [];
  const totalPages = Math.max(1, Math.ceil(events.length / pageSize));
  const paged = events.slice((page - 1) * pageSize, page * pageSize);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Event History</h1>
          <p className="text-sm text-slate-500">
            Unified searchable audit stream of BLE transitions, anomalies, gateway status changes, and operator actions ({dataMode} DATA).
            {refreshing && <span className="ml-2 text-xs text-slate-400">Refreshing…</span>}
          </p>
        </div>
        <button
          disabled={events.length === 0}
          onClick={() => exportRowsToCsv(`events_${dataMode.toLowerCase()}.csv`, events as unknown as Array<Record<string, unknown>>)}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg disabled:opacity-50"
        >
          <Download className="w-3.5 h-3.5" /> Export Events CSV
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search Event ID, Asset, Beacon, Gateway, Description..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-white border border-slate-200 text-slate-900 placeholder:text-slate-400 rounded-lg"
          />
        </div>
        <select
          value={typeFilter}
          onChange={(e) => {
            setTypeFilter(e.target.value);
            setPage(1);
          }}
          className="text-sm border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-900"
        >
          <option value="ALL">All Event Types</option>
          <option value="BLE Telemetry">BLE Telemetry (Latest &amp; History)</option>
          <option value="Zone Transition">Zone Transition</option>
          <option value="Asset Movement">Asset Movement</option>
          <option value="Anomaly Detected">Anomaly Detected</option>
          <option value="Gateway Status">Gateway Status</option>
          <option value="Battery Warning">Battery Warning</option>
          <option value="Operator Action">Operator Action</option>
        </select>
      </div>

      {error && eventsData && (
        <PageErrorBanner
          title="Unable to refresh event history"
          message={error}
          onRetry={reload}
          retrying={refreshing}
        />
      )}

      {loading && !eventsData ? (
        <PageLoadingPanel label={`Loading event history for ${dataMode} mode...`} />
      ) : error && !eventsData ? (
        <PageErrorBanner
          title={`Could not load event history in ${dataMode} mode`}
          message={error}
          onRetry={reload}
          blocking
        />
      ) : (
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        {paged.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">Confirmed empty: no events found matching filters in {dataMode} mode.</div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Event ID</th>
                    <th className="py-2.5 px-3">Timestamp</th>
                    <th className="py-2.5 px-3">Event Type</th>
                    <th className="py-2.5 px-3">Asset</th>
                    <th className="py-2.5 px-3">Zone</th>
                    <th className="py-2.5 px-3">Description</th>
                    <th className="py-2.5 px-3">Source</th>
                    <th className="py-2.5 px-4 text-right">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {paged.map((ev) => (
                    <tr key={`${ev.event_id}-${ev.timestamp}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono text-blue-700 dark:text-blue-400">{ev.event_id}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">{formatLocalTime(ev.timestamp)}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">{ev.event_type}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-800 dark:text-slate-200">{ev.asset_id || '—'}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{ev.zone || '—'}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400 max-w-md truncate">{ev.description}</td>
                      <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400 whitespace-nowrap">{ev.source}</td>
                      <td className="py-2.5 px-4 text-right">
                        <button onClick={() => setSelected(ev)} className="p-1 text-slate-500 dark:text-slate-400 hover:text-blue-700 dark:hover:text-blue-400" title="Inspect Event">
                          <Eye className="w-3.5 h-3.5 inline" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
              <span className="font-mono tabular-nums">
                Page {page} of {totalPages} ({events.length} events)
              </span>
              <div className="flex gap-2">
                <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="px-3 py-1 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded disabled:opacity-40">
                  Previous
                </button>
                <button disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)} className="px-3 py-1 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded disabled:opacity-40">
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-black/70 p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-lg w-full p-6 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Event Record: {selected.event_id}</h3>
              <button onClick={() => setSelected(null)} className="text-slate-400 dark:text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-xs text-slate-600 dark:text-slate-300 space-y-1">
              <div><strong className="text-slate-900 dark:text-slate-100">Type:</strong> {selected.event_type} · <strong className="text-slate-900 dark:text-slate-100">Mode:</strong> {selected.data_mode}</div>
              <div><strong className="text-slate-900 dark:text-slate-100">Timestamp:</strong> {selected.timestamp}</div>
              <div><strong className="text-slate-900 dark:text-slate-100">Description:</strong> {selected.description}</div>
            </div>
            <pre className="bg-slate-900 dark:bg-slate-950 border border-slate-800 text-slate-100 p-3 rounded-lg text-[11px] font-mono overflow-x-auto max-h-60">
              {selected.raw_json}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
