import { useState } from 'react';
import { useApp } from '../context/AppContext.js';
import { apiFetch } from '../lib/api.js';
import { isAdminUser } from '../lib/permissions.js';

const labels: Record<string, string> = {
  raw_ble_observations: 'Raw BLE observations', normalized_events: 'Normalized events',
  movement_history: 'Movement records', audit_logs: 'Audit entries', anomalies: 'Resolved or dismissed anomalies',
};

export function HistoricalCleanup() {
  const { user, dataMode, notify, confirmAction, triggerRefresh } = useApp();
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false);
  if (!isAdminUser(user)) return null;

  const request = (confirm: boolean, cutoff?: string) =>
    apiFetch<{ counts: Record<string, number>; cutoff: string }>('/api/settings/retention', {
      method: 'POST', modeOverride: dataMode, body: JSON.stringify({ days, mode: dataMode, confirm, cutoff }),
    });

  const preview = async () => {
    setBusy(true);
    try {
      const { counts, cutoff } = await request(false);
      const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
      if (!total) {
        notify('info', `No ${dataMode} history is older than ${days} day(s).`);
        return;
      }
      confirmAction({
        title: `Delete ${dataMode} history?`,
        message: `Permanently delete records older than ${new Date(cutoff).toLocaleString()}. ${Object.entries(counts)
          .filter(([, count]) => count > 0).map(([key, count]) => `${labels[key]}: ${count}`).join(' · ')}.`,
        confirmLabel: 'Delete old data',
        variant: 'danger',
        onConfirm: async () => {
          setBusy(true);
          try {
            const result = await request(true, cutoff);
            const deleted = Object.values(result.counts).reduce((sum, count) => sum + count, 0);
            triggerRefresh();
            notify('success', `Deleted ${deleted} old ${dataMode} record(s).`);
          } catch (error) {
            notify('error', error instanceof Error ? error.message : 'History could not be deleted.');
          } finally {
            setBusy(false);
          }
        },
      });
    } catch (error) {
      notify('error', error instanceof Error ? error.message : 'Could not preview old data.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="app-panel space-y-3 p-6">
      <h2 className="text-base font-semibold">Historical Data Cleanup</h2>
      <p className="text-sm text-slate-600">Administrator only. Preview old telemetry, movements, audit entries and closed anomalies in {dataMode} mode before deleting.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-xs font-medium">Delete data older than
          <select className="rounded-lg border border-slate-300 bg-white px-3 py-2" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 7, 14, 30, 60, 90].map((day) => <option key={day} value={day}>{day} {day === 1 ? 'day' : 'days'}</option>)}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={preview} className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 disabled:opacity-60">
          {busy ? 'Working…' : 'Preview old data'}
        </button>
      </div>
    </section>
  );
}
