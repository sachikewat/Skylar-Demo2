import React, { useEffect, useState, useCallback } from 'react';
import {
  ArrowUpRight,
  Bell,
  Moon,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sun,
  UserPlus,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import { useApp, type SettingsTab } from '../context/AppContext.js';
import { PageErrorBanner, PageLoadingPanel, StatusLabel } from '../components/StatusBadge.js';
import { hasPermission } from '../lib/permissions.js';
import type { ModelVersion, Role, User } from '../types/index.js';
import { PresentationSettings } from '../components/PresentationSettings.js';
import { HistoricalCleanup } from '../components/HistoricalCleanup.js';
import { defaultPresentation, presentationKey, readPresentation, type Presentation } from '../lib/presentation.js';
import { alertStyles, getAlertStyle, setAlertStyle, type AlertStyle } from '../lib/sound.js';

const featureNames: Record<string, string> = {
  'markov-dd-v2.0': 'Route Anomaly Detection',
  'rules-v1.0': 'Workflow Rules',
  'eta-baseline-v1.1': 'Dispatch ETA',
  'congestion-queue-v0.9': 'Zone Congestion',
};

const defaultNotes = new Set([
  'Outputs an uncalibrated route surprise index unless paired with ground-truth calibration and ECE evaluation.',
  'Deterministic threshold checks; zero stochastic parameters.',
  'Labeled as Baseline Estimate when fewer than 20 completed session observations are available.',
  'Marked as Experimental/Simulated Forecast until validated on historical warehouse shift telemetry.',
]);

const displayNote = (note?: string) => !note || defaultNotes.has(note) ? '' : note;

export const SettingsPage: React.FC = () => {
  const {
    notify,
    soundEnabled,
    toggleSound,
    appearance,
    toggleAppearance,
    setActivePage,
    settingsTab,
    setSettingsTab,
    triggerRefresh,
    user,
    dataMode,
    setPresentation,
  } = useApp();
  const canManageSettings = hasPermission(user, 'write:settings');
  const canManageUsers = hasPermission(user, 'write:users');
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const [models, setModels] = useState<ModelVersion[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [logoLoading, setLogoLoading] = useState(false);
  const [alertStyle, setAlertStyleState] = useState(getAlertStyle);
  const [recomputing, setRecomputing] = useState(false);
  const [updatingModel, setUpdatingModel] = useState<string | null>(null);
  const [expandedModel, setExpandedModel] = useState<string | null>('eta-baseline-v1.1');
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  // New user form
  const [showAddUser, setShowAddUser] = useState(false);
  const [uName, setUName] = useState('');
  const [uEmail, setUEmail] = useState('');
  const [uFull, setUFull] = useState('');
  const [uPass, setUPass] = useState('');
  const [uRole, setURole] = useState('3');

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [sRes, uRes] = await Promise.all([
        apiFetch<{ settings: Record<string, unknown>; models: ModelVersion[] }>('/api/settings'),
        canManageUsers
          ? apiFetch<{ users: User[]; roles: Role[] }>('/api/users')
          : Promise.resolve({ users: [] as User[], roles: [] as Role[] }),
      ]);
      setSettings({ ...sRes.settings,
        [presentationKey]: readPresentation(sRes.settings[presentationKey]) ?? defaultPresentation,
      });
      setModels(sRes.models);
      setNoteDrafts(
        Object.fromEntries(sRes.models.map((m) => [m.version, displayNote(m.calibration_notes)]))
      );
      setUsers(uRes.users);
      setRoles(uRes.roles);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }, [canManageUsers]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!canManageUsers && settingsTab === 'users') {
      setSettingsTab('general');
    }
  }, [canManageUsers, settingsTab, setSettingsTab]);

  const updateField = (key: string, val: unknown) => {
    setSettings((prev) => ({ ...prev, [key]: val }));
  };

  const handleSaveSettings = async (customSuccessMsg?: string) => {
    const { [presentationKey]: appearanceDraft, ...systemSettings } = settings;
    const presentation = settingsTab === 'presentation' ? readPresentation(appearanceDraft) : null;
    if (settingsTab === 'presentation' && !presentation) {
      notify('error', 'Enter a brand name and valid theme values.');
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch<{ updated: boolean; etaUpdated?: number; models?: ModelVersion[] }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings: presentation ? { [presentationKey]: presentation } : systemSettings }),
      });
      if (res.models) setModels(res.models);
      if (presentation) {
        updateField(presentationKey, presentation);
        setPresentation(presentation);
      }
      triggerRefresh();
      notify('success', customSuccessMsg || (presentation ? 'Branding and theme saved' : 'System settings saved and forecasts refreshed'));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save settings (Admin permission required)');
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateModel = async (
    model: ModelVersion,
    patch: { status?: ModelVersion['status']; is_active?: boolean; calibration_notes?: string }
  ) => {
    setUpdatingModel(model.version);
    try {
      const res = await apiFetch<{ model: ModelVersion; models: ModelVersion[] }>(
        `/api/models/${encodeURIComponent(model.version)}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      );
      setModels(res.models);
      setNoteDrafts((prev) => ({
        ...prev,
        [model.version]: displayNote(res.model.calibration_notes),
      }));
      if (patch.is_active !== undefined) {
        if (model.version === 'eta-baseline-v1.1') updateField('ai.etaPredictionEnabled', patch.is_active);
        if (model.version === 'congestion-queue-v0.9') updateField('ai.congestionForecastEnabled', patch.is_active);
        if (model.version === 'markov-dd-v2.0') updateField('ai.anomalyDetectionEnabled', patch.is_active);
        if (model.version === 'rules-v1.0') updateField('ai.rulesBaselineEnabled', patch.is_active);
      }
      triggerRefresh();
      notify('success', `Updated ${(featureNames[model.version] ?? 'Forecast Feature')} (${res.model.status})`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to update model configuration');
    } finally {
      setUpdatingModel(null);
    }
  };

  const handleRecomputeAll = async () => {
    setRecomputing(true);
    try {
      const res = await apiFetch<{ etaUpdated: number; completedCyclesCount: number }>('/api/models/recompute', {
        method: 'POST',
      });
      triggerRefresh();
      notify(
        'success',
        `Recomputed ${res.etaUpdated} ETA estimate${res.etaUpdated === 1 ? '' : 's'} and updated zone congestion forecasts (${res.completedCyclesCount} completed cycles).`
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to recompute forecasts');
    } finally {
      setRecomputing(false);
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
          <h1 className="text-xl font-bold text-slate-900">Settings &amp; Administration</h1>
          <p className="text-sm text-slate-500">
            Configure warehouse metadata, telemetry deduplication &amp; stale thresholds, forecast settings, and RBAC users.
          </p>
        </div>
        {settingsTab !== 'users' && canManageSettings && (
          <button
            type="button"
            disabled={saving || logoLoading || loading || !!loadError}
            onClick={() => handleSaveSettings()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#09415B] disabled:opacity-60 rounded-xl shadow-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" /> {saving ? 'Saving...' : 'Save Settings'}
          </button>
        )}
        {!canManageSettings && (
          <span className="rounded-lg border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700">
            Read-only configuration ({user?.role_name || 'Viewer'} role) · Display appearance &amp; alert sound remain personal
          </span>
        )}
      </div>

      {loadError && (
        <PageErrorBanner
          title="Could not load settings"
          message={loadError}
          onRetry={load}
          blocking={loading}
        />
      )}

      {loading ? (
        <PageLoadingPanel label="Loading workspace settings..." />
      ) : (
      <>
      {/* Tabs */}
      <div className="flex flex-wrap gap-1 p-1 bg-white border border-[#E1E6EF] rounded-xl w-fit">
        {([
          ['general', 'General & Warehouse'],
          ['presentation', 'Branding & Theme'],
          ['data', 'Data & Alerts'],
          ['ai', 'Forecasts & Thresholds'],
          ...(canManageUsers ? ([['users', 'Users & RBAC Roles']] as const) : []),
        ] as ReadonlyArray<readonly [SettingsTab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSettingsTab(id)}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
              settingsTab === id
                ? 'bg-[#EBF6FB] text-[#0D597C] ring-1 ring-inset ring-[#B6DFEF]'
                : 'text-slate-600 hover:text-slate-900 hover:bg-[#F4F6FA]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {settingsTab === 'presentation' && (
        <PresentationSettings
          value={(settings[presentationKey] as Presentation | undefined) ?? defaultPresentation}
          onChange={(patch) => setSettings((prev) => ({
            ...prev, [presentationKey]: { ...((prev[presentationKey] as Presentation | undefined) ?? defaultPresentation), ...patch },
          }))}
          disabled={!canManageSettings || saving}
          onError={(message) => notify('error', message)}
          onUploading={setLogoLoading}
        />
      )}

      {settingsTab === 'general' && (
        <div className="space-y-5">
          <section className="app-panel flex flex-wrap items-center justify-between gap-3 p-6">
            <div>
              <h2 className="text-base font-semibold">BLE Feed Connection</h2>
              <p className="text-sm text-slate-600">View your telemetry endpoint, run a connection test and manage polling in Gateway API Monitor.</p>
            </div>
            <button type="button" className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold" onClick={() => setActivePage('gateway-api')}>Open BLE Feed Settings</button>
          </section>
          <fieldset disabled={!canManageSettings} className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs grid grid-cols-1 md:grid-cols-2 gap-4 disabled:opacity-75">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Application Name</label>
              <input value={String(settings['general.appName'] || '')} onChange={(e) => updateField('general.appName', e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse / Facility Name</label>
              <input value={String(settings['warehouse.name'] || '')} onChange={(e) => updateField('warehouse.name', e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Floor Zone Dimensions / Location</label>
              <input value={String(settings['warehouse.location'] || '')} onChange={(e) => updateField('warehouse.location', e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Internal Storage Timezone</label>
              <input value={String(settings['general.timeZone'] || 'UTC')} onChange={(e) => updateField('general.timeZone', e.target.value)} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Measurement Units</label>
              <select value={String(settings['general.units'] || 'metric')} onChange={(e) => updateField('general.units', e.target.value)} className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-900 focus:outline-none focus:border-[#0D597C]">
                <option value="metric">Metric (Celsius, m/s²)</option>
                <option value="imperial">Imperial</option>
              </select>
            </div>
          </fieldset>

          <div className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                {soundEnabled ? (
                  <Volume2 className="w-4 h-4 text-[#0D597C]" />
                ) : (
                  <VolumeX className="w-4 h-4 text-amber-600" />
                )}
                <span>Popup Notifications &amp; Alert Sound</span>
              </div>
              <p className="text-xs text-slate-600">
                Choose how warehouse alerts sound in this browser.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-xs font-medium">Alert playback
                <select value={alertStyle} onChange={(e) => {
                  const next = e.target.value as AlertStyle;
                  setAlertStyle(next);
                  setAlertStyleState(next);
                }} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5">
                  {Object.entries(alertStyles).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              <button
                type="button"
                role="switch"
                aria-checked={soundEnabled}
                onClick={toggleSound}
                className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                  soundEnabled
                    ? 'bg-[#EBF6FB] border-[#B6DFEF] text-[#09415B]'
                    : 'bg-slate-50 border-slate-300 text-slate-700 hover:bg-slate-100'
                }`}
              >
                {soundEnabled ? <Volume2 className="w-3.5 h-3.5" aria-hidden="true" /> : <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />}
                <span>{soundEnabled ? 'Alert Sound: On' : 'Alert Sound: Muted'}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  notify('warning', 'Sample warehouse alert notification.', {
                    title: 'Test Alert Notification',
                    severity: 'High',
                    actionLabel: 'View alerts',
                    onAction: () => setActivePage('notifications'),
                  })
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white border border-slate-300 hover:bg-slate-50 rounded-lg text-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C]"
              >
                <Bell className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Test Alert</span>
              </button>
            </div>
          </div>

          <div className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                {appearance === 'dark' ? (
                  <Moon className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
                ) : (
                  <Sun className="w-4 h-4 text-[#0D597C]" aria-hidden="true" />
                )}
                <span>Display Appearance (Personal Browser Preference)</span>
              </div>
              <p className="text-xs text-slate-600">
                Light appearance is the default. Opt in to Dark appearance for low-light warehouse booths; saved locally in this browser.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={appearance === 'dark'}
              onClick={toggleAppearance}
              className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0D597C] ${
                appearance === 'dark'
                  ? 'bg-[#EBF6FB] border-[#B6DFEF] text-[#09415B]'
                  : 'bg-slate-50 border-slate-300 text-slate-700 hover:bg-slate-100'
              }`}
            >
              {appearance === 'dark' ? (
                <Moon className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Sun className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{appearance === 'dark' ? 'Appearance: Dark' : 'Appearance: Light (Default)'}</span>
            </button>
          </div>
          <section className="app-panel flex flex-wrap items-center justify-between gap-3 p-6">
            <div>
              <h2 className="text-base font-semibold">Signed-In Operator</h2>
              <p className="text-sm text-slate-600">{user?.full_name} · {user?.role_name} · {user?.email}</p>
            </div>
            <div className="flex flex-wrap gap-3 text-sm">
              <a href="https://github.com/sachikewat/Skylar-Demo2#7-key-api-endpoints" target="_blank" rel="noreferrer" className="text-[#0D597C] underline">API Documentation</a>
              <a href="/api/health" target="_blank" rel="noreferrer" className="text-[#0D597C] underline">Health Check</a>
            </div>
          </section>
        </div>
      )}

      {settingsTab === 'data' && (
        <div className="space-y-5">
          <HistoricalCleanup key={dataMode} />
          <fieldset disabled={!canManageSettings} className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs grid grid-cols-1 md:grid-cols-2 gap-4 disabled:opacity-75">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Telemetry Retention (Days)</label>
              <input type="number" value={Number(settings['data.retentionDays'] ?? 90)} onChange={(e) => updateField('data.retentionDays', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Packet Deduplication Window (ms)</label>
              <input type="number" value={Number(settings['data.dedupWindowMs'] ?? 500)} onChange={(e) => updateField('data.dedupWindowMs', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Stale Beacon Threshold (sec)</label>
              <input type="number" value={Number(settings['data.staleThresholdSec'] ?? 30)} onChange={(e) => updateField('data.staleThresholdSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Gateway Offline Timeout (sec)</label>
              <input type="number" value={Number(settings['data.gatewayOfflineSec'] ?? 45)} onChange={(e) => updateField('data.gatewayOfflineSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Alert Grouping Cooldown (sec)</label>
              <input type="number" value={Number(settings['alerts.cooldownSec'] ?? 60)} onChange={(e) => updateField('alerts.cooldownSec', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Critical Battery Alert Threshold (%)</label>
              <input type="number" min={1} max={50} value={Number(settings['alerts.criticalBatteryPercent'] ?? 10)} onChange={(e) => updateField('alerts.criticalBatteryPercent', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
              <span className="text-[11px] text-slate-500">Triggers a Critical alert when beacon battery falls below this level (default &lt; 10%).</span>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Low Battery Warning Threshold (%)</label>
              <input type="number" min={5} max={80} value={Number(settings['alerts.lowBatteryPercent'] ?? 20)} onChange={(e) => updateField('alerts.lowBatteryPercent', Number(e.target.value))} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
              <span className="text-[11px] text-slate-500">Triggers a Medium warning when battery falls below this level (default &lt; 20%).</span>
            </div>
          </fieldset>

          <div className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                {soundEnabled ? (
                  <Volume2 className="w-4 h-4 text-[#0D597C]" />
                ) : (
                  <VolumeX className="w-4 h-4 text-amber-600" />
                )}
                <span>Browser Alert Sound</span>
              </div>
              <p className="text-xs text-slate-500">
                Toggle audio chimes for incoming popup alert notifications on this device.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={soundEnabled}
              onClick={toggleSound}
              className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors ${
                soundEnabled
                  ? 'bg-[#EBF6FB] border-[#B6DFEF] text-[#0D597C]'
                  : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              {soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              <span>{soundEnabled ? 'Alert Sound: On' : 'Alert Sound: Muted'}</span>
            </button>
          </div>
        </div>
      )}

      {settingsTab === 'ai' && (
        <fieldset disabled={!canManageSettings} className="space-y-5 disabled:opacity-80">
          {/* Global AI Enablement & Route Anomaly Thresholds */}
          <div className="bg-white border border-[#E1E6EF] rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Workflow Features &amp; Thresholds</h2>
                <p className="text-xs text-slate-500">Enable or pause individual scoring pipelines and tune global route sensitivity.</p>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <label className="flex items-center gap-2.5 p-3 rounded-xl border border-[#E1E6EF] bg-[#EBF6FB]/50 text-xs font-semibold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings['ai.anomalyDetectionEnabled'])}
                  onChange={(e) => updateField('ai.anomalyDetectionEnabled', e.target.checked)}
                  className="accent-[#0D597C]"
                />
                <span>Enable Route Anomaly Detection</span>
              </label>
              <label className="flex items-center gap-2.5 p-3 rounded-xl border border-[#E1E6EF] bg-[#EBF6FB]/50 text-xs font-semibold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings['ai.etaPredictionEnabled'])}
                  onChange={(e) => updateField('ai.etaPredictionEnabled', e.target.checked)}
                  className="accent-[#0D597C]"
                />
                <span>Enable Dispatch ETA Prediction</span>
              </label>
              <label className="flex items-center gap-2.5 p-3 rounded-xl border border-[#E1E6EF] bg-[#EBF6FB]/50 text-xs font-semibold text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings['ai.congestionForecastEnabled'])}
                  onChange={(e) => updateField('ai.congestionForecastEnabled', e.target.checked)}
                  className="accent-[#0D597C]"
                />
                <span>Enable Zone Congestion Forecast</span>
              </label>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Anomaly Score Threshold (0–100)</label>
                <input
                  type="number"
                  min={10}
                  max={100}
                  value={Number(settings['ai.anomalyThreshold'] ?? 60)}
                  onChange={(e) => updateField('ai.anomalyThreshold', Number(e.target.value))}
                  className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Extended Dwell Sensitivity</label>
                <input
                  type="number"
                  step="0.05"
                  min={1}
                  max={5}
                  value={Number(settings['ai.dwellThresholdMultiplier'] ?? 1.25)}
                  onChange={(e) => updateField('ai.dwellThresholdMultiplier', Number(e.target.value))}
                  className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]"
                />
              </div>
            </div>
          </div>

          {/* Interactive Registered Models & Per-Model Configuration */}
          <div className="bg-white border border-[#E1E6EF] rounded-2xl shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E1E6EF] flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-slate-900">Forecasts and Workflow Rules</div>
                <p className="text-xs text-slate-500">
                  Manage forecast availability, settings, and updates.
                </p>
              </div>
              <button
                type="button"
                disabled={recomputing}
                onClick={handleRecomputeAll}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#0D597C] bg-[#EBF6FB] hover:bg-[#DCF0F9] border border-[#B6DFEF] rounded-lg transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${recomputing ? 'animate-spin' : ''}`} />
                <span>{recomputing ? 'Recomputing...' : 'Recompute Forecasts'}</span>
              </button>
            </div>

            <div className="divide-y divide-[#E1E6EF]">
              {models.map((m) => {
                const isEta = m.version === 'eta-baseline-v1.1';
                const isCongestion = m.version === 'congestion-queue-v0.9';
                const isExpanded = expandedModel === m.version || isEta || isCongestion;
                const isBusy = updatingModel === m.version;

                return (
                  <div key={m.id} className="p-5 space-y-4 text-xs">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="space-y-1 max-w-2xl">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-sm text-slate-900">{(featureNames[m.version] ?? 'Forecast Feature')}</span>
                          <StatusLabel label={m.is_active ? m.status : 'Archived'} />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy}
                          role="switch"
                          aria-checked={m.is_active}
                          onClick={() => handleUpdateModel(m, { is_active: !m.is_active })}
                          className={`px-3 py-1.5 rounded-lg border font-semibold transition-colors ${
                            m.is_active
                              ? 'bg-[#EBF6FB] border-[#B6DFEF] text-[#0D597C]'
                              : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          {m.is_active ? 'Enabled' : 'Paused'}
                        </button>

                        <select
                          aria-label={`${(featureNames[m.version] ?? 'Forecast Feature')} lifecycle status`}
                          disabled={isBusy}
                          value={m.status}
                          onChange={(e) =>
                            handleUpdateModel(m, { status: e.target.value as ModelVersion['status'] })
                          }
                          className="text-xs font-semibold text-slate-700 bg-[#F4F6FA] hover:bg-[#ECEEF4] border border-[#E1E6EF] rounded-lg px-2.5 py-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#0D597C]"
                        >
                          <option value="Active">Active (Validated)</option>
                          <option value="Baseline">Baseline</option>
                          <option value="Experimental">Experimental</option>
                          <option value="Archived">Archived</option>
                        </select>

                        {!isEta && !isCongestion && (
                          <button
                            type="button"
                            onClick={() => setExpandedModel(expandedModel === m.version ? null : m.version)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 font-medium"
                          >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                            <span>Notes</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Inline Configuration Panel for ETA Estimator */}
                    {isEta && (
                      <div className="rounded-xl border border-[#B6DFEF] bg-[#EBF6FB]/70 p-4 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-semibold text-slate-900">
                            <SlidersHorizontal className="w-3.5 h-3.5 text-[#0D597C]" />
                            <span>Dispatch ETA Estimator Parameters</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setActivePage('eta')}
                            className="inline-flex items-center gap-1 font-semibold text-[#0D597C] hover:underline"
                          >
                            <span>Open ETA &amp; Delays</span>
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Baseline Cycle Threshold
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={500}
                              value={Number(settings['ai.etaMinCompletedCycles'] ?? 20)}
                              onChange={(e) => updateField('ai.etaMinCompletedCycles', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Minimum comparable completed cycles for historical estimates</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Queue Occupancy Threshold
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={50}
                              value={Number(settings['ai.etaQueueLoadThreshold'] ?? 2)}
                              onChange={(e) => updateField('ai.etaQueueLoadThreshold', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Assets in zone before delay penalty</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Queue Penalty / Extra Asset
                            </label>
                            <input
                              type="number"
                              step="0.02"
                              min={0}
                              max={1}
                              value={Number(settings['ai.etaQueuePenaltyPerAsset'] ?? 0.14)}
                              onChange={(e) => updateField('ai.etaQueuePenaltyPerAsset', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Adjusts how strongly crowded zones affect ETA</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Uncertainty Band (%)
                            </label>
                            <input
                              type="number"
                              min={5}
                              max={90}
                              value={Math.round(Number(settings['ai.etaUncertaintyFactor'] ?? 0.25) * 100)}
                              onChange={(e) =>
                                updateField(
                                  'ai.etaUncertaintyFactor',
                                  Math.max(0.05, Math.min(0.95, Number(e.target.value) / 100))
                                )
                              }
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Interval spread around predicted ETA</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              SLA At-Risk Ratio (%)
                            </label>
                            <input
                              type="number"
                              min={50}
                              max={100}
                              value={Math.round(Number(settings['ai.etaSlaWarningRatio'] ?? 0.85) * 100)}
                              onChange={(e) =>
                                updateField(
                                  'ai.etaSlaWarningRatio',
                                  Math.max(0.5, Math.min(1, Number(e.target.value) / 100))
                                )
                              }
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Triggers At Risk SLA warning</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                          <div className="flex-1 min-w-[220px] flex items-center gap-2">
                            <input
                              type="text"
                              value={noteDrafts[m.version] ?? ''}
                              onChange={(e) =>
                                setNoteDrafts((prev) => ({ ...prev, [m.version]: e.target.value }))
                              }
                              placeholder="Calibration & validation notes..."
                              className="flex-1 text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-[#0D597C]"
                            />
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleUpdateModel(m, { calibration_notes: noteDrafts[m.version] ?? '' })}
                              className="px-2.5 py-1.5 text-xs font-medium bg-white border border-slate-200 hover:bg-slate-50 rounded-lg text-slate-700"
                            >
                              Save Note
                            </button>
                          </div>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleSaveSettings('ETA Estimator configured and predictions recalculated')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#0D597C] rounded-lg transition-colors disabled:opacity-60"
                          >
                            <Save className="w-3.5 h-3.5" />
                            <span>Apply &amp; Recompute ETA</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Inline Configuration Panel for Zone Congestion Forecaster */}
                    {isCongestion && (
                      <div className="rounded-xl border border-[#B6DFEF] bg-[#EBF6FB]/70 p-4 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-semibold text-slate-900">
                            <SlidersHorizontal className="w-3.5 h-3.5 text-[#0D597C]" />
                            <span>Zone Congestion Forecaster Parameters</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setActivePage('congestion')}
                            className="inline-flex items-center gap-1 font-semibold text-[#0D597C] hover:underline"
                          >
                            <span>Open Zone Congestion</span>
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Flow Lookback Window (min)
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={240}
                              value={Number(settings['ai.congestionLookbackMinutes'] ?? 15)}
                              onChange={(e) => updateField('ai.congestionLookbackMinutes', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Arrival/departure rate window</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Moderate Occupancy
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={50}
                              value={Number(settings['ai.congestionModerateOccupancy'] ?? 2)}
                              onChange={(e) => updateField('ai.congestionModerateOccupancy', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Assets triggering Moderate risk</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              High Occupancy
                            </label>
                            <input
                              type="number"
                              min={2}
                              max={50}
                              value={Number(settings['ai.congestionHighOccupancy'] ?? 3)}
                              onChange={(e) => updateField('ai.congestionHighOccupancy', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Assets triggering High risk</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Critical Occupancy
                            </label>
                            <input
                              type="number"
                              min={3}
                              max={50}
                              value={Number(settings['ai.congestionCriticalOccupancy'] ?? 4)}
                              onChange={(e) => updateField('ai.congestionCriticalOccupancy', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Assets triggering Critical risk</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-medium text-slate-700 mb-1">
                              Critical 10m Forecast
                            </label>
                            <input
                              type="number"
                              min={3}
                              max={100}
                              value={Number(settings['ai.congestionCriticalForecast10m'] ?? 5)}
                              onChange={(e) => updateField('ai.congestionCriticalForecast10m', Number(e.target.value))}
                              className="w-full font-mono text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-900 focus:outline-none focus:border-[#0D597C]"
                            />
                            <span className="text-[10px] text-slate-500">Projected 10m count for Critical</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                          <div className="flex-1 min-w-[220px] flex items-center gap-2">
                            <input
                              type="text"
                              value={noteDrafts[m.version] ?? ''}
                              onChange={(e) =>
                                setNoteDrafts((prev) => ({ ...prev, [m.version]: e.target.value }))
                              }
                              placeholder="Calibration & validation notes..."
                              className="flex-1 text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-[#0D597C]"
                            />
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleUpdateModel(m, { calibration_notes: noteDrafts[m.version] ?? '' })}
                              className="px-2.5 py-1.5 text-xs font-medium bg-white border border-slate-200 hover:bg-slate-50 rounded-lg text-slate-700"
                            >
                              Save Note
                            </button>
                          </div>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleSaveSettings('Zone Congestion Forecaster updated and snapshot recomputed')}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#0D597C] rounded-lg transition-colors disabled:opacity-60"
                          >
                            <Save className="w-3.5 h-3.5" />
                            <span>Apply &amp; Recompute Forecast</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Calibration note editor for other models when expanded */}
                    {!isEta && !isCongestion && isExpanded && (
                      <div className="rounded-xl border border-[#E1E6EF] bg-[#F8FAFC] p-3 flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          value={noteDrafts[m.version] ?? ''}
                          onChange={(e) =>
                            setNoteDrafts((prev) => ({ ...prev, [m.version]: e.target.value }))
                          }
                          placeholder="Calibration & validation notes..."
                          className="flex-1 min-w-[200px] text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-[#0D597C]"
                        />
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleUpdateModel(m, { calibration_notes: noteDrafts[m.version] ?? '' })}
                          className="px-3 py-1.5 text-xs font-semibold bg-[#0D597C] hover:bg-[#0D597C] text-white rounded-lg"
                        >
                          Save Note
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </fieldset>
      )}

      {settingsTab === 'users' && canManageUsers && (
        <div className="bg-white border border-[#E1E6EF] rounded-2xl shadow-xs overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#E1E6EF] flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-900">Operator Accounts &amp; Role-Based Access Control</span>
            <button
              type="button"
              onClick={() => setShowAddUser(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#0D597C] rounded-lg"
            >
              <UserPlus className="w-3.5 h-3.5" /> Add User
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-[#E1E6EF] text-slate-500 font-medium">
                  <th className="py-2.5 px-4">Username</th>
                  <th className="py-2.5 px-3">Full Name</th>
                  <th className="py-2.5 px-3">Email</th>
                  <th className="py-2.5 px-3">Role</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-[#EBF6FB]">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">@{u.username}</td>
                    <td className="py-2.5 px-3 text-slate-800">{u.full_name}</td>
                    <td className="py-2.5 px-3 text-slate-600">{u.email}</td>
                    <td className="py-2.5 px-3 font-medium text-[#0D597C]">{u.role_name}</td>
                    <td className="py-2.5 px-3">
                      <StatusLabel label={u.is_active ? 'Active' : 'Offline'} />
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => toggleUserActive(u)}
                        className="px-2.5 py-1 text-[11px] border border-slate-200 text-slate-700 rounded hover:bg-slate-100"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <form onSubmit={handleAddUser} className="bg-white border border-[#E1E6EF] rounded-2xl shadow-lg max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-semibold text-slate-900">Create User Account</h3>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Username *</label>
              <input required value={uName} onChange={(e) => setUName(e.target.value)} className="w-full text-sm font-mono bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Full Name *</label>
              <input required value={uFull} onChange={(e) => setUFull(e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Email *</label>
              <input type="email" required value={uEmail} onChange={(e) => setUEmail(e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Password *</label>
              <input type="password" required value={uPass} onChange={(e) => setUPass(e.target.value)} className="w-full text-sm bg-white border border-slate-200 text-slate-900 rounded-lg px-3 py-2 focus:outline-none focus:border-[#0D597C]" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Role</label>
              <select value={uRole} onChange={(e) => setURole(e.target.value)} className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-900 focus:outline-none focus:border-[#0D597C]">
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" onClick={() => setShowAddUser(false)} className="px-4 py-2 text-xs font-medium bg-slate-100 text-slate-700 hover:bg-slate-200 rounded-lg">Cancel</button>
              <button type="submit" className="px-4 py-2 text-xs font-semibold text-white bg-[#0D597C] hover:bg-[#0D597C] rounded-lg">Create User</button>
            </div>
          </form>
        </div>
      )}
      </>
      )}
    </div>
  );
};
