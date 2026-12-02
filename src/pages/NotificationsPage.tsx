import React, { useEffect, useState, useCallback } from 'react';
import { Check, CheckCheck, Bell } from 'lucide-react';
import { apiFetch, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { AlertItem } from '../types/index.js';

export const NotificationsPage: React.FC = () => {
  const { dataMode, refreshTick, notify, setActivePage } = useApp();
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [sevFilter, setSevFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');

  const load = useCallback(async () => {
    const res = await apiFetch<{ alerts: AlertItem[] }>('/api/alerts');
    setAlerts(res.alerts);
  }, []);

  useEffect(() => {
    load().catch(() => {});
  }, [dataMode, refreshTick, load]);

  const handleAction = async (alertUid: string, action: 'acknowledge' | 'resolve') => {
    try {
      await apiFetch(`/api/alerts/${alertUid}/action`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      notify('success', `Alert ${alertUid} ${action}d`);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Alert update failed');
    }
  };

  const filtered = alerts.filter((a) => {
    if (sevFilter !== 'ALL' && a.severity !== sevFilter) return false;
    if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Notifications & Alert Management</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Grouped operational alerts with configurable cooldown anti-flooding and operator acknowledgment ({dataMode} DATA).
          </p>
        </div>
        <button
          onClick={() => setActivePage('settings')}
          className="px-3.5 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg text-slate-700 dark:text-slate-200"
        >
          Alert Cooldown Settings
        </button>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap gap-3">
        <select value={sevFilter} onChange={(e) => setSevFilter(e.target.value)} className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
          <option value="ALL">All Severities</option>
          <option value="Critical">Critical</option>
          <option value="High">High</option>
          <option value="Medium">Medium</option>
          <option value="Low">Low</option>
        </select>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
          <option value="ALL">All Statuses</option>
          <option value="Active">Active</option>
          <option value="Acknowledged">Acknowledged</option>
          <option value="Resolved">Resolved</option>
        </select>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs divide-y divide-slate-100 dark:divide-slate-800/80">
        {filtered.length === 0 ? (
          <div className="p-12 text-center space-y-2">
            <Bell className="w-7 h-7 text-slate-300 dark:text-slate-600 mx-auto" />
            <div className="text-sm font-medium text-slate-700 dark:text-slate-300">No alerts match the selected filters</div>
          </div>
        ) : (
          filtered.map((al) => (
            <div key={al.alert_uid} className="p-4 flex flex-wrap items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/40">
              <div className="space-y-1 max-w-2xl">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{al.alert_uid}</span>
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">{al.title}</span>
                  <StatusLabel label={al.severity} />
                  <StatusLabel label={al.status} />
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300">{al.message}</p>
                <div className="text-[11px] font-mono text-slate-400 dark:text-slate-500">
                  {al.alert_type} · Created {formatLocalTime(al.created_at_utc)}
                  {al.acknowledged_by ? ` · Ack by ${al.acknowledged_by}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {al.status === 'Active' && (
                  <button
                    onClick={() => handleAction(al.alert_uid, 'acknowledge')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 rounded-lg"
                  >
                    <Check className="w-3.5 h-3.5" /> Acknowledge
                  </button>
                )}
                {al.status !== 'Resolved' && (
                  <button
                    onClick={() => handleAction(al.alert_uid, 'resolve')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white hover:bg-emerald-700 rounded-lg"
                  >
                    <CheckCheck className="w-3.5 h-3.5" /> Resolve
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
