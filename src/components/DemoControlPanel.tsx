import { DEMO_CRITICAL_BATTERY_PERCENT } from '../lib/telemetryThresholds.js';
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
  { id: 'low_beacon_battery', label: '7. Critical Beacon Battery', summary: `Drops BLE-002 below the critical threshold (${DEMO_CRITICAL_BATTERY_PERCENT}% by default)` },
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
    <div className="bg-white border border-[#B6DFEF] rounded-2xl shadow-[0_4px_20px_-6px_rgba(13,89,124,0.06)] mb-5 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 bg-[#EBF6FB] border-b border-[#DCF0F9]">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-xs font-semibold text-slate-900 truncate">
            Demo Simulator
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums whitespace-nowrap">
            {sim.status.toUpperCase()} · {sim.speed}x · Tick {sim.tickCount}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {sim.status === 'stopped' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCmd('/api/simulator/start', sim, 'Demo simulation started')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
            >
              <Play className="w-3.5 h-3.5" /> Start
            </button>
          )}
          {sim.status === 'running' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCmd('/api/simulator/pause', undefined, 'Simulation paused')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
            >
              <Pause className="w-3.5 h-3.5" /> Pause
            </button>
          )}
          {sim.status === 'paused' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCmd('/api/simulator/resume', undefined, 'Simulation resumed')}
              className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
            >
              <Play className="w-3.5 h-3.5" /> Resume
            </button>
          )}
          {sim.status !== 'stopped' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => runCmd('/api/simulator/stop', undefined, 'Simulation stopped')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
            >
              <Square className="w-3 h-3" /> Stop
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => runCmd('/api/simulator/replay', undefined, 'Replaying scenario')}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
          >
            <RefreshCw className="w-3 h-3" /> Replay
          </button>
          <button
            type="button"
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
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
          >
            <RotateCcw className="w-3 h-3" /> Reset
          </button>
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-600 hover:text-[#0D597C] rounded-lg hover:bg-[#DCF0F9] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
          >
            <span>{collapsed ? 'Options' : 'Hide'}</span>
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="p-4 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4 items-end">
          {/* Scenario Selector + Inject */}
          <div className="lg:col-span-2 space-y-1 min-w-0">
            <label htmlFor="demo-scenario-select" className="block text-xs font-medium text-slate-600">
              Demo Scenario
            </label>
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
              <select
                id="demo-scenario-select"
                value={sim.scenario}
                onChange={(e) => updateCfg({ scenario: e.target.value as DemoScenarioId })}
                className="flex-1 min-w-0 text-sm border border-[#B6DFEF] rounded-lg px-3 py-1.5 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0D597C]"
              >
                {SCENARIOS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label} — {s.summary}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  runCmd(
                    '/api/simulator/inject',
                    { scenario: sim.scenario },
                    `Injected scenario: ${SCENARIOS.find((x) => x.id === sim.scenario)?.label}`
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0D597C] bg-[#EBF6FB] border border-[#B6DFEF] hover:bg-[#DCF0F9] rounded-lg transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C]"
              >
                <Zap className="w-3.5 h-3.5" /> Inject Now
              </button>
            </div>
          </div>

          {/* Simulation Speed */}
          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600">Simulation Speed</span>
            <div className="flex items-center gap-1 p-1 bg-[#EBF6FB] rounded-lg">
              {([0.5, 1, 2, 5] as const).map((sp) => (
                <button
                  key={sp}
                  type="button"
                  onClick={() => updateCfg({ speed: sp })}
                  className={`flex-1 py-1 text-xs font-mono font-medium rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C] ${
                    sim.speed === sp
                      ? 'bg-white text-[#0D597C] shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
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
              <label htmlFor="sim-assets-count" className="block text-xs font-medium text-slate-600">
                Assets (1–5)
              </label>
              <select
                id="sim-assets-count"
                value={sim.activeAssetsCount}
                onChange={(e) => updateCfg({ activeAssetsCount: Number(e.target.value) })}
                className="w-full text-sm font-mono border border-[#B6DFEF] rounded-lg px-2.5 py-1.5 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0D597C]"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="sim-gateways-count" className="block text-xs font-medium text-slate-600">
                Gateways (1–3)
              </label>
              <select
                id="sim-gateways-count"
                value={sim.activeGatewaysCount}
                onChange={(e) => updateCfg({ activeGatewaysCount: Number(e.target.value) })}
                className="w-full text-sm font-mono border border-[#B6DFEF] rounded-lg px-2.5 py-1.5 bg-white text-slate-900 focus:outline-none focus:ring-2 focus-visible:ring-[#0D597C]"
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
            <span className="block text-xs font-medium text-slate-600">Auto-Generate Anomalies</span>
            <button
              type="button"
              onClick={() => updateCfg({ autoAnomalies: !sim.autoAnomalies })}
              className={`w-full py-1.5 px-3 text-xs font-medium rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D597C] ${
                sim.autoAnomalies
                  ? 'bg-amber-50 border-amber-300 text-amber-800'
                  : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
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
