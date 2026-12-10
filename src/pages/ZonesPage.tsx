import React, { useEffect, useState, useCallback } from 'react';
import { Plus, Edit2, Trash2, Info } from 'lucide-react';
import { apiFetch, formatDuration } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel, StatusLabel } from '../components/StatusBadge.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import type { Gateway, Zone } from '../types/index.js';

export const ZonesPage: React.FC = () => {
  const { dataMode, refreshTick, notify, confirmAction, user } = useApp();
  const canManageZones = hasPermission(user, 'write:zones');
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<Zone | null>(null);

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [zoneType, setZoneType] = useState<Zone['zone_type']>('Other');
  const [expDwell, setExpDwell] = useState(180);
  const [maxDwell, setMaxDwell] = useState(360);
  const [selectedGws, setSelectedGws] = useState<string[]>([]);

  const fetchZonesAndGateways = useCallback(async (mode: 'LIVE' | 'DEMO') => {
    const [zRes, gRes] = await Promise.all([
      apiFetch<{ zones: Zone[] }>('/api/zones', { modeOverride: mode }),
      apiFetch<{ gateways: Gateway[] }>('/api/gateways', { modeOverride: mode }),
    ]);
    return {
      zones: Array.isArray(zRes?.zones) ? zRes.zones : [],
      gateways: Array.isArray(gRes?.gateways) ? gRes.gateways : [],
    };
  }, []);

  const { data: zoneBundle, loading, refreshing, error, reload: load } = useModeData(fetchZonesAndGateways, {
    dataMode,
    refreshTick,
  });

  const zones = zoneBundle?.zones ?? [];
  const gateways = zoneBundle?.gateways ?? [];

  const openCreate = () => {
    setEditing(null);
    setCode(`ZONE-0${zones.length + 1}`);
    setName('');
    setDesc('');
    setZoneType('Other');
    setExpDwell(180);
    setMaxDwell(360);
    setSelectedGws([]);
    setShowModal(true);
  };

  const openEdit = (z: Zone) => {
    setEditing(z);
    setCode(z.zone_code);
    setName(z.name);
    setDesc(z.description);
    setZoneType(z.zone_type);
    setExpDwell(z.expected_dwell_sec);
    setMaxDwell(z.max_dwell_sec);
    setSelectedGws(z.gateways || []);
    setShowModal(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editing) {
        await apiFetch(`/api/zones/${editing.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name,
            description: desc,
            zone_type: zoneType,
            expected_dwell_sec: expDwell,
            max_dwell_sec: maxDwell,
            gateway_ids: selectedGws,
          }),
        });
        notify('success', `Updated zone ${name}`);
      } else {
        await apiFetch('/api/zones', {
          method: 'POST',
          body: JSON.stringify({
            zone_code: code,
            name,
            description: desc,
            zone_type: zoneType,
            expected_dwell_sec: expDwell,
            max_dwell_sec: maxDwell,
          }),
        });
        notify('success', `Created zone ${name}`);
      }
      setShowModal(false);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save zone');
    }
  };

  const handleDelete = (z: Zone) => {
    confirmAction({
      title: `Delete Zone ${z.name}?`,
      message: `Removing ${z.zone_code} (${z.name}) will unassign associated gateways in ${dataMode} mode.`,
      confirmLabel: 'Delete Zone',
      variant: 'danger',
      onConfirm: async () => {
        await apiFetch(`/api/zones/${z.id}`, { method: 'DELETE' });
        notify('success', `Deleted zone ${z.name}`);
        load();
      },
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Zone Management</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Configure warehouse zones, dwell SLA rules, gateway associations, and floor schematic labels ({dataMode} DATA).
          </p>
        </div>
        {canManageZones && (
          <button
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" /> Add Zone
          </button>
        )}
      </div>

      {error && zoneBundle && (
        <PageErrorBanner title="Unable to refresh zones" message={error} onRetry={load} retrying={refreshing} />
      )}

      {loading && !zoneBundle ? (
        <PageLoadingPanel label={`Loading warehouse zones for ${dataMode} mode...`} />
      ) : error && !zoneBundle ? (
        <PageErrorBanner title={`Could not load zones in ${dataMode} mode`} message={error} onRetry={load} blocking />
      ) : (
      <>
      <div className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-center gap-2.5 text-xs text-slate-600">
        <Info className="w-4 h-4 text-blue-600 shrink-0" />
        <span>
          Schematic layout blocks label logical warehouse areas for operators. Layout placement does not imply calibrated RF/BLE propagation boundaries.
        </span>
      </div>

      {/* Zones Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {zones.map((z) => (
          <div key={z.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs flex flex-col justify-between space-y-4">
            <div>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-mono text-blue-700 dark:text-blue-400 font-semibold">{z.zone_code}</div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{z.name}</h2>
                </div>
                <StatusLabel label={z.status} />
              </div>
              <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-400">{z.description || 'No description'}</p>

              <div className="mt-4 grid grid-cols-2 gap-2 text-xs bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg">
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Current Occupancy</div>
                  <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100 text-sm">{z.asset_count ?? 0} assets</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Gateways</div>
                  <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">{z.gateways?.join(', ') || 'None'}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Expected Dwell</div>
                  <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200">{formatDuration(z.expected_dwell_sec)}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Max Dwell Rule</div>
                  <div className="font-mono tabular-nums text-slate-800 dark:text-slate-200">{formatDuration(z.max_dwell_sec)}</div>
                </div>
              </div>
            </div>

            {canManageZones && (
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button onClick={() => openEdit(z)} className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-lg">
                  <Edit2 className="w-3.5 h-3.5" /> Configure
                </button>
                <button onClick={() => handleDelete(z)} className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 rounded-lg">
                  <Trash2 className="w-3.5 h-3.5" /> Delete
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      </>
      )}

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-black/70 p-4">
          <form onSubmit={handleSave} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{editing ? `Configure ${editing.name}` : 'Create Warehouse Zone'}</h3>
            {!editing && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Zone Code *</label>
                <input required value={code} onChange={(e) => setCode(e.target.value)} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Zone Name *</label>
              <input required value={name} onChange={(e) => setName(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Description</label>
              <input value={desc} onChange={(e) => setDesc(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Expected Dwell (sec)</label>
                <input type="number" required value={expDwell} onChange={(e) => setExpDwell(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Max Dwell (sec)</label>
                <input type="number" required value={maxDwell} onChange={(e) => setMaxDwell(Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
              </div>
            </div>
            {editing && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Assigned BLE Gateways</label>
                <div className="space-y-1.5 max-h-32 overflow-y-auto border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 rounded-lg p-2.5">
                  {gateways.map((g) => (
                    <label key={g.gateway_id} className="flex items-center gap-2 text-xs font-mono text-slate-800 dark:text-slate-200">
                      <input
                        type="checkbox"
                        checked={selectedGws.includes(g.gateway_id)}
                        onChange={(e) => {
                          setSelectedGws((prev) =>
                            e.target.checked ? [...prev, g.gateway_id] : prev.filter((x) => x !== g.gateway_id)
                          );
                        }}
                      />
                      <span>{g.gateway_id} ({g.name})</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg">Save Zone</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
