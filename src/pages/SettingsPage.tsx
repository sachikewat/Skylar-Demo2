import React, { useEffect, useState, useCallback } from 'react';
import { Save, UserPlus, Sun, Moon } from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type { ModelVersion, Role, User } from '../types/index.js';

export const SettingsPage: React.FC = () => {
  const { notify, theme, setTheme } = useApp();
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [models, setModels] = useState<ModelVersion[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [tab, setTab] = useState<'general' | 'data' | 'ai' | 'users'>('general');

  // New user form
  const [showAddUser, setShowAddUser] = useState(false);
  const [uName, setUName] = useState('');
  const [uEmail, setUEmail] = useState('');
  const [uFull, setUFull] = useState('');
  const [uPass, setUPass] = useState('');
  const [uRole, setURole] = useState('3');

  const load = useCallback(async () => {
    const [sRes, uRes] = await Promise.all([
      apiFetch<{ settings: Record<string, unknown>; models: ModelVersion[] }>('/api/settings'),
      apiFetch<{ users: User[]; roles: Role[] }>('/api/users'),
    ]);
    setSettings(sRes.settings);
    setModels(sRes.models);
    setUsers(uRes.users);
    setRoles(uRes.roles);
  }, []);

  useEffect(() => {
    load().catch(() => {});
  }, [load]);

  const updateField = (key: string, val: unknown) => {
    setSettings((prev) => ({ ...prev, [key]: val }));
  };

  const handleSaveSettings = async () => {
    try {
      await apiFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      });
      notify('success', 'System settings saved');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save settings (Admin permission required)');
    }
  };

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: uName,
          email: uEmail,
          full_name: uFull,
          password: uPass,
          role_id: Number(uRole),
        }),
      });
      notify('success', `User @${uName} created`);
      setShowAddUser(false);
      setUName('');
      setUEmail('');
      setUFull('');
      setUPass('');
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to create user');
    }
  };

  const toggleUserActive = async (u: User) => {
    try {
      await apiFetch(`/api/users/${u.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_active: !u.is_active }),
      });
      notify('info', `Updated ${u.username} status`);
      load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Update failed');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Settings & Administration</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Configure appearance, warehouse metadata, telemetry deduplication & stale thresholds, AI model parameters, and RBAC users.
          </p>
        </div>
        {tab !== 'users' && (
          <button
            onClick={handleSaveSettings}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
          >
            <Save className="w-3.5 h-3.5" /> Save Settings
          </button>
        )}
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 p-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl w-fit">
        {([
          ['general', 'General & Warehouse'],
          ['data', 'Data & Alerts'],
          ['ai', 'AI Models & Thresholds'],
          ['users', 'Users & RBAC Roles'],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-lg ${
              tab === id ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'general' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-xs grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="md:col-span-2 pb-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Interface Theme</div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Switch between Dark Industrial Slate (control-room default) and Light Crisp Daylight.
              </div>
            </div>
            <div className="flex items-center gap-1.5 p-1 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg">
              <button
                type="button"
                onClick={() => setTheme('dark')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  theme === 'dark'
                    ? 'bg-slate-950 text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Moon className="w-3.5 h-3.5" /> Dark (Industrial Slate)
              </button>
              <button
                type="button"
                onClick={() => setTheme('light')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  theme === 'light'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Sun className="w-3.5 h-3.5" /> Light (Crisp Daylight)
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Application Name</label>
            <input value={String(settings['general.appName'] || '')} onChange={(e) => updateField('general.appName', e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Warehouse / Facility Name</label>
            <input value={String(settings['warehouse.name'] || '')} onChange={(e) => updateField('warehouse.name', e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Floor Zone Dimensions / Location</label>
            <input value={String(settings['warehouse.location'] || '')} onChange={(e) => updateField('warehouse.location', e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Internal Storage Timezone</label>
            <input value={String(settings['general.timeZone'] || 'UTC')} onChange={(e) => updateField('general.timeZone', e.target.value)} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Measurement Units</label>
            <select value={String(settings['general.units'] || 'metric')} onChange={(e) => updateField('general.units', e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
              <option value="metric">Metric (Celsius, m/s²)</option>
              <option value="imperial">Imperial</option>
            </select>
          </div>
        </div>
      )}

      {tab === 'data' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-xs grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Telemetry Retention (Days)</label>
            <input type="number" value={Number(settings['data.retentionDays'] ?? 90)} onChange={(e) => updateField('data.retentionDays', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Packet Deduplication Window (ms)</label>
            <input type="number" value={Number(settings['data.dedupWindowMs'] ?? 500)} onChange={(e) => updateField('data.dedupWindowMs', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Stale Beacon Threshold (sec)</label>
            <input type="number" value={Number(settings['data.staleThresholdSec'] ?? 30)} onChange={(e) => updateField('data.staleThresholdSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Gateway Offline Timeout (sec)</label>
            <input type="number" value={Number(settings['data.gatewayOfflineSec'] ?? 45)} onChange={(e) => updateField('data.gatewayOfflineSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Alert Grouping Cooldown (sec)</label>
            <input type="number" value={Number(settings['alerts.cooldownSec'] ?? 60)} onChange={(e) => updateField('alerts.cooldownSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
          </div>
        </div>
      )}

      {tab === 'ai' && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-xs grid grid-cols-1 md:grid-cols-3 gap-4">
            <label className="flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-slate-200">
              <input type="checkbox" checked={Boolean(settings['ai.anomalyDetectionEnabled'])} onChange={(e) => updateField('ai.anomalyDetectionEnabled', e.target.checked)} />
              <span>Enable Route Anomaly Detection</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-slate-200">
              <input type="checkbox" checked={Boolean(settings['ai.etaPredictionEnabled'])} onChange={(e) => updateField('ai.etaPredictionEnabled', e.target.checked)} />
              <span>Enable Dispatch ETA Prediction</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-slate-200">
              <input type="checkbox" checked={Boolean(settings['ai.congestionForecastEnabled'])} onChange={(e) => updateField('ai.congestionForecastEnabled', e.target.checked)} />
              <span>Enable P1 Congestion Forecast</span>
            </label>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Anomaly Score Threshold (0–100)</label>
              <input type="number" value={Number(settings['ai.anomalyThreshold'] ?? 60)} onChange={(e) => updateField('ai.anomalyThreshold', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Dwell Multiplier Threshold</label>
              <input type="number" step="0.05" value={Number(settings['ai.dwellThresholdMultiplier'] ?? 1.25)} onChange={(e) => updateField('ai.dwellThresholdMultiplier', Number(e.target.value))} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 text-sm font-semibold text-slate-900 dark:text-slate-100">
              Registered AI & Rule Engine Model Versions
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {models.map((m) => (
                <div key={m.id} className="p-4 flex flex-wrap items-start justify-between gap-4 text-xs">
                  <div className="space-y-1 max-w-2xl">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {m.model_name} · <span className="font-mono text-blue-700 dark:text-blue-400">{m.version}</span>
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">{m.description}</p>
                    <p className="text-slate-500 dark:text-slate-400 italic">{m.calibration_notes}</p>
                  </div>
                  <StatusLabel label={m.status} />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Operator Accounts & Role-Based Access Control</span>
            <button
              onClick={() => setShowAddUser(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
            >
              <UserPlus className="w-3.5 h-3.5" /> Add User
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Username</th>
                  <th className="py-2.5 px-3">Full Name</th>
                  <th className="py-2.5 px-3">Email</th>
                  <th className="py-2.5 px-3">Role</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 dark:text-slate-100">@{u.username}</td>
                    <td className="py-2.5 px-3 text-slate-800 dark:text-slate-200">{u.full_name}</td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{u.email}</td>
                    <td className="py-2.5 px-3 font-medium text-blue-700 dark:text-blue-400">{u.role_name}</td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={u.is_active ? 'Active' : 'Offline'} />
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        onClick={() => toggleUserActive(u)}
                        className="px-2.5 py-1 text-[11px] border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        {u.is_active ? 'Deactivate' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showAddUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-black/70 p-4">
          <form onSubmit={handleAddUser} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Create User Account</h3>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Username *</label>
              <input required value={uName} onChange={(e) => setUName(e.target.value)} className="w-full text-sm font-mono bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Full Name *</label>
              <input required value={uFull} onChange={(e) => setUFull(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Email *</label>
              <input type="email" required value={uEmail} onChange={(e) => setUEmail(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Password *</label>
              <input type="password" required value={uPass} onChange={(e) => setUPass(e.target.value)} className="w-full text-sm bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg px-3 py-2" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Role</label>
              <select value={uRole} onChange={(e) => setURole(e.target.value)} className="w-full text-sm border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100">
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowAddUser(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg">Create User</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
