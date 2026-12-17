import React, { useMemo, useState } from 'react';
import { BarChart3, Download, FileText, RotateCcw } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatLocalTime } from '../lib/api.js';
import { getReportAnalytics, reportColumnLabel, type ReportChart, type ReportRow } from '../lib/reportCharts.js';
import { InteractiveBarChart, SmoothAreaChart } from '../components/Charts.js';
import { useModeData } from '../lib/useModeData.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel } from '../components/StatusBadge.js';
import type { BatteryThresholds } from '../lib/telemetryThresholds.js';
import type { Asset, Zone } from '../types/index.js';

const REPORT_TYPES = [
  { id: 'asset-movement', label: 'Asset Movement' },
  { id: 'dwell-time', label: 'Zone Dwell Time' },
  { id: 'anomalies', label: 'Workflow Anomalies' },
  { id: 'eta-delay', label: 'Dispatch ETA & Delay Risk' },
  { id: 'gateway-health', label: 'Gateway Connection Health' },
  { id: 'beacon-battery', label: 'Beacon Battery & Signal' },
];

const selectClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0D597C] disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100';
const buttonClass = 'inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] disabled:opacity-50';

interface ReportResult {
  rows: ReportRow[];
  generatedAtUtc: string;
  reportType: string;
  dataMode: string;
  batteryThresholds?: BatteryThresholds;
}

function ReportChartPreview({ chart, color }: { chart: ReportChart; color: string }) {
  const showInteractive = chart.points.length <= 10;
  const scale = Math.max(1, ...chart.points.map((point) => point.value));
  return (
    <figure className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
      <figcaption className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
        <BarChart3 className="size-4 text-[#0D597C]" aria-hidden="true" />
        {chart.title} <span className="font-normal text-slate-600 dark:text-slate-400">({chart.unit})</span>
      </figcaption>
      {showInteractive ? (
        <div className="mt-3">
          <InteractiveBarChart
            data={chart.points.map((p) => ({
              label: p.label,
              value: p.value,
              color: p.color || color,
            }))}
            unit={` ${chart.unit}`}
            primaryLabel={chart.title}
            height={185}
          />
        </div>
      ) : (
        <ul className="mt-4 grid max-h-64 gap-3 overflow-y-auto pr-2 text-xs" role="list">
          {chart.points.map((point) => (
            <li key={point.label} className="grid grid-cols-[minmax(0,10rem)_minmax(2rem,1fr)_3rem] items-center gap-3">
              <span className="break-words">{point.label}</span>
              <span aria-hidden="true" className="h-2.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <span
                  className="block h-full rounded-full"
                  style={{ width: `${(point.value / scale) * 100}%`, backgroundColor: point.color || color }}
                />
              </span>
              <span className="text-right font-semibold tabular-nums">{point.value.toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

export const ReportsPage: React.FC = () => {
  const { dataMode, notify, presentation } = useApp();
  const [reportType, setReportType] = useState('asset-movement');
  const [assetFilter, setAssetFilter] = useState('ALL');
  const [zoneFilter, setZoneFilter] = useState('ALL');
  const [viewMode, setViewMode] = useState<'both' | 'charts' | 'table'>('both');
  const [exportingPdf, setExportingPdf] = useState(false);
  const byAsset = reportType !== 'gateway-health';
  const assetId = byAsset ? assetFilter : 'ALL';
  const query = new URLSearchParams({ assetId, zoneName: zoneFilter });

  const { data: options, error: optionsError, reload: reloadOptions } = useModeData(
    dataMode,
    0,
    async (mode) => {
      const [assets, zones] = await Promise.all([
        apiFetch<{ assets: Asset[] }>('/api/assets', { modeOverride: mode }),
        apiFetch<{ zones: Zone[] }>('/api/zones', { modeOverride: mode }),
      ]);
      return { assets: assets.assets, zones: zones.zones };
    },
  );

  const requestKey = `${reportType}?${query}`;
  const { data, error, reload, refreshing } = useModeData(dataMode, 0, async (mode) => ({
    result: await apiFetch<ReportResult>(`/api/reports/${requestKey}`, { modeOverride: mode }),
    requestKey,
  }), [requestKey]);
  const result = data?.requestKey === requestKey && data.result.dataMode === dataMode ? data.result : null;
  const rows = result?.rows ?? [];
  const analytics = useMemo(
    () => getReportAnalytics(reportType, result?.rows ?? [], result?.batteryThresholds, presentation.charts),
    [reportType, result, presentation.charts],
  );
  const chart = analytics.primary;
  const activeLabel = REPORT_TYPES.find((report) => report.id === reportType)?.label ?? reportType;
  const columns = Object.keys(rows[0] ?? {});
  const filters = [assetId !== 'ALL' ? `Asset ${assetId}` : '', zoneFilter !== 'ALL' ? `Zone ${zoneFilter}` : ''].filter(Boolean);
  const downloadPdf = async () => {
    if (!result || !rows.length) return;
    setExportingPdf(true);
    try {
      const subtitle = [
        `Generated ${formatLocalTime(result.generatedAtUtc)}`,
        `${rows.length} records`,
        ...filters,
      ].join(' | ');
      const { exportRowsToPdf } = await import('../lib/reportPdf.js');
      await exportRowsToPdf(`${activeLabel} (${dataMode})`, subtitle, rows, analytics.primary, analytics.secondary, presentation);
    } catch {
      notify('error', 'The PDF could not be prepared. Try exporting it again.');
    } finally {
      setExportingPdf(false);
    }
  };

  return (
    <div className="space-y-5 text-slate-900 dark:text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Operational Reports</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">Explore and export the {dataMode === 'DEMO' ? 'simulated' : 'live'} warehouse dataset.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5 text-xs dark:border-slate-700 dark:bg-slate-900" role="group" aria-label="Report display mode">
            {([
              ['both', 'Charts & Table'],
              ['charts', 'Graphs Only'],
              ['table', 'Table Only'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewMode(id)}
                className={`rounded-md px-2.5 py-1.5 font-semibold transition-colors ${
                  viewMode === id
                    ? 'bg-[#EBF6FB] text-[#09415B]'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" disabled={!rows.length} onClick={() => exportRowsToCsv(`${reportType}_${dataMode.toLowerCase()}.csv`, rows)}
            className={`${buttonClass} border border-slate-300 bg-white hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900`}>
            <Download className="size-4" aria-hidden="true" /> Export CSV
          </button>
          <button type="button" disabled={!rows.length || exportingPdf} onClick={downloadPdf}
            className={`${buttonClass} bg-[#0D597C] text-white hover:bg-[#09415B]`}>
            <FileText className="size-4" aria-hidden="true" /> {exportingPdf ? 'Preparing PDF…' : 'Export PDF'}
          </button>
        </div>
      </header>

      {optionsError && <PageErrorBanner message={optionsError} onRetry={reloadOptions} />}
      <div className="grid items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-[1.3fr_1fr_1fr_auto] dark:border-slate-800 dark:bg-slate-900">
        <label className="grid gap-1 text-xs font-medium">
          Report
          <select value={reportType} onChange={(event) => {
            if (event.target.value === 'gateway-health') setAssetFilter('ALL');
            setReportType(event.target.value);
          }} className={selectClass}>
            {REPORT_TYPES.map((report) => <option value={report.id} key={report.id}>{report.label}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">
          Asset
          <select value={assetId} onChange={(event) => setAssetFilter(event.target.value)} disabled={!options || !byAsset} className={selectClass}>
            <option value="ALL">{byAsset ? 'All assets' : 'Any asset'}</option>
            {assetId !== 'ALL' && !options?.assets.some((asset) => asset.asset_id === assetId) && <option value={assetId}>{assetId}</option>}
            {options?.assets.map((asset) => <option key={asset.asset_id} value={asset.asset_id}>{asset.asset_id} · {asset.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-medium">
          Zone
          <select value={zoneFilter} onChange={(event) => setZoneFilter(event.target.value)} disabled={!options} className={selectClass}>
            <option value="ALL">All zones</option>
            {zoneFilter !== 'ALL' && !options?.zones.some((zone) => zone.name === zoneFilter) && <option value={zoneFilter}>{zoneFilter}</option>}
            {options?.zones.map((zone) => <option key={zone.id} value={zone.name}>{zone.name}</option>)}
          </select>
        </label>
        <button type="button" disabled={!filters.length} onClick={() => { setAssetFilter('ALL'); setZoneFilter('ALL'); }}
          className={`${buttonClass} justify-self-start border border-slate-300 dark:border-slate-700`}>
          <RotateCcw className="size-3.5" aria-hidden="true" /> Reset filters
        </button>
      </div>

      {error && <PageErrorBanner message={error} onRetry={reload} />}
      {!result && !error && <PageLoadingPanel label="Loading report…" />}
      {analytics.kpis.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {analytics.kpis.map((kpi) => (
            <div key={kpi.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-600 dark:text-slate-400">{kpi.label}</div>
              <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">{kpi.value}</div>
            </div>
          ))}
        </div>
      )}
      {viewMode !== 'table' && (chart || analytics.secondary) && (
        <div className={`grid gap-4 ${chart && analytics.secondary ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
          {chart && <ReportChartPreview chart={chart} color={presentation.charts.observed} />}
          {analytics.secondary && <ReportChartPreview chart={analytics.secondary} color={presentation.charts.expected} />}
        </div>
      )}
      {viewMode !== 'table' && analytics.trend && analytics.trend.length >= 2 && (
        <figure className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
          <figcaption className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-2">
            {analytics.trendTitle || 'Activity Trend'}
          </figcaption>
          <SmoothAreaChart data={analytics.trend} unit=" transitions" height={175} />
        </figure>
      )}
      {result && viewMode !== 'charts' && (
        <section aria-labelledby="report-results" className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3 dark:border-slate-800">
            <h2 id="report-results" className="text-sm font-semibold">{activeLabel}</h2>
            <div role="status" className="text-xs tabular-nums text-slate-600 dark:text-slate-400">
              {rows.length.toLocaleString()} {rows.length === 1 ? 'record' : 'records'} · {dataMode} · {formatLocalTime(result.generatedAtUtc)}
              {refreshing && ' · Refreshing'}
            </div>
          </div>
          {rows.length === 0 ? (
            <p className="p-10 text-center text-sm text-slate-600 dark:text-slate-400">No records match the selected filters.</p>
          ) : (
            <div className="max-h-[500px] overflow-auto focus-visible:outline-2 focus-visible:outline-[#0D597C]" tabIndex={0} role="region" aria-labelledby="report-results">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                  <tr>
                    {columns.map((column) => <th scope="col" key={column} className="whitespace-nowrap border-b border-slate-200 px-3 py-3 dark:border-slate-700">{reportColumnLabel(column)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={index} className="border-b border-slate-200/70 odd:bg-white even:bg-[#f3f4f6] hover:bg-[#EBF6FB] dark:border-slate-800 dark:odd:bg-slate-900 dark:even:bg-slate-800/60 dark:hover:bg-slate-800">
                      {columns.map((column) => (
                        <td key={column} className="min-w-24 break-words px-3 py-2.5 align-top tabular-nums">
                          {row[column] == null ? '—' : String(row[column])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
