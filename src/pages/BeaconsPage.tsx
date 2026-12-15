import { DEFAULT_BATTERY_THRESHOLDS, getBeaconBatteryBand, type BatteryThresholds } from '../lib/telemetryThresholds.js';
import React, { useEffect, useState, useCallback } from 'react';
import { Plus, Eye, Wrench, Archive, X } from 'lucide-react';
import { apiFetch, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel, StatusLabel } from '../components/StatusBadge.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import type { Asset, Beacon } from '../types/index.js';

export const BeaconsPage: React.FC = () => {
  const { dataMode, refreshTick, notify, user, setActivePage } = useApp();
  const canManageBeacons = hasPermission(user, 'write:beacons');
  const [showModal, setShowModal] = useState(false);
  const [detail, setDetail] = useState<{ beacon: Beacon; history: Array<Record<string, unknown>> } | null>(null);

  const [newId, setNewId] = useState('');
  const [newModel, setNewModel] = useState('BLE-IMU-Tag v2');
  const [newAdvMs, setNewAdvMs] = useState(500);
  const [newImu, setNewImu] = useState(true);

  const fetchBeaconsAndAssets = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const [bRes, aRes] = await Promise.all([
      apiFetch<{ beacons: Beacon[]; batteryThresholds: BatteryThresholds }>('/api/beacons', { modeOverride: mode }),
      apiFetch<{ assets: Asset[] }>('/api/assets', { modeOverride: mode }),
    ]);
    return {
      batteryThresholds: bRes.batteryThresholds,
      beacons: Array.isArray(bRes?.beacons) ? bRes.beacons : [],
      assets: Array.isArray(aRes?.assets) ? aRes.assets : [],
    };
  }, []);

  const {
    data: beaconBundle,
    loading,
    refreshing,
    error,
    reload: load,
  } = useModeData(fetchBeaconsAndAssets, {
    dataMode,
    refreshTick,
  });

  const beacons = beaconBundle?.beacons ?? [];
  const thresholds = beaconBundle?.batteryThresholds ?? DEFAULT_BATTERY_THRESHOLDS;
  const assets = beaconBundle?.assets ?? [];

  useEffect(() => {
    setDetail(null);
  }, [dataMode]);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/beacons', {
        method: 'POST',
        body: JSON.stringify({
          beacon_id: newId,
          device_model: newModel,
          advertising_interval_ms: newAdvMs,
          imu_available: newImu,
        }),
      });
      notify('success', `Registered beacon ${newId}`);
      setShowModal(false);
      setNewId('');
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to register beacon');
    }
  };

  const updateBeaconStatus = async (beaconId: string, status: string) => {
    await apiFetch(`/api/beacons/${beaconId}`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    });
    notify('info', `Beacon ${beaconId} marked as ${status}`);
    load();
  };

  const assignBeacon = async (beaconId: string, assetId: string) => {
    await apiFetch(`/api/beacons/${beaconId}`, {
      method: 'PUT',
      body: JSON.stringify({ assign_asset_id: assetId || null }),
    });
    notify('success', assetId ? `Assigned ${beaconId} to ${assetId}` : `Unassigned ${beaconId}`);
    load();
  };

  const inspectBeacon = async (beaconId: string) => {
    const res = await apiFetch<{ beacon: Beacon; history: Array<Record<string, unknown>> }>(`/api/beacons/${beaconId}/details`);
    setDetail(res);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold text-slate-900">BLE Beacon Management</h1>
            <span className="text-xs font-mono font-semibold text-blue-700">
              {beacons.length} latest {dataMode === 'DEMO' ? 'demo' : 'live'}
            </span>
          </div>
          <p className="text-sm text-slate-500">
            Showing only the latest BLE tags, battery health, signal strength, and asset bindings.
            {refreshing && <span className="ml-2 text-xs text-slate-400">Refreshing…</span>}
          </p>
        </div>
        {canManageBeacons ? (
          <button
            onClick={() => setShowModal(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" /> Register Beacon
          </button>
        ) : (
          <span className="text-xs text-slate-500 bg-slate-100 border border-slate-200 px-2.5 py-1.5 rounded-lg">
            Read-only view ({user?.role_name || 'Viewer'} role)
          </span>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-slate-900">Battery Alert Rules:</span>
          <span className="inline-flex items-center gap-1 rounded-md bg-red-50 border border-red-200 px-2 py-0.5 font-mono font-semibold text-red-800">
            Critical &lt; {thresholds.critical}% ({beacons.filter((b) => getBeaconBatteryBand(b.battery_level, thresholds) === 'Critical').length})
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 font-mono font-semibold text-amber-900">
            Low {thresholds.critical}% to &lt; {thresholds.low}% ({beacons.filter((b) => getBeaconBatteryBand(b.battery_level, thresholds) === 'Low').length})
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 font-mono font-semibold text-emerald-800">
            Normal ≥ {thresholds.low}% ({beacons.filter((b) => getBeaconBatteryBand(b.battery_level, thresholds) === 'Normal').length})
          </span>
        </div>
        {beacons.some((b) => getBeaconBatteryBand(b.battery_level, thresholds) === 'Critical') && (
          <button
            type="button"
            onClick={() => setActivePage('notifications')}
            className="rounded-lg bg-red-700 hover:bg-red-800 text-white px-3 py-1.5 font-semibold"
          >
            View Critical Battery Alerts
          </button>
        )}
      </div>

      {error && beaconBundle && (
        <PageErrorBanner
          title="Unable to refresh BLE beacons"
          message={error}
          onRetry={load}
          retrying={refreshing}
        />
      )}

      {loading && !beaconBundle ? (
        <PageLoadingPanel label={`Loading BLE beacons for ${dataMode} mode...`} />
      ) : error && !beaconBundle ? (
        <PageErrorBanner
          title={`Could not load BLE beacons in ${dataMode} mode`}
          message={error}
          onRetry={load}
          blocking
        />
      ) : (
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        {beacons.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">Confirmed empty: no BLE beacons registered in {dataMode} mode yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Beacon ID</th>
                  <th className="py-2.5 px-3">Assigned Asset</th>
                  <th className="py-2.5 px-3">Device Model</th>
                  <th className="py-2.5 px-3 text-right">Battery</th>
                  <th className="py-2.5 px-3 text-right">Adv Interval</th>
                  <th className="py-2.5 px-3">IMU</th>
                  <th className="py-2.5 px-3">Signal</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Last Seen</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {beacons.map((b) => (
                  <tr key={b.beacon_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">{b.beacon_id}</td>
                    <td className="py-2.5 px-3">
                      {canManageBeacons ? (
                        <select
                          value={b.assigned_asset_id || ''}
                          onChange={(e) => assignBeacon(b.beacon_id, e.target.value)}
                          className="text-xs font-mono border border-slate-200 rounded px-2 py-1 bg-white text-slate-900"
                        >
                          <option value="">Unassigned</option>
                          {assets.map((a) => (
                            <option key={a.asset_id} value={a.asset_id}>{a.asset_id}</option>
                          ))}
                        </select>
                      ) : (
                        <span className="font-mono text-slate-700">{b.assigned_asset_id || 'Unassigned'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-700">{b.device_model}</td>
                    <td className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${b.battery_level !== null && b.battery_level < thresholds.low ? 'text-red-700' : 'text-slate-800'}`}>
                      {b.battery_level !== null ? `${b.battery_level}%` : '—'}
                      {getBeaconBatteryBand(b.battery_level, thresholds) === 'Critical' && (
                        <span className="block text-xs font-sans" title={`Below ${thresholds.critical}%`}>Critical</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600">{b.advertising_interval_ms} ms</td>
                    <td className="py-2.5 px-3 text-slate-700">{b.imu_available ? '3-Axis' : 'None'}</td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={b.signal_status} />
                    </td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={b.status} />
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-500">{formatRelativeAge(b.last_seen_utc)}</td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-1">
                      <button onClick={() => inspectBeacon(b.beacon_id)} className="p-1 text-slate-500 hover:text-blue-700" title="View Telemetry History">
                        <Eye className="w-3.5 h-3.5 inline" />
                      </button>
                      {canManageBeacons && (
                        <>
                          <button onClick={() => updateBeaconStatus(b.beacon_id, 'Maintenance')} className="p-1 text-slate-500 hover:text-amber-700" title="Mark Maintenance">
                            <Wrench className="w-3.5 h-3.5 inline" />
                          </button>
                          <button onClick={() => updateBeaconStatus(b.beacon_id, 'Retired')} className="p-1 text-slate-500 hover:text-red-700" title="Retire Beacon">
                            <Archive className="w-3.5 h-3.5 inline" />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}

      {detail && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-3">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">Beacon Telemetry History: {detail.beacon.beacon_id}</h2>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {detail.beacon.device_model} · {detail.beacon.firmware_supports_adv_config ? 'OTA adv config supported' : 'Hardware read-only adv interval'}
              </div>
            </div>
            <button onClick={() => setDetail(null)} className="p-1 text-slate-400 dark:text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="overflow-x-auto max-h-56">
            <table className="w-full text-left text-xs font-mono tabular-nums">
              <thead>
                <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <th className="py-1.5">Timestamp</th>
                  <th className="py-1.5">Gateway</th>
                  <th className="py-1.5 text-right">RSSI</th>
                  <th className="py-1.5 text-right">Accel (X, Y, Z)</th>
                  <th className="py-1.5 text-right">Battery</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-slate-700 dark:text-slate-300">
                {detail.history.map((h, i) => (
                  <tr key={i}>
                    <td className="py-1.5 text-slate-500 dark:text-slate-400">{formatLocalTime(String(h.ts_utc))}</td>
                    <td className="py-1.5">{String(h.gateway_id)}</td>
                    <td className="py-1.5 text-right">{String(h.rssi_dbm)} dBm</td>
                    <td className="py-1.5 text-right">
                      {h.accel_x !== null ? `${h.accel_x}, ${h.accel_y}, ${h.accel_z}` : '—'}
                    </td>
                    <td className="py-1.5 text-right">{h.battery !== null ? `${h.battery}%` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-black/70 p-4">
          <form onSubmit={handleRegister} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Register BLE Beacon</h3>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Beacon ID *</label>
              <input required value={newId} onChange={(e) => setNewId(e.target.value)} placeholder="BLE-006" className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Device Model</label>
              <input value={newModel} onChange={(e) => setNewModel(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Advertising Interval (ms)</label>
              <input type="number" value={newAdvMs} onChange={(e) => setNewAdvMs(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input type="checkbox" checked={newImu} onChange={(e) => setNewImu(e.target.checked)} />
              <span>3-Axis Accelerometer (IMU) Available</span>
            </label>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg">Register</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
