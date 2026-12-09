import React, { useEffect, useState, useCallback } from 'react';
import { Info, Clock, AlertTriangle, SlidersHorizontal } from 'lucide-react';
import { apiFetch, formatDuration, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { DataSufficiencyReport, EtaPrediction } from '../types/index.js';

interface EtaConfigSummary {
  enabled: boolean;
  modelStatus: string;
  minCompletedCycles: number;
  completedCyclesCount: number;
  queueLoadThreshold: number;
  queuePenaltyPerAsset: number;
  uncertaintyFactor: number;
  slaWarningRatio: number;
}

export const EtaPage: React.FC = () => {
  const { dataMode, refreshTick, setActivePage, openSettingsTab } = useApp();
  const [predictions, setPredictions] = useState<EtaPrediction[]>([]);
  const [dataSufficiency, setDataSufficiency] = useState<DataSufficiencyReport | null>(null);
  const [config, setConfig] = useState<EtaConfigSummary | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{
        predictions: EtaPrediction[];
        dataSufficiency?: DataSufficiencyReport;
        config?: EtaConfigSummary;
      }>('/api/eta');
      setPredictions(res.predictions);
      setDataSufficiency(res.dataSufficiency || null);
      setConfig(res.config || null);
    } catch {
      // Transient fetch errors are retried automatically by apiFetch and next refreshTick
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    load();
  }, [dataMode, load]);

  useEffect(() => {
    if (refreshTick > 0) load();
  }, [refreshTick, load]);

  const anyBaseline = predictions.some((p) => p.is_baseline_estimate && !p.is_data_insufficient);
  const minCycles = config?.minCompletedCycles ?? 20;
  const completedCycles = config?.completedCyclesCount ?? 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900">ETA &amp; Delay Prediction</h1>
            {config && (
              <StatusLabel label={config.enabled ? config.modelStatus : 'Paused'} />
            )}
          </div>
          <p className="text-sm text-slate-500">
            Predictive arrival estimates to Dispatch with uncertainty intervals, SLA overrun risk, and contributing dwell factors ({dataMode} DATA).
          </p>
        </div>

        <button
          type="button"
          onClick={() => openSettingsTab('ai')}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-[#C2410C] bg-[#FFF1E6] hover:bg-[#FFEDD5] border border-[#FED7AA] rounded-xl transition-colors shrink-0"
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          <span>Configure Dispatch ETA</span>
        </button>
      </div>

      {config && !config.enabled && (
        <div className="bg-white border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-slate-900">Dispatch ETA Estimator is currently paused</div>
              <div className="text-slate-600 mt-0.5">
                New incoming observations are not recalculating ETA forecasts until re-enabled in Forecast Settings.
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => openSettingsTab('ai')}
            className="px-3 py-1.5 font-semibold bg-[#EA580C] hover:bg-[#C2410C] text-white rounded-lg shrink-0"
          >
            Enable in Settings
          </button>
        </div>
      )}

      {dataMode === 'LIVE' && dataSufficiency && !dataSufficiency.sufficient_for_eta && (
        <div className="bg-white border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-slate-900">
                ETA &amp; Delay Prediction Status: Data Insufficient
              </div>
              <div className="text-slate-600 mt-0.5">
                {dataSufficiency.reasons.join(' · ')}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActivePage('live-tracking')}
            className="px-3 py-1.5 font-semibold bg-[#EA580C] hover:bg-[#C2410C] text-white rounded-lg shrink-0"
          >
            Map Gateways &amp; Bind Assets
          </button>
        </div>
      )}

      {anyBaseline && (
        <div className="bg-white border border-[#FED7AA] rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-slate-700">
          <Info className="w-4 h-4 text-[#EA580C] shrink-0 mt-0.5" />
          <span>
            <strong className="text-slate-900">Baseline Estimate Notice:</strong>{' '}
            {completedCycles} completed trips to Dispatch in this data mode. A full history-based estimate needs
            {' '}{minCycles} comparable completed trips. Observed stage times can still improve the baseline.
          </span>
        </div>
      )}

      <div className="bg-white border border-[#E1E6EF] rounded-2xl shadow-xs overflow-hidden">
        {loading && predictions.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">Computing ETA forecasts...</div>
        ) : predictions.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Clock className="w-7 h-7 text-slate-300 mx-auto" />
            <div className="text-sm font-medium text-slate-700">No ETA predictions available in {dataMode} mode</div>
            <p className="text-xs text-slate-500">ETA forecasts appear once assets have observed zone telemetry from mapped gateways.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-[#E1E6EF] text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Asset ID</th>
                  <th className="py-2.5 px-3">Current Zone</th>
                  <th className="py-2.5 px-3 text-right">Predicted ETA</th>
                  <th className="py-2.5 px-3 text-right">Prediction Interval</th>
                  <th className="py-2.5 px-3">Est. Arrival</th>
                  <th className="py-2.5 px-3">Delay Risk</th>
                  <th className="py-2.5 px-3">SLA Status</th>
                  <th className="py-2.5 px-3">Model / Basis</th>
                  <th className="py-2.5 px-4">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {predictions.map((p) => {
                  const insufficient = Boolean(p.is_data_insufficient) || p.predicted_dispatch_sec < 0;
                  return (
                    <tr key={p.asset_id} className="hover:bg-[#FFF7ED]">
                      <td className="py-3 px-4 font-mono font-bold text-[#C2410C]">{p.asset_id}</td>
                      <td className="py-3 px-3 font-medium text-slate-900">
                        {p.current_zone_name || 'Unmapped / Unknown'}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums font-bold text-slate-900">
                        {insufficient
                          ? 'Data Insufficient'
                          : p.predicted_dispatch_sec === 0
                          ? 'Arrived'
                          : formatDuration(p.predicted_dispatch_sec)}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-600">
                        {insufficient
                          ? '—'
                          : p.predicted_dispatch_sec === 0
                          ? '0s'
                          : `${formatDuration(p.interval_low_sec)} – ${formatDuration(p.interval_high_sec)}`}
                      </td>
                      <td className="py-3 px-3 font-mono text-slate-500 whitespace-nowrap">
                        {insufficient ? '—' : formatLocalTime(p.estimated_arrival_utc)}
                      </td>
                      <td className="py-3 px-3">
                        <StatusLabel label={p.delay_risk} />
                      </td>
                      <td className="py-3 px-3">
                        <StatusLabel label={p.sla_status} />
                      </td>
                      <td className="py-3 px-3 font-mono text-[11px] text-slate-600">
                        {insufficient ? 'Insufficient Data' : p.is_baseline_estimate || !p.training_sample_count
                          ? p.stage_sample_count ? 'Baseline with stage history' : 'Baseline Estimate'
                          : `History-based Estimate (${p.training_sample_count} cycles)`}
                      </td>
                      <td className="py-3 px-4 text-slate-600 max-w-xs">
                        {p.reason}
                        {p.receiving_stage_forecast && (
                          <div className="mt-1 text-slate-900">
                            Estimated time from Receiving to Storage{' '}
                            <strong>{formatDuration(p.receiving_stage_forecast.remaining_seconds)}</strong>
                            <div className="text-slate-500">
                              {p.receiving_stage_forecast.comparable_samples} comparable observations.
                              {' '}Mean test error {p.receiving_stage_forecast.heldout_mae_seconds}s
                              {' '}across {p.receiving_stage_forecast.heldout_trip_count} held-out trips.
                            </div>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
