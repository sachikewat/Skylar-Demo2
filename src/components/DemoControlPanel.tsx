import React, { useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCcw,
  RefreshCw,
  Zap,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import type { DemoScenarioId, SimulatorStatus } from '../types/index.js';

const SCENARIOS: Array<{ id: DemoScenarioId; label: string; summary: string }> = [
  { id: 'normal_workflow', label: '1. Normal Workflow', summary: 'Receiving → Storage → Dispatch nominal flow' },
  { id: 'unexpected_return', label: '2. Unexpected Return', summary: 'Storage → Receiving regression triggers anomaly' },
  { id: 'extended_dwell', label: '3. Extended Dwell', summary: 'Prolonged Storage dwell escalates SLA risk' },
  { id: 'unexpected_detour', label: '4. Unexpected Detour', summary: 'Out-of-sequence route deviation' },
  { id: 'gateway_disconnection', label: '5. Gateway Disconnection', summary: 'GW-STORAGE offline lowers confidence' },
  { id: 'multi_asset_congestion', label: '6. Multiple Asset Congestion', summary: '4+ assets concentrated in Storage' },
  { id: 'low_beacon_battery', label: '7. Low Beacon Battery', summary: 'Drops BLE-002 battery to 12%' },
  { id: 'irregular_movement', label: '8. Irregular Movement', summary: 'Erratic IMU acceleration telemetry' },
];

export const DemoControlPanel: React.FC = () => {
  const { dataMode, simulator, refreshSimulator, triggerRefresh, notify, confirmAction } = useApp();
  const [collapsed, setCollapsed] = useState(true);
  const [busy, setBusy] = useState(false);

  if (dataMode !== 'DEMO') return null;

  const sim: SimulatorStatus = simulator || {
    status: 'stopped',
    speed: 1,
    scenario: 'normal_workflow',
    autoAnomalies: false,
    activeAssetsCount: 5,
    activeGatewaysCount: 3,
    tickCount: 0,
    lastTickUtc: null,
  };

  const runCmd = async (endpoint: string, body?: unknown, message?: string) => {
    setBusy(true);
    try {
      await apiFetch(endpoint, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
      await refreshSimulator();
      triggerRefresh();
      if (message) notify('success', message);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Simulator action failed');
    } finally {
      setBusy(false);
    }
  };

  const updateCfg = async (patch: Partial<SimulatorStatus>) => {
    try {
      await apiFetch('/api/simulator/config', { method: 'PUT', body: JSON.stringify(patch) });
      await refreshSimulator();
      triggerRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to update simulator config');
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-blue-200 dark:border-blue-900/70 rounded-xl shadow-xs mb-5 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2 bg-blue-50/70 dark:bg-blue-950/40 border-b border-blue-100/70 dark:border-blue-900/60">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
            Demo Simulator
          </span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums whitespace-nowrap">
            {sim.status.toUpperCase()} · {sim.speed}x · Tick {sim.tickCount}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {sim.status === 'stopped' && (
            <button
              disabled={busy}
              onClick={() => runCmd('/api/simulator/start', sim, 'Demo simulation started')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" /> Start
            </button>
          )}
          {sim.status === 'running' && (
            <button
              disabled={busy}
              onClick={() => runCmd('/api/simulator/pause', undefined, 'Simulation paused')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-100 dark:bg-amber-950/70 hover:bg-amber-200 dark:hover:bg-amber-900/70 rounded-lg transition-colors whitespace-nowrap"
            >
              <Pause className="w-3.5 h-3.5" /> Pause
            </button>
          )}
          {sim.status === 'paused' && (
            <button
              disabled={busy}
              onClick={() => runCmd('/api/simulator/resume', undefined, 'Simulation resumed')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" /> Resume
            </button>
          )}
          {sim.status !== 'stopped' && (
            <button
              disabled={busy}
              onClick={() => runCmd('/api/simulator/stop', undefined, 'Simulation stopped')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Square className="w-3 h-3" /> Stop
            </button>
          )}
          <button
            disabled={busy}
            onClick={() => runCmd('/api/simulator/replay', undefined, 'Replaying scenario')}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3 h-3" /> Replay
          </button>
          <button
            disabled={busy}
            onClick={() =>
              confirmAction({
                title: 'Reset Demo Environment?',
                message: 'Restores initial DEMO assets and clears simulated events. LIVE Mode records are never affected.',
                confirmLabel: 'Reset Demo',
                variant: 'danger',
                onConfirm: () => runCmd('/api/simulator/reset', undefined, 'Demo reset complete'),
              })
            }
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 dark:text-red-300 bg-white dark:bg-slate-800 border border-red-200 dark:border-red-800/80 hover:bg-red-50 dark:hover:bg-red-950/60 rounded-lg transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3 h-3" /> Reset
          </button>
          <button
            onClick={() => setCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg hover:bg-blue-100/60 dark:hover:bg-blue-900/40"
          >
            <span>{collapsed ? 'Options' : 'Hide'}</span>
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="p-4 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4 items-end">
          {/* Scenario Selector + Inject */}
          <div className="lg:col-span-2 space-y-1">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Demo Scenario</label>
            <div className="flex items-center gap-2">
              <select
                value={sim.scenario}
                onChange={(e) => updateCfg({ scenario: e.target.value as DemoScenarioId })}
                className="flex-1 text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {SCENARIOS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label} — {s.summary}
                  </option>
                ))}
              </select>
              <button
                disabled={busy}
                onClick={() =>
                  runCmd(
                    '/api/simulator/inject',
                    { scenario: sim.scenario },
                    `Injected scenario: ${SCENARIOS.find((x) => x.id === sim.scenario)?.label}`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-lg transition-colors whitespace-nowrap"
              >
                <Zap className="w-3.5 h-3.5" /> Inject Now
              </button>
            </div>
          </div>

          {/* Simulation Speed */}
          <div className="space-y-1">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Simulation Speed</label>
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              {([0.5, 1, 2, 5] as const).map((sp) => (
                <button
                  key={sp}
                  onClick={() => updateCfg({ speed: sp })}
                  className={`flex-1 py-1 text-xs font-mono font-medium rounded-md transition-colors ${
                    sim.speed === sp
                      ? 'bg-white dark:bg-slate-700 text-blue-700 dark:text-blue-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {sp}x
                </button>
              ))}
            </div>
          </div>

          {/* Active Assets & Gateways */}
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Assets (1–5)</label>
              <select
                value={sim.activeAssetsCount}
                onChange={(e) => updateCfg({ activeAssetsCount: Number(e.target.value) })}
                className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Gateways (1–3)</label>
              <select
                value={sim.activeGatewaysCount}
                onChange={(e) => updateCfg({ activeGatewaysCount: Number(e.target.value) })}
                className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                {[1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Auto Generate Anomalies */}
          <div className="space-y-1">
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Auto-Generate Anomalies</label>
            <button
              onClick={() => updateCfg({ autoAnomalies: !sim.autoAnomalies })}
              className={`w-full py-1.5 px-3 text-xs font-medium rounded-lg border transition-colors ${
                sim.autoAnomalies
                  ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300'
                  : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              {sim.autoAnomalies ? 'Auto Anomalies: ON' : 'Auto Anomalies: OFF'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
