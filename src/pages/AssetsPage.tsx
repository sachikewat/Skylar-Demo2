import React, { useEffect, useState, useCallback } from 'react';
import { Plus, Download, Search, Eye, Edit2, Trash2, ArrowLeft, Upload, X } from 'lucide-react';
import { apiFetch, exportRowsToCsv, formatDuration, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { Asset, Beacon } from '../types/index.js';

const SAMPLE_ASN_CSV = `asn_number,asset_id,asset_name,asset_type,beacon_id,expected_zone,workflow_name
ASN-2026-001,CART-101,Receiving Cart 101,Material Cart,AC233FA10001,Receiving,Standard Fulfillment Flow
ASN-2026-002,TOTE-102,Cold Storage Tote 102,Storage Tote,AC233FA10002,Storage,Standard Fulfillment Flow`;

export const AssetsPage: React.FC = () => {
  const { dataMode, refreshTick, selectedAssetId, setSelectedAssetId, notify, confirmAction, triggerRefresh } = useApp();
  const [assets, setAssets] = useState<Asset[]>([]);
  const [beacons, setBeacons] = useState<Beacon[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [importCsv, setImportCsv] = useState(SAMPLE_ASN_CSV);
  const [importing, setImporting] = useState(false);
  const [editingAsset, setEditingAsset] = useState<Asset | null>(null);
  const [detailData, setDetailData] = useState<Record<string, unknown> | null>(null);

  const [formId, setFormId] = useState('');
  const [formName, setFormName] = useState('');
  const [formType, setFormType] = useState<Asset['asset_type']>('Material Cart');
  const [formBeacon, setFormBeacon] = useState('');

  const load = useCallback(async () => {
    try {
      const [aRes, bRes] = await Promise.all([
        apiFetch<{ assets: Asset[] }>('/api/assets'),
        apiFetch<{ beacons: Beacon[] }>('/api/beacons'),
      ]);
      setAssets(Array.isArray(aRes?.assets) ? aRes.assets : []);
      setBeacons(Array.isArray(bRes?.beacons) ? bRes.beacons : []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load assets');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [dataMode, load]);

  useEffect(() => {
    if (refreshTick > 0) load();
  }, [refreshTick, load]);

  useEffect(() => {
    if (selectedAssetId) {
      apiFetch<Record<string, unknown>>(`/api/assets/${selectedAssetId}`)
        .then(setDetailData)
        .catch(() => {});
    } else {
      setDetailData(null);
    }
  }, [selectedAssetId, refreshTick]);

  const openCreate = () => {
    setEditingAsset(null);
    setFormId('');
    setFormName('');
    setFormType('Material Cart');
    setFormBeacon('');
    setShowModal(true);
  };

  const openEdit = (a: Asset) => {
    setEditingAsset(a);
    setFormId(a.asset_id);
    setFormName(a.name);
    setFormType(a.asset_type);
    setFormBeacon(a.beacon_id || '');
    setShowModal(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editingAsset) {
        await apiFetch(`/api/assets/${editingAsset.asset_id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: formName,
            asset_type: formType,
            beacon_id: formBeacon || null,
          }),
        });
        notify('success', `Updated asset ${editingAsset.asset_id}`);
      } else {
        await apiFetch('/api/assets', {
          method: 'POST',
          body: JSON.stringify({
            asset_id: formId,
            name: formName,
            asset_type: formType,
            beacon_id: formBeacon || null,
          }),
        });
        notify('success', `Registered asset ${formId}`);
      }
      setShowModal(false);
      load();
      triggerRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save asset');
    }
  };

  const handleWmsImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setImporting(true);
    try {
      const trimmed = importCsv.trim();
      const isJson = trimmed.startsWith('[') || trimmed.startsWith('{');
      const body = isJson
        ? { format: 'JSON', records: JSON.parse(trimmed) }
        : { format: 'CSV', csv: trimmed };
      const res = await apiFetch<{ imported: number }>('/api/wms/import', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      notify('success', `Imported ${res.imported} WMS/ASN asset records`);
      setShowImportModal(false);
      load();
      triggerRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'WMS/ASN import failed');
    } finally {
      setImporting(false);
    }
  };

  const handleDelete = (a: Asset) => {
    confirmAction({
      title: `Delete Asset ${a.asset_id}?`,
      message: `This removes ${a.name} (${a.asset_id}) from the ${dataMode} registry.`,
      confirmLabel: 'Delete Asset',
      variant: 'danger',
      onConfirm: async () => {
        try {
          await apiFetch(`/api/assets/${a.asset_id}`, { method: 'DELETE' });
          notify('success', `Deleted ${a.asset_id}`);
          load();
        } catch (err) {
          notify('error', err instanceof Error ? err.message : 'Delete failed');
        }
      },
    });
  };

  if (selectedAssetId && detailData) {
    const asset = detailData.asset as Asset & { expected_sequence?: string[] };
    const movements = (detailData.movements as Array<Record<string, unknown>>) || [];
    const anomalies = (detailData.anomalies as Array<Record<string, unknown>>) || [];
    const recentRssi = (detailData.recentRssi as Array<Record<string, unknown>>) || [];
    return (
      <div className="space-y-5">
        <button
          onClick={() => setSelectedAssetId(null)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Asset Registry
        </button>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-xs flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-xs font-mono text-blue-700 dark:text-blue-400 font-semibold">{asset.asset_id}</div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">{asset.name}</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {asset.asset_type} · Beacon {asset.beacon_id || 'Unassigned'} · Workflow {asset.workflow_name || 'Standard'}
            </p>
          </div>
          <div className="flex items-center gap-6">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Current Zone</div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{asset.current_zone_name || 'Unobserved'}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Confidence</div>
              <StatusLabel label={asset.confidence_category || 'Needs Check'} />
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Zone Dwell</div>
              <div className="text-sm font-mono font-semibold text-slate-900 dark:text-slate-100">{formatDuration(asset.dwell_sec)}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Status</div>
              <StatusLabel label={asset.anomaly_status} />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-3">Movement &amp; Workflow History</h2>
            {movements.length === 0 ? (
              <div className="text-xs text-slate-400 dark:text-slate-500 py-6">No transitions recorded yet.</div>
            ) : (
              <table className="w-full text-xs text-left">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-2">Timestamp</th>
                    <th className="py-2">Transition</th>
                    <th className="py-2 text-right">Prev Dwell</th>
                    <th className="py-2 text-right">Expected</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {movements.map((m) => (
                    <tr key={String(m.id)}>
                      <td className="py-2 font-mono text-slate-500 dark:text-slate-400">{formatLocalTime(String(m.transition_ts_utc))}</td>
                      <td className="py-2 text-slate-800 dark:text-slate-200">
                        {String(m.from_zone_name || 'Start')} → {String(m.to_zone_name || 'Unknown')}
                      </td>
                      <td className="py-2 text-right font-mono">{formatDuration(Number(m.dwell_in_prev_sec))}</td>
                      <td className="py-2 text-right">
                        <StatusLabel label={m.is_expected ? 'Normal' : 'Anomaly'} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-3">Anomaly History</h2>
            {anomalies.length === 0 ? (
              <div className="text-xs text-slate-400 dark:text-slate-500 py-6">No anomalies detected for this asset.</div>
            ) : (
              <div className="space-y-3">
                {anomalies.map((an) => (
                  <div key={String(an.anomaly_uid)} className="p-3 border border-slate-200 dark:border-slate-800 rounded-lg text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{String(an.anomaly_type)}</span>
                      <StatusLabel label={String(an.severity)} />
                    </div>
                    <p className="text-slate-600 dark:text-slate-300 mt-1">{String(an.explanation)}</p>
                    <div className="mt-1 font-mono text-[11px] text-slate-400 dark:text-slate-500">
                      Score: {String(an.anomaly_score)} · {formatLocalTime(String(an.detection_ts_utc))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-3">
            BLE Telemetry History ({recentRssi.length} recent observations)
          </h2>
          {recentRssi.length === 0 ? (
            <div className="text-xs text-slate-400 dark:text-slate-500 py-4">
              No BLE telemetry samples recorded for beacon {asset.beacon_id || 'Unassigned'} yet.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-64">
              <table className="w-full text-xs text-left font-mono tabular-nums">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-3">Timestamp (UTC)</th>
                    <th className="py-2 pr-3">Gateway</th>
                    <th className="py-2 pr-3 text-right">RSSI</th>
                    <th className="py-2 pr-3 text-right">Battery</th>
                    <th className="py-2 pr-3 text-right">Temp</th>
                    <th className="py-2">Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {recentRssi.map((r, i) => (
                    <tr key={i}>
                      <td className="py-1.5 pr-3 text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatLocalTime(String(r.ts_utc))}
                      </td>
                      <td className="py-1.5 pr-3 text-slate-800 dark:text-slate-200">{String(r.gateway_id)}</td>
                      <td className="py-1.5 pr-3 text-right font-semibold text-slate-900 dark:text-slate-100">{String(r.rssi_dbm)} dBm</td>
                      <td className="py-1.5 pr-3 text-right text-slate-600 dark:text-slate-400">
                        {r.battery !== null && r.battery !== undefined ? `${r.battery}%` : '—'}
                      </td>
                      <td className="py-1.5 pr-3 text-right text-slate-600 dark:text-slate-400">
                        {r.temp_c !== null && r.temp_c !== undefined ? `${r.temp_c}°C` : '—'}
                      </td>
                      <td className="py-1.5 text-slate-500 dark:text-slate-400">{String(r.source_endpoint || 'ingest')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  }

  const filtered = assets.filter((a) =>
    `${a.asset_id} ${a.name} ${a.asset_type} ${a.beacon_id || ''} ${a.current_zone_name || ''}`
      .toLowerCase()
      .includes(search.toLowerCase())
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Asset Management</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Register warehouse carts and totes, import WMS/ASN manifests, and inspect confidence levels ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => exportRowsToCsv(`assets_${dataMode.toLowerCase()}.csv`, filtered as unknown as Array<Record<string, unknown>>)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
          >
            <Download className="w-3.5 h-3.5" /> Export CSV
          </button>
          <button
            onClick={() => setShowImportModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
          >
            <Upload className="w-3.5 h-3.5" /> Import WMS / ASN
          </button>
          <button
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" /> Add Asset
          </button>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="relative max-w-xs w-full">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search assets, beacons, zones..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg"
            />
          </div>
          <span className="text-xs font-mono text-slate-500 dark:text-slate-400">{filtered.length} registered assets</span>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">Loading asset registry...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <div className="text-sm font-medium text-slate-700 dark:text-slate-300">No assets registered in {dataMode} mode</div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Add a cart or tote manually or import a WMS/ASN manifest to bind BLE beacons.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Asset ID</th>
                  <th className="py-2.5 px-3">Asset Name</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Beacon ID</th>
                  <th className="py-2.5 px-3">Current Zone</th>
                  <th className="py-2.5 px-3">Confidence</th>
                  <th className="py-2.5 px-3">Workflow Status</th>
                  <th className="py-2.5 px-3 text-right">Battery</th>
                  <th className="py-2.5 px-3">Last Seen</th>
                  <th className="py-2.5 px-3">Anomaly Status</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {filtered.map((a) => (
                  <tr key={a.asset_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-semibold text-blue-700 dark:text-blue-400">{a.asset_id}</td>
                    <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-slate-100">{a.name}</td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{a.asset_type}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-700 dark:text-slate-300">{a.beacon_id || 'Unassigned'}</td>
                    <td className="py-2.5 px-3 text-slate-800 dark:text-slate-200">{a.current_zone_name || 'Unobserved'}</td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={a.confidence_category || 'Needs Check'} />
                    </td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={a.workflow_status} />
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                      {a.battery_level !== null ? `${a.battery_level}%` : '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-500 dark:text-slate-400">{formatRelativeAge(a.last_seen_utc)}</td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={a.anomaly_status} />
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <button
                        onClick={() => setSelectedAssetId(a.asset_id)}
                        className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-blue-700 dark:hover:text-blue-400 rounded"
                        title="View Asset Details"
                      >
                        <Eye className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => openEdit(a)}
                        className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 rounded"
                        title="Edit Asset"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleDelete(a)}
                        className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-red-700 dark:hover:text-red-400 rounded"
                        title="Delete Asset"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* WMS / ASN Import Modal */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <form
            onSubmit={handleWmsImport}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-xl w-full p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Import WMS / ASN Asset Manifest ({dataMode})
              </h3>
              <button type="button" onClick={() => setShowImportModal(false)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Paste CSV (with header <code className="font-mono">asn_number,asset_id,asset_name,asset_type,beacon_id,expected_zone</code>) or a JSON array of records.
            </p>
            <textarea
              rows={7}
              value={importCsv}
              onChange={(e) => setImportCsv(e.target.value)}
              className="w-full text-xs font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg p-3"
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => setImportCsv(SAMPLE_ASN_CSV)}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline"
              >
                Load Sample CSV Template
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowImportModal(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={importing}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg"
                >
                  {importing ? 'Importing...' : 'Import Manifest'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <form onSubmit={handleSave} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {editingAsset ? `Edit Asset ${editingAsset.asset_id}` : 'Register Mobile Asset'}
            </h3>
            {!editingAsset && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset ID *</label>
                <input
                  required
                  placeholder="e.g., CART-004"
                  value={formId}
                  onChange={(e) => setFormId(e.target.value)}
                  className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset Name *</label>
              <input
                required
                placeholder="e.g., Material Cart D"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                className="w-full text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Asset Type *</label>
              <select
                value={formType}
                onChange={(e) => setFormType(e.target.value as Asset['asset_type'])}
                className="w-full text-sm border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2"
              >
                <option value="Material Cart">Material Cart</option>
                <option value="Storage Tote">Storage Tote</option>
                <option value="Pallet Jack">Pallet Jack</option>
                <option value="Reusable Container">Reusable Container</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Assigned BLE Beacon (Unique)</label>
              <select
                value={formBeacon}
                onChange={(e) => setFormBeacon(e.target.value)}
                className="w-full text-sm font-mono border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2"
              >
                <option value="">-- Unassigned --</option>
                {beacons.map((b) => (
                  <option key={b.beacon_id} value={b.beacon_id}>
                    {b.beacon_id} {b.assigned_asset_id && b.assigned_asset_id !== editingAsset?.asset_id ? `(in use by ${b.assigned_asset_id})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 rounded-lg">
                Cancel
              </button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg">
                Save Asset
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
