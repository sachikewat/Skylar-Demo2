import React from 'react';
import { AlertTriangle, Info, SlidersHorizontal, Layers } from 'lucide-react';
import { apiFetch, formatDuration } from '../lib/api.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import { useApp } from '../context/AppContext.js';
import { InteractiveBarChart } from '../components/Charts.js';
import {
  AnalyticsProvenanceBar,
  PageErrorBanner,
  PageLoadingPanel,
  StatusLabel,
} from '../components/StatusBadge.js';
import type { AnalyticsProvenanceMeta, CongestionPrediction } from '../types/index.js';

interface UtilizationItem {
  asset_id: string;
  name: string;
  current_zone: string;
  transitions: number;
  current_dwell_sec: number;
  utilization_status: string;
  recommendation: string;
}

interface CongestionConfigSummary {
  enabled: boolean;
  modelStatus: string;
  lookbackMinutes: number;
  moderateOccupancy: number;
  highOccupancy: number;
  criticalOccupancy: number;
  criticalForecast10m: number;
}

interface CongestionResponse {
  current: CongestionPrediction[];
  utilization: UtilizationItem[];
  analyticsMeta?: AnalyticsProvenanceMeta;
  config?: CongestionConfigSummary;
}

export const CongestionPage: React.FC = () => {
  const { dataMode, refreshTick, openSettingsTab, user } = useApp();
  const canConfigure = hasPermission(user, 'write:settings');

  const { data, loading, error, reload } = useModeData<CongestionResponse>(
    dataMode,
    refreshTick,
    (mode) => apiFetch<CongestionResponse>('/api/congestion', { modeOverride: mode })
  );

  const current = data?.current || [];
  const utilization = data?.utilization || [];
  const config = data?.config || null;
  const meta = data?.analyticsMeta || null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900">Congestion Analytics &amp; Utilization</h1>
            {config && <StatusLabel label={config.enabled ? config.modelStatus : 'Paused'} />}
          </div>
          <p className="text-sm text-slate-500">
            Zone occupancy, arrival/departure flow rates ({config?.lookbackMinutes ?? 15}m window), near-term congestion forecasts, and asset utilization insights ({dataMode} DATA).
          </p>
        </div>

        {canConfigure && (
          <button
            type="button"
            onClick={() => openSettingsTab('ai')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-[#C2410C] bg-[#FFF1E6] hover:bg-[#FFEDD5] border border-[#FED7AA] rounded-xl transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA580C]"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Configure Forecaster</span>
          </button>
        )}
      </div>

      {meta && <AnalyticsProvenanceBar meta={meta} label="Zone Congestion basis" />}

      {error && data && <PageErrorBanner message={error} onRetry={() => void reload()} />}

      {config && !config.enabled && (
        <div className="bg-white border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <div className="font-semibold text-slate-900">Zone Congestion Forecaster is paused</div>
              <div className="text-slate-600 mt-0.5">
                Showing last recorded snapshots. Re-enable Zone Congestion in Settings to resume live forecasting.
              </div>
            </div>
          </div>
          {canConfigure && (
            <button
              type="button"
              onClick={() => openSettingsTab('ai')}
              className="px-3 py-1.5 font-semibold bg-[#EA580C] hover:bg-[#C2410C] text-white rounded-lg shrink-0"
            >
              Enable in Settings
            </button>
          )}
        </div>
      )}

      <div className="bg-white border border-[#FED7AA] rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-slate-700">
        <Info className="w-4 h-4 text-[#EA580C] shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          <strong className="text-slate-900">
            {config?.modelStatus === 'Active' ? 'Validated Forecast:' : 'Experimental Forecast Notice:'}
          </strong>{' '}
          Forecasts use recent zone activity and incorporate past activity when enough history is available.
        </span>
      </div>

      {loading && !data ? (
        <PageLoadingPanel label={`Loading ${dataMode === 'DEMO' ? 'simulated' : 'live'} congestion forecasts...`} />
      ) : error && !data ? (
        <PageErrorBanner message={error} onRetry={() => void reload()} blocking />
      ) : meta && !meta.available && current.every((c) => c.occupancy_count === 0) ? (
        <div className="bg-white border border-[#E1E6EF] rounded-2xl p-10 text-center space-y-2 shadow-xs">
          <Layers className="w-7 h-7 text-slate-300 mx-auto" aria-hidden="true" />
          <div className="text-sm font-semibold text-slate-800">
            Zone congestion forecasts unavailable in {dataMode} mode
          </div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {meta.unavailableReason || 'Awaiting live zone telemetry observations to compute occupancy projections.'}
          </p>
        </div>
      ) : (
        <>
          {/* Zone Congestion Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {current.map((c) => (
              <div key={c.zone_id} className="bg-white border border-[#E1E6EF] rounded-2xl p-5 shadow-xs space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-xs font-mono text-slate-500">{c.zone_code}</div>
                    <h2 className="text-base font-bold text-slate-900">{c.zone_name}</h2>
                  </div>
                  <StatusLabel label={c.congestion_risk} />
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs bg-[#FFF7ED] p-3 rounded-xl border border-[#FED7AA]/50">
                  <div>
                    <div className="text-slate-500">Occupancy</div>
                    <div className="text-lg font-mono tabular-nums font-bold text-slate-900">
                      {c.occupancy_count} assets
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Avg Dwell</div>
                    <div className="text-lg font-mono tabular-nums font-bold text-slate-900">
                      {formatDuration(c.avg_dwell_sec)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Arrival Rate</div>
                    <div className="font-mono tabular-nums text-slate-800">{c.arrival_rate_per_hr} / hr</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Departure Rate</div>
                    <div className="font-mono tabular-nums text-slate-800">{c.departure_rate_per_hr} / hr</div>
                  </div>
                </div>

                <div className="text-xs space-y-1">
                  <div className="flex justify-between">
                    <span className="text-slate-500">
                      5m / 10m Forecast ({c.is_simulated_forecast ? 'Simulated' : config?.modelStatus || 'Experimental'}):
                    </span>
                    <span className="font-mono tabular-nums font-semibold text-[#C2410C]">
                      {c.forecast_5m_count} → {c.forecast_10m_count} assets
                    </span>
                  </div>
                  <div className="text-slate-600">
                    {(c.historical_days ?? 0) >= 3
                      ? `Uses recent activity and history from ${c.historical_days} comparable days`
                      : (c.historical_windows ?? 0) >= 4
                      ? `Uses recent activity and ${c.historical_windows} earlier periods this shift`
                      : 'Uses recent activity while more history is collected'}
                  </div>
                  <div className="text-slate-600 truncate">
                    Contributing: {c.contributing_assets.length ? c.contributing_assets.join(', ') : 'None'}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Congestion Bar Comparison */}
          <div className="bg-white border border-[#E1E6EF] rounded-2xl p-5 shadow-xs">
            <h2 className="text-sm font-semibold text-slate-900 mb-3">Current Occupancy vs 10-Minute Forecast</h2>
            <InteractiveBarChart
              data={current.map((c) => ({
                label: c.zone_name || c.zone_code || 'Zone',
                value: c.occupancy_count,
                secondaryValue: c.forecast_10m_count,
                color: c.congestion_risk === 'Critical' || c.congestion_risk === 'High' ? '#dc2626' : '#ea580c',
              }))}
              primaryLabel="Current"
              secondaryLabel="10m Forecast"
            />
          </div>

          {/* Asset Utilization & Redeployment */}
          <div className="bg-white border border-[#E1E6EF] rounded-2xl shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E1E6EF] flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Asset Utilization &amp; Redeployment Advisory</h2>
              <span className="text-xs text-slate-500">Operational turnaround view</span>
            </div>
            {utilization.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No registered assets to evaluate in {dataMode} mode.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-[#E1E6EF] text-slate-500 font-medium">
                      <th className="py-2.5 px-4">Asset ID</th>
                      <th className="py-2.5 px-3">Name</th>
                      <th className="py-2.5 px-3">Current Zone</th>
                      <th className="py-2.5 px-3 text-right">Transitions</th>
                      <th className="py-2.5 px-3 text-right">Zone Dwell</th>
                      <th className="py-2.5 px-3">Utilization</th>
                      <th className="py-2.5 px-4">Recommendation</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {utilization.map((u) => (
                      <tr key={u.asset_id} className="hover:bg-[#FFF7ED]">
                        <td className="py-2.5 px-4 font-mono font-semibold text-[#C2410C]">{u.asset_id}</td>
                        <td className="py-2.5 px-3 text-slate-900">{u.name}</td>
                        <td className="py-2.5 px-3 text-slate-700">{u.current_zone}</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800">{u.transitions}</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800">
                          {formatDuration(u.current_dwell_sec)}
                        </td>
                        <td className="py-2.5 px-3">
                          <StatusLabel label={u.utilization_status === 'Idle / Bottlenecked' ? 'Warning' : 'Normal'} />
                        </td>
                        <td className="py-2.5 px-4 text-slate-600">{u.recommendation}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
