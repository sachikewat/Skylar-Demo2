import React, { useEffect, useState, useCallback } from 'react';
import { Download, FileText } from 'lucide-react';
import { apiFetch, exportRowsToCsv, exportRowsToPdf } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import type { Asset, Zone } from '../types/index.js';

const REPORT_TYPES = [
  { id: 'asset-movement', label: '1. Asset Movement Transitions' },
  { id: 'dwell-time', label: '2. Zone Dwell Time Summary' },
  { id: 'anomalies', label: '3. Workflow Anomaly Incidents' },
  { id: 'eta-delay', label: '4. Dispatch ETA & Delay Risk' },
  { id: 'gateway-health', label: '5. Gateway Connection Health' },
  { id: 'beacon-battery', label: '6. BLE Beacon Battery & Signal' },
];

export const ReportsPage: React.FC = () => {
  const { dataMode, notify } = useApp();
  const [reportType, setReportType] = useState('asset-movement');
  const [assetFilter, setAssetFilter] = useState('ALL');
  const [zoneFilter, setZoneFilter] = useState('ALL');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [generatedAt, setGeneratedAt] = useState('');
  const [exportingPdf, setExportingPdf] = useState(false);

  useEffect(() => {
    Promise.all([
      apiFetch<{ assets: Asset[] }>('/api/assets'),
      apiFetch<{ zones: Zone[] }>('/api/zones'),
    ])
      .then(([aRes, zRes]) => {
        setAssets(aRes.assets);
        setZones(zRes.zones);
      })
      .catch(() => {});
  }, [dataMode]);

  const loadReport = useCallback(async () => {
    const res = await apiFetch<{ rows: Array<Record<string, unknown>>; generatedAtUtc: string }>(
      `/api/reports/${reportType}?assetId=${encodeURIComponent(assetFilter)}&zoneName=${encodeURIComponent(zoneFilter)}`
    );
    setRows(res.rows);
    setGeneratedAt(res.generatedAtUtc);
  }, [reportType, assetFilter, zoneFilter]);

  useEffect(() => {
    loadReport().catch(() => {});
  }, [dataMode, loadReport]);

  const activeLabel = REPORT_TYPES.find((r) => r.id === reportType)?.label || reportType;
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];

  const downloadPdf = async () => {
    setExportingPdf(true);
    try {
      await exportRowsToPdf(`${activeLabel} (${dataMode})`, `Generated ${generatedAt}`, rows);
    } catch {
      notify('error', 'The PDF could not be prepared. Try exporting it again.');
    } finally {
      setExportingPdf(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Operational Export & Reports</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Preview and export BLE asset tracking, anomaly, ETA, and hardware health reports from the active {dataMode} dataset.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            disabled={rows.length === 0}
            onClick={() => exportRowsToCsv(`${reportType}_${dataMode.toLowerCase()}.csv`, rows)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> Export CSV
          </button>
          <button
            disabled={rows.length === 0 || exportingPdf}
            onClick={downloadPdf}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
          >
            <FileText className="w-3.5 h-3.5" /> {exportingPdf ? 'Preparing PDF…' : 'Export PDF'}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 grid grid-cols-1 md:grid-cols-3 gap-3">
        <div>
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Report Template</label>
          <select value={reportType} onChange={(e) => setReportType(e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
            {REPORT_TYPES.map((r) => (
              <option key={r.id} value={r.id}>{r.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Filter by Asset</label>
          <select value={assetFilter} onChange={(e) => setAssetFilter(e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
            <option value="ALL">All Assets</option>
            {assets.map((a) => (
              <option key={a.asset_id} value={a.asset_id}>{a.asset_id} — {a.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Filter by Zone</label>
          <select value={zoneFilter} onChange={(e) => setZoneFilter(e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
            <option value="ALL">All Zones</option>
            {zones.map((z) => (
              <option key={z.id} value={z.name}>{z.name}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Preview Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-900 dark:text-slate-100">Report Preview: {activeLabel}</span>
          <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">{rows.length} rows · {dataMode} dataset</span>
        </div>
        {rows.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
            No report records match the selected filters in {dataMode} mode.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[500px]">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                  {columns.map((col) => (
                    <th key={col} className="py-2.5 px-3 whitespace-nowrap">{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {rows.map((r, i) => (
                  <tr key={i} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    {columns.map((col) => (
                      <td key={col} className="py-2 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap max-w-xs truncate">
                        {r[col] === null || r[col] === undefined ? '—' : String(r[col])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
