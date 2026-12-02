import React, { useEffect, useState, useCallback } from 'react';
import { Info } from 'lucide-react';
import { apiFetch, formatDuration } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { InteractiveBarChart } from '../components/Charts.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { CongestionPrediction } from '../types/index.js';

interface UtilizationItem {
  asset_id: string;
  name: string;
  current_zone: string;
  transitions: number;
  current_dwell_sec: number;
  utilization_status: string;
  recommendation: string;
}

export const CongestionPage: React.FC = () => {
  const { dataMode, refreshTick } = useApp();
  const [current, setCurrent] = useState<CongestionPrediction[]>([]);
  const [utilization, setUtilization] = useState<UtilizationItem[]>([]);

  const load = useCallback(async () => {
    const res = await apiFetch<{ current: CongestionPrediction[]; utilization: UtilizationItem[] }>('/api/congestion');
    setCurrent(res.current);
    setUtilization(res.utilization);
  }, []);

  useEffect(() => {
    load().catch(() => {});
  }, [dataMode, refreshTick, load]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Congestion Analytics & Utilization</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Zone occupancy, arrival/departure flow rates, near-term congestion forecasts, and modular asset utilization insights ({dataMode} DATA).
        </p>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-900/60 rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300">
        <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <span>
          <strong className="text-slate-900 dark:text-slate-100">P1 Experimental Forecast Disclaimer:</strong>{' '}
          Near-term congestion forecasts are marked as experimental queue estimates until sufficient historical shift data is collected.
        </span>
      </div>

      {/* Zone Congestion Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {current.map((c) => (
          <div key={c.zone_id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-mono text-slate-500 dark:text-slate-400">{c.zone_code}</div>
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{c.zone_name}</h2>
              </div>
              <StatusLabel label={c.congestion_risk} />
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg">
              <div>
                <div className="text-slate-500 dark:text-slate-400">Occupancy</div>
                <div className="text-lg font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100">{c.occupancy_count} assets</div>
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">Avg Dwell</div>
                <div className="text-lg font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100">{formatDuration(c.avg_dwell_sec)}</div>
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">Arrival Rate</div>
                <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200">{c.arrival_rate_per_hr} / hr</div>
              </div>
              <div>
                <div className="text-slate-500 dark:text-slate-400">Departure Rate</div>
                <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200">{c.departure_rate_per_hr} / hr</div>
              </div>
            </div>

            <div className="text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">5m / 10m Forecast ({c.is_simulated_forecast ? 'Simulated' : 'Experimental'}):</span>
                <span className="font-mono tabular-nums font-semibold text-blue-700 dark:text-blue-400">{c.forecast_5m_count} → {c.forecast_10m_count} assets</span>
              </div>
              <div className="text-slate-600 dark:text-slate-400 truncate">
                Contributing: {c.contributing_assets.length ? c.contributing_assets.join(', ') : 'None'}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Congestion Bar Comparison */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-3">Current Occupancy vs 10-Minute Forecast</h2>
        <InteractiveBarChart
          data={current.map((c) => ({
            label: c.zone_name || c.zone_code || 'Zone',
            value: c.occupancy_count,
            secondaryValue: c.forecast_10m_count,
            color: c.congestion_risk === 'Critical' || c.congestion_risk === 'High' ? '#dc2626' : '#2563eb',
          }))}
          primaryLabel="Current"
          secondaryLabel="10m Forecast"
        />
      </div>

      {/* P1 Modular Asset Utilization & Redeployment */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Asset Utilization & Redeployment Advisory (P1 Modular)</h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">Heuristic turnaround optimization</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                <th className="py-2.5 px-4">Asset ID</th>
                <th className="py-2.5 px-3">Name</th>
                <th className="py-2.5 px-3">Current Zone</th>
                <th className="py-2.5 px-3 text-right">Transitions</th>
                <th className="py-2.5 px-3 text-right">Zone Dwell</th>
                <th className="py-2.5 px-3">Utilization</th>
                <th className="py-2.5 px-4">Recommendation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {utilization.map((u) => (
                <tr key={u.asset_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">{u.asset_id}</td>
                  <td className="py-2.5 px-3 text-slate-900 dark:text-slate-100">{u.name}</td>
                  <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{u.current_zone}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{u.transitions}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">{formatDuration(u.current_dwell_sec)}</td>
                  <td className="py-2.5 px-3">
                    <StatusLabel label={u.utilization_status === 'Idle / Bottlenecked' ? 'Warning' : 'Normal'} />
                  </td>
                  <td className="py-2.5 px-4 text-slate-600 dark:text-slate-400">{u.recommendation}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
