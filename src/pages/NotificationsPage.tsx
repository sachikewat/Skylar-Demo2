import React, { useState } from 'react';
import { Check, CheckCheck, Bell, WifiOff, AlertTriangle, Volume2, VolumeX } from 'lucide-react';
import { apiFetch, formatLocalTime } from '../lib/api.js';
import { useModeData } from '../lib/useModeData.js';
import { hasPermission } from '../lib/permissions.js';
import { useApp } from '../context/AppContext.js';
import {
  ConfidenceBadge,
  PageErrorBanner,
  PageLoadingPanel,
  SeverityBadge,
  StatusLabel,
} from '../components/StatusBadge.js';
import type { AlertItem } from '../types/index.js';

export const NotificationsPage: React.FC = () => {
  const { dataMode, refreshTick, notify, setActivePage, soundEnabled, toggleSound, user, triggerRefresh } = useApp();
  const [sevFilter, setSevFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');

  const canActionAlerts = hasPermission(user, 'write:anomalies');
  const canEditSettings = hasPermission(user, 'write:settings');

  const { data, loading, error, reload } = useModeData<{ alerts: AlertItem[] }>(
    dataMode,
    refreshTick,
    (mode) => apiFetch<{ alerts: AlertItem[] }>('/api/alerts?includeStatus=false', { modeOverride: mode })
  );

  const alerts = data?.alerts || [];

  const handleAction = async (alertUid: string, action: 'acknowledge' | 'resolve') => {
    try {
      await apiFetch(`/api/alerts/${alertUid}/action`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      notify('success', `Alert ${alertUid} ${action}d`);
      triggerRefresh();
      await reload();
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
          <h1 className="text-xl font-bold text-slate-900">Notifications &amp; Alert Management</h1>
          <p className="text-sm text-slate-600">
            Gateway disconnection and unusual movement alerts with High / Medium / Low severity and trigger conditions ({dataMode === 'DEMO' ? 'SIMULATED DATA' : 'LIVE DATA'}).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={toggleSound}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white border border-slate-300 hover:bg-slate-50 rounded-lg text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
          >
            {soundEnabled ? (
              <Volume2 className="w-3.5 h-3.5 text-[#C2410C]" aria-hidden="true" />
            ) : (
              <VolumeX className="w-3.5 h-3.5 text-amber-700" aria-hidden="true" />
            )}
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
            className="px-3.5 py-2 text-xs font-semibold bg-[#FFF1E6] border border-[#FED7AA] hover:bg-[#FFEDD5] rounded-lg text-[#9A3412] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
          >
            Test Alert Popup
          </button>
          {canEditSettings && (
            <button
              type="button"
              onClick={() => setActivePage('settings')}
              className="px-3.5 py-2 text-xs font-medium bg-white border border-slate-300 hover:bg-slate-50 rounded-lg text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
            >
              Alert Cooldown Settings
            </button>
          )}
        </div>
      </div>

      {error && data && <PageErrorBanner message={error} onRetry={() => void reload()} />}

      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap gap-3">
        <select
          aria-label="Filter alerts by severity"
          value={sevFilter}
          onChange={(e) => setSevFilter(e.target.value)}
          className="text-sm border border-slate-300 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
        >
          <option value="ALL">All Severities</option>
          <option value="High">High</option>
          <option value="Medium">Medium</option>
          <option value="Low">Low</option>
        </select>
        <select
          aria-label="Filter alerts by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm border border-slate-300 rounded-lg px-3 py-1.5 bg-white text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
        >
          <option value="ALL">All Statuses</option>
          <option value="Active">Active</option>
          <option value="Acknowledged">Acknowledged</option>
          <option value="Resolved">Resolved</option>
        </select>
      </div>

      {loading && !data ? (
        <PageLoadingPanel label={`Loading ${dataMode === 'DEMO' ? 'simulated' : 'live'} alerts...`} />
      ) : error && !data ? (
        <PageErrorBanner message={error} onRetry={() => void reload()} blocking />
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl shadow-xs divide-y divide-slate-200">
          {filtered.length === 0 ? (
            <div className="p-12 text-center space-y-2">
              <Bell className="w-7 h-7 text-slate-500 mx-auto" aria-hidden="true" />
              <div className="text-sm font-medium text-slate-800">
                {alerts.length === 0
                  ? `No notifications generated in ${dataMode === 'DEMO' ? 'Demo (Simulated)' : 'Live'} mode.`
                  : 'No alerts match the selected filters'}
              </div>
              <p className="text-xs text-slate-600">
                Gateway disconnections and unusual asset movement alerts appear here with trigger conditions and severity ratings.
              </p>
            </div>
          ) : (
            filtered.map((al) => {
              const gwOffline = isDisconnectAlert(al);
              const unusualMove = isMovementAlert(al);
              return (
                <div key={al.alert_uid} className="p-4 flex flex-wrap items-center justify-between gap-4 hover:bg-slate-50">
                  <div className="space-y-1.5 max-w-2xl">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      {gwOffline ? (
                        <WifiOff className="w-4 h-4 text-red-700 shrink-0" aria-hidden="true" />
                      ) : unusualMove ? (
                        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
                      ) : null}
                      <span className="font-mono text-xs text-slate-600">{al.alert_uid}</span>
                      <span className="text-sm font-semibold text-slate-900">{al.title}</span>
                      <SeverityBadge severity={al.severity} compact />
                      <StatusLabel label={al.status} />
                      {al.confidence_category && (
                        <ConfidenceBadge category={al.confidence_category} compact />
                      )}
                    </div>
                    <p className="text-xs text-slate-700">{al.message}</p>
                    {al.trigger_condition && (
                      <div className="text-[11px] bg-slate-100 text-slate-800 px-2.5 py-1 rounded inline-block">
                        <strong>Trigger condition:</strong> {al.trigger_condition}
                      </div>
                    )}
                    <div className="text-[11px] font-mono text-slate-600">
                      {al.alert_type} · Created {formatLocalTime(al.created_at_utc)}
                      {al.gateway_id ? ` · Gateway ${al.gateway_id}` : ''}
                      {al.asset_id ? ` · Asset ${al.asset_id}` : ''}
                      {al.acknowledged_by ? ` · Ack by ${al.acknowledged_by}` : ''}
                    </div>
                  </div>
                  {canActionAlerts && (
                    <div className="flex items-center gap-2">
                      {al.status === 'Active' && (
                        <button
                          type="button"
                          onClick={() => void handleAction(al.alert_uid, 'acknowledge')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
                        >
                          <Check className="w-3.5 h-3.5" aria-hidden="true" /> Acknowledge
                        </button>
                      )}
                      {al.status !== 'Resolved' && (
                        <button
                          type="button"
                          onClick={() => void handleAction(al.alert_uid, 'resolve')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-emerald-700 text-white hover:bg-emerald-800 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C2410C]"
                        >
                          <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" /> Resolve
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
