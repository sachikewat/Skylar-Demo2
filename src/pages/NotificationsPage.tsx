import React, { useEffect, useState, useCallback } from 'react';
import { Check, CheckCheck, Bell, WifiOff, AlertTriangle, Volume2, VolumeX } from 'lucide-react';
import { apiFetch, formatLocalTime } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { AlertItem } from '../types/index.js';

export const NotificationsPage: React.FC = () => {
  const { dataMode, refreshTick, notify, setActivePage, soundEnabled, toggleSound } = useApp();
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

  const isDisconnectAlert = (al: AlertItem) =>
    `${al.alert_type} ${al.title}`.toLowerCase().includes('disconnect') ||
    `${al.alert_type} ${al.title}`.toLowerCase().includes('offline');

  const isMovementAlert = (al: AlertItem) =>
    `${al.alert_type} ${al.title}`.toLowerCase().includes('movement') ||
    `${al.alert_type} ${al.title}`.toLowerCase().includes('anomaly') ||
    `${al.alert_type} ${al.title}`.toLowerCase().includes('return') ||
    `${al.alert_type} ${al.title}`.toLowerCase().includes('detour');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Notifications & Alert Management</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Gateway disconnection and unusual movement alerts with High / Medium / Low severity and trigger conditions ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={toggleSound}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white border border-slate-200 hover:bg-slate-50 rounded-lg text-slate-700"
          >
            {soundEnabled ? <Volume2 className="w-3.5 h-3.5 text-[#C2410C]" /> : <VolumeX className="w-3.5 h-3.5 text-amber-600" />}
            {soundEnabled ? 'Sound On' : 'Sound Muted'}
          </button>
          <button
            type="button"
            onClick={() =>
              notify('warning', 'Sample warehouse alert notification with audio chime.', {
                title: 'Test Alert Notification',
                severity: 'High',
                actionLabel: 'View alerts',
                onAction: () => setActivePage('notifications'),
              })
            }
            className="px-3.5 py-2 text-xs font-medium bg-[#FFF1E6] border border-[#FED7AA] hover:bg-[#FFEDD5] rounded-lg text-[#C2410C]"
          >
            Test Alert Popup
          </button>
          <button
            type="button"
            onClick={() => setActivePage('settings')}
            className="px-3.5 py-2 text-xs font-medium bg-white border border-slate-200 hover:bg-slate-50 rounded-lg text-slate-700"
          >
            Alert Cooldown Settings
          </button>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap gap-3">
        <select
          value={sevFilter}
          onChange={(e) => setSevFilter(e.target.value)}
          className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
        >
          <option value="ALL">All Severities</option>
          <option value="High">High</option>
          <option value="Medium">Medium</option>
          <option value="Low">Low</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
        >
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
            <div className="text-sm font-medium text-slate-700 dark:text-slate-300">
              {alerts.length === 0
                ? 'No notifications generated in this mode.'
                : 'No alerts match the selected filters'}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Gateway disconnections and unusual asset movement alerts appear here with trigger conditions and severity ratings.
            </p>
          </div>
        ) : (
          filtered.map((al) => {
            const gwOffline = isDisconnectAlert(al);
            const unusualMove = isMovementAlert(al);
            return (
              <div key={al.alert_uid} className="p-4 flex flex-wrap items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <div className="space-y-1.5 max-w-2xl">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    {gwOffline ? (
                      <WifiOff className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                    ) : unusualMove ? (
                      <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    ) : null}
                    <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{al.alert_uid}</span>
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">{al.title}</span>
                    <StatusLabel label={al.severity} />
                    <StatusLabel label={al.status} />
                    {al.confidence_category && <StatusLabel label={al.confidence_category} />}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300">{al.message}</p>
                  {al.trigger_condition && (
                    <div className="text-[11px] bg-slate-100 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 px-2.5 py-1 rounded inline-block">
                      <strong>Trigger condition:</strong> {al.trigger_condition}
                    </div>
                  )}
                  <div className="text-[11px] font-mono text-slate-400 dark:text-slate-500">
                    {al.alert_type} · Created {formatLocalTime(al.created_at_utc)}
                    {al.gateway_id ? ` · Gateway ${al.gateway_id}` : ''}
                    {al.asset_id ? ` · Asset ${al.asset_id}` : ''}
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
            );
          })
        )}
      </div>
    </div>
  );
};
