import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  RefreshCw,
  Play,
  Settings2,
  Code2,
  X,
  CheckCircle2,
  AlertTriangle,
  KeyRound,
  Plus,
  Trash2,
  Copy,
  Check,
  Database,
  Download,
} from 'lucide-react';
import { apiFetch, formatLocalTime, formatRelativeAge } from '../lib/api.js';
import { useApp } from '../context/AppContext.js';
import { StatusLabel } from '../components/StatusBadge.js';
import type {
  DataSufficiencyReport,
  GatewayApiConfig,
  GatewayApiEndpointKey,
  GatewayApiEndpointStatus,
} from '../types/index.js';

interface RawInspectionState {
  endpoint: GatewayApiEndpointStatus;
  rawJson: string;
  loading: boolean;
  tab: 'raw' | 'normalized';
  displayChars: number;
}

export const GatewayApiMonitorPage: React.FC = () => {
  const { refreshTick, triggerRefresh, notify, setActivePage, user } = useApp();
  const canEdit = user?.role_name === 'Administrator' || user?.role_name === 'Warehouse Manager' || user?.permissions?.includes('write:gateways');

  const [config, setConfig] = useState<GatewayApiConfig | null>(null);
  const [endpoints, setEndpoints] = useState<GatewayApiEndpointStatus[]>([]);
  const [sufficiency, setSufficiency] = useState<DataSufficiencyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);

  // Config editor state
  const [showConfig, setShowConfig] = useState(false);
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [timeoutInput, setTimeoutInput] = useState(10000);
  const [pollIntervalInput, setPollIntervalInput] = useState(10000);
  const [autoPollInput, setAutoPollInput] = useState(true);
  const [authTypeInput, setAuthTypeInput] = useState<GatewayApiConfig['auth_type']>('none');
  const [authHeaderInput, setAuthHeaderInput] = useState('Authorization');
  const [credentialsInput, setCredentialsInput] = useState('');
  const [clearCreds, setClearCreds] = useState(false);
  const [queryParamPairs, setQueryParamPairs] = useState<Array<{ key: string; value: string }>>([]);
  const [savingConfig, setSavingConfig] = useState(false);

  // Raw JSON Inspector
  const [inspector, setInspector] = useState<RawInspectionState | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  const syncFormFromConfig = (cfg: GatewayApiConfig) => {
    setBaseUrlInput(cfg.base_url);
    setTimeoutInput(cfg.timeout_ms);
    setPollIntervalInput(cfg.poll_interval_ms);
    setAutoPollInput(cfg.auto_poll_enabled);
    setAuthTypeInput(cfg.auth_type);
    setAuthHeaderInput(cfg.auth_header_name || 'Authorization');
    setCredentialsInput('');
    setClearCreds(false);
    const pairs = Object.entries(cfg.query_params || {}).map(([key, value]) => ({ key, value }));
    setQueryParamPairs(pairs);
  };

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch<{
        config: GatewayApiConfig;
        endpoints: GatewayApiEndpointStatus[];
        dataSufficiency: DataSufficiencyReport;
      }>('/api/gateway-api/status');
      setConfig(res.config);
      setEndpoints(res.endpoints);
      setSufficiency(res.dataSufficiency);
      if (!showConfig) {
        syncFormFromConfig(res.config);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load Gateway API status');
    } finally {
      setLoading(false);
    }
  }, [notify, showConfig]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus, refreshTick]);

  const handleTestEndpoint = async (endpointKey: GatewayApiEndpointKey | 'all') => {
    setTestingKey(endpointKey);
    try {
      const res = await apiFetch<{
        endpoints: GatewayApiEndpointStatus[];
        dataSufficiency: DataSufficiencyReport;
        result?: { status: string; http_status: number | null; response_time_ms: number; records_received: number; last_error: string | null };
      }>(`/api/gateway-api/test/${endpointKey}`, {
        method: 'POST',
        body: JSON.stringify({ ingest: true }),
      });
      setEndpoints(res.endpoints);
      setSufficiency(res.dataSufficiency);
      triggerRefresh();
      if (endpointKey === 'all') {
        notify('info', 'Completed connectivity test across all 4 Gateway REST API endpoints.');
      } else if (res.result) {
        if (res.result.status === 'CONNECTED') {
          notify('success', `${endpointKey}: HTTP ${res.result.http_status} (${res.result.response_time_ms}ms) — ${res.result.records_received} records received.`);
        } else if (res.result.status === 'NO DATA') {
          notify('warning', `${endpointKey}: HTTP ${res.result.http_status} (${res.result.response_time_ms}ms) — Endpoint returned 0 records.`);
        } else {
          notify('error', `${endpointKey}: ${res.result.status} — ${res.result.last_error || 'Request failed'}`);
        }
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Manual API test failed');
    } finally {
      setTestingKey(null);
    }
  };

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const res = await apiFetch<{
        skipped?: boolean;
        reason?: string;
        results?: Array<{ status: string; last_error: string | null }>;
        endpoints: GatewayApiEndpointStatus[];
        dataSufficiency: DataSufficiencyReport;
      }>('/api/gateway-api/refresh', {
        method: 'POST',
        body: JSON.stringify({ includeHistory: true }),
      });
      setEndpoints(res.endpoints);
      setSufficiency(res.dataSufficiency);
      triggerRefresh();
      if (res.skipped) {
        notify('info', res.reason || 'Refresh already running');
      } else if (res.results?.some((result) => result.last_error)) {
        notify('error', res.results.find((result) => result.last_error)?.last_error || 'BLE Latest Telemetry API request failed.');
      } else if (res.results?.some((result) => result.status === 'NO DATA')) {
        notify('warning', 'The BLE Latest Telemetry API returned no usable records.');
      } else {
        notify('success', 'Refreshed BLE Latest Telemetry API.');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to refresh Gateway APIs');
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const qp: Record<string, string> = {};
      for (const p of queryParamPairs) {
        if (p.key.trim()) qp[p.key.trim()] = p.value;
      }
      const res = await apiFetch<{ config: GatewayApiConfig }>('/api/gateway-api/config', {
        method: 'PUT',
        body: JSON.stringify({
          base_url: baseUrlInput.trim(),
          timeout_ms: Number(timeoutInput),
          poll_interval_ms: Number(pollIntervalInput),
          auto_poll_enabled: autoPollInput,
          auth_type: authTypeInput,
          auth_header_name: authHeaderInput.trim() || 'Authorization',
          credentials: credentialsInput.trim() || undefined,
          clear_credentials: clearCreds,
          query_params: qp,
        }),
      });
      setConfig(res.config);
      syncFormFromConfig(res.config);
      setShowConfig(false);
      notify('success', 'Gateway API configuration updated and background polling restarted.');
      loadStatus();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save configuration');
    } finally {
      setSavingConfig(false);
    }
  };

  const openRawInspector = async (ep: GatewayApiEndpointStatus) => {
    setInspector({
      endpoint: ep,
      rawJson: ep.raw_response_preview || '',
      loading: ep.raw_is_truncated || !ep.raw_response_preview,
      tab: 'raw',
      displayChars: 80000,
    });
    if (ep.raw_is_truncated || !ep.raw_response_preview) {
      try {
        const res = await apiFetch<{ raw_response_json: string | null }>(`/api/gateway-api/raw/${ep.endpoint_key}`);
        setInspector((prev) =>
          prev
            ? {
                ...prev,
                rawJson: res.raw_response_json || 'No response captured yet. Click "Test API" to fetch live payload.',
                loading: false,
              }
            : null
        );
      } catch {
        setInspector((prev) => (prev ? { ...prev, loading: false } : null));
      }
    }
  };

  const formattedRawJson = useMemo(() => {
    const raw = inspector?.rawJson || '';
    if (!raw) return 'No JSON payload recorded yet.';
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }, [inspector?.rawJson]);

  const formattedNormalizedJson = useMemo(() => {
    if (!inspector) return '';
    return JSON.stringify(inspector.endpoint.normalized_preview, null, 2);
  }, [inspector]);

  const copyDisplayedJson = async () => {
    if (!inspector) return;
    const text = inspector.tab === 'raw' ? formattedRawJson : formattedNormalizedJson;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      notify('error', 'Clipboard copy unavailable in this browser context.');
    }
  };

  const downloadFullJson = () => {
    if (!inspector) return;
    const text = inspector.tab === 'raw' ? formattedRawJson : formattedNormalizedJson;
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${inspector.endpoint.endpoint_key}_${inspector.tab}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const connectedCount = endpoints.filter((e) => e.status === 'CONNECTED').length;
  const errorCount = endpoints.filter((e) => e.status === 'ERROR' || e.status === 'UNAUTHORIZED').length;

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Gateway API Monitoring</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Live backend integration with <code className="font-mono text-xs text-slate-700 dark:text-slate-300">{config?.base_url || 'https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest'}</code>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <button
              type="button"
              onClick={() => {
                if (config && !showConfig) syncFormFromConfig(config);
                setShowConfig((s) => !s);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
            >
              <Settings2 className="w-3.5 h-3.5" /> {showConfig ? 'Hide API Config' : 'Configure API'}
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              disabled={testingKey !== null || refreshingAll}
              onClick={() => handleTestEndpoint('ble_latest')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" /> {testingKey === 'ble_latest' ? 'Testing...' : 'Test API'}
            </button>
          )}
          <button
            type="button"
            disabled={refreshingAll || testingKey !== null}
            onClick={handleRefreshAll}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-spin' : ''}`} />
            {refreshingAll ? 'Refreshing...' : 'Refresh API'}
          </button>
        </div>
      </div>

      {/* Summary Telemetry Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs">
          <div className="text-xs text-slate-500 dark:text-slate-400">API Connection</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {connectedCount} / {endpoints.length || 1}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {errorCount > 0 ? `${errorCount} endpoint error` : 'BLE Latest REST feed'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs">
          <div className="text-xs text-slate-500 dark:text-slate-400">Live BLE Observations</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {sufficiency?.total_observations ?? 0}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Deduplicated in LIVE database
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs">
          <div className="text-xs text-slate-500 dark:text-slate-400">Mapped Gateways</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {sufficiency ? `${sufficiency.mapped_gateways} / ${sufficiency.total_gateways}` : '0 / 0'}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            <button onClick={() => setActivePage('gateways')} className="text-blue-600 dark:text-blue-400 hover:underline">
              Assign gateways to zones
            </button>
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs">
          <div className="text-xs text-slate-500 dark:text-slate-400">AI Analytics Readiness</div>
          <div className="mt-2">
            <StatusLabel label={sufficiency?.status || 'Data Insufficient'} />
          </div>
          <div className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
            Poll: {config?.auto_poll_enabled ? `Every ${Math.round((config.poll_interval_ms || 10000) / 1000)}s` : 'Manual'} · Timeout {config?.timeout_ms || 10000}ms
          </div>
        </div>
      </div>

      {/* Data Sufficiency Notice when Zone Mapping or Asset Bindings Missing */}
      {sufficiency && sufficiency.status === 'Data Insufficient' && (
        <div className="bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800/80 rounded-xl p-4 flex flex-wrap items-start justify-between gap-4 text-xs">
          <div className="flex items-start gap-2.5 max-w-3xl">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                Zone Estimation &amp; AI Analytics Status: Data Insufficient
              </div>
              <ul className="list-disc pl-4 space-y-0.5 text-slate-600 dark:text-slate-300">
                {sufficiency.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setActivePage('gateways')}
              className="px-3 py-1.5 font-medium bg-amber-600 hover:bg-amber-700 text-white rounded-lg"
            >
              Map Gateways
            </button>
            <button
              onClick={() => setActivePage('live-tracking')}
              className="px-3 py-1.5 font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
            >
              Live Tracking &amp; Bind Tags
            </button>
          </div>
        </div>
      )}

      {/* Server-Side API Configuration Form */}
      {showConfig && canEdit && (
        <form
          onSubmit={handleSaveConfig}
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Gateway REST API Configuration (Server-Side)</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Credentials are encrypted at rest on the backend and never returned to frontend code.
              </p>
            </div>
            {config?.has_credentials && (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 px-2.5 py-1 rounded-md">
                <KeyRound className="w-3.5 h-3.5" /> Credentials stored securely
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="md:col-span-2">
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">API Endpoint / Base URL *</label>
              <input
                required
                type="url"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder="https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest"
                className="w-full font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                Live telemetry is ingested exclusively from this BLE Latest API endpoint (<code className="font-mono">https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest</code>).
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Timeout (ms)</label>
                <input
                  type="number"
                  min={1500}
                  max={30000}
                  value={timeoutInput}
                  onChange={(e) => setTimeoutInput(Number(e.target.value))}
                  className="w-full font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Poll Interval (ms)</label>
                <input
                  type="number"
                  min={5000}
                  max={120000}
                  value={pollIntervalInput}
                  onChange={(e) => setPollIntervalInput(Number(e.target.value))}
                  className="w-full font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Authentication Type</label>
              <select
                value={authTypeInput}
                onChange={(e) => setAuthTypeInput(e.target.value as GatewayApiConfig['auth_type'])}
                className="w-full text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="none">None (Open Endpoint)</option>
                <option value="bearer">Bearer Token</option>
                <option value="api_key">API Key Header</option>
                <option value="basic">HTTP Basic Auth (user:pass)</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Auth Header Name</label>
              <input
                disabled={authTypeInput === 'none'}
                value={authHeaderInput}
                onChange={(e) => setAuthHeaderInput(e.target.value)}
                placeholder="Authorization or X-API-Key"
                className="w-full font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-50"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                {config?.has_credentials ? 'Replace Secret / Token (blank keeps existing)' : 'Secret / API Token'}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                disabled={authTypeInput === 'none'}
                value={credentialsInput}
                onChange={(e) => setCredentialsInput(e.target.value)}
                placeholder={config?.has_credentials ? '•••••••• (saved)' : 'Optional secret'}
                className="w-full font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-50"
              />
            </div>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-slate-700 dark:text-slate-300">Optional Query Parameters</span>
              <button
                type="button"
                onClick={() => setQueryParamPairs((prev) => [...prev, { key: '', value: '' }])}
                className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
              >
                <Plus className="w-3.5 h-3.5" /> Add Parameter
              </button>
            </div>
            {queryParamPairs.length > 0 && (
              <div className="space-y-2">
                {queryParamPairs.map((pair, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      placeholder="key (e.g. limit)"
                      value={pair.key}
                      onChange={(e) =>
                        setQueryParamPairs((prev) => prev.map((p, i) => (i === idx ? { ...p, key: e.target.value } : p)))
                      }
                      className="flex-1 font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                    <input
                      placeholder="value"
                      value={pair.value}
                      onChange={(e) =>
                        setQueryParamPairs((prev) => prev.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p)))
                      }
                      className="flex-1 font-mono text-xs border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => setQueryParamPairs((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={autoPollInput}
                  onChange={(e) => setAutoPollInput(e.target.checked)}
                />
                Enable automatic background telemetry polling
              </label>
              {config?.has_credentials && (
                <label className="inline-flex items-center gap-2 text-red-600 dark:text-red-400">
                  <input
                    type="checkbox"
                    checked={clearCreds}
                    onChange={(e) => setClearCreds(e.target.checked)}
                  />
                  Clear saved credential
                </label>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowConfig(false)}
                className="px-3 py-1.5 font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingConfig}
                className="px-4 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
              >
                {savingConfig ? 'Saving...' : 'Save Configuration'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Active BLE Latest API Endpoint Card */}
      {loading && endpoints.length === 0 ? (
        <div className="grid grid-cols-1 gap-4">
          <div className="h-52 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl animate-pulse" />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {endpoints.map((ep) => {
            const isTesting = testingKey === ep.endpoint_key || testingKey === 'all';
            return (
              <div
                key={ep.endpoint_key}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs flex flex-col justify-between space-y-4"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">{ep.label}</h2>
                        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                          GET
                        </span>
                      </div>
                      <div className="mt-1 text-xs font-mono text-slate-500 dark:text-slate-400 truncate" title={ep.full_url}>
                        {ep.path}
                      </div>
                    </div>
                    <StatusLabel label={ep.status} />
                  </div>

                  {/* Metrics Row */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">HTTP Status</div>
                      <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {ep.http_status ?? '—'}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Response Time</div>
                      <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {ep.response_time_ms !== null ? `${ep.response_time_ms} ms` : '—'}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Observations</div>
                      <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {ep.records_received}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Last Success</div>
                      <div
                        className="mt-0.5 font-mono tabular-nums font-medium text-slate-800 dark:text-slate-200 truncate"
                        title={ep.last_success_utc ? formatLocalTime(ep.last_success_utc) : 'Never'}
                      >
                        {ep.last_success_utc ? formatRelativeAge(ep.last_success_utc) : 'Never'}
                      </div>
                    </div>
                  </div>

                  {/* Timestamps & Error Display */}
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center justify-between gap-2 font-mono">
                    <span>
                      Last success: {ep.last_success_utc ? formatLocalTime(ep.last_success_utc) : '—'}
                    </span>
                    <span>
                      Payload: {ep.raw_response_bytes > 0 ? `${(ep.raw_response_bytes / 1024).toFixed(1)} KB` : '0 B'}
                    </span>
                  </div>

                  {(() => {
                    const previewItem = ep.normalized_preview?.[0] as Record<string, unknown> | undefined;
                    const stamps = [previewItem?.timestamp, previewItem?.received_at_utc].filter(
                      (value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)),
                    );
                    const pktTs = stamps.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
                    if (!pktTs) return null;
                    const pktMs = Date.parse(pktTs);
                    const ageSec = Number.isFinite(pktMs) ? Math.max(0, Math.round((Date.now() - pktMs) / 1000)) : 0;
                    if (ep.status !== 'CONNECTED' || ageSec <= 60) return null;
                    return (
                      <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 break-words overflow-hidden">
                        <strong>Upstream Telemetry Stale:</strong> The API returned HTTP 200. The latest batch contains a hardware timestamp from{' '}
                        <span className="font-mono">{formatLocalTime(pktTs)}</span> ({formatRelativeAge(pktTs)}).
                      </div>
                    );
                  })()}

                  {ep.last_error && (
                    <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-800 dark:text-red-300 break-words overflow-hidden">
                      <strong>Last API Error:</strong> {ep.last_error}
                    </div>
                  )}
                </div>

                {/* Action Row */}
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => openRawInspector(ep)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg"
                  >
                    <Code2 className="w-3.5 h-3.5" /> Raw JSON Viewer
                  </button>
                  <div className="flex items-center gap-2">
                    {ep.endpoint_key.startsWith('uhf') && (
                      <button
                        type="button"
                        onClick={() => setActivePage('explorer')}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        <Database className="w-3.5 h-3.5" /> View UHF Table
                      </button>
                    )}
                    {canEdit && (
                      <button
                        type="button"
                        disabled={isTesting || refreshingAll}
                        onClick={() => handleTestEndpoint(ep.endpoint_key)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
                      >
                        <Play className="w-3.5 h-3.5" /> {isTesting ? 'Testing...' : 'Manual Test API'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Raw JSON & Normalized Payload Modal */}
      {inspector && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 dark:bg-black/70 p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg max-w-4xl w-full p-5 space-y-4 max-h-[88vh] flex flex-col">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    {inspector.endpoint.label} — Response Inspector
                  </h3>
                  <StatusLabel label={inspector.endpoint.status} />
                </div>
                <div className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                  {inspector.endpoint.full_url} · HTTP {inspector.endpoint.http_status ?? '—'} ·{' '}
                  {inspector.endpoint.records_received} records
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInspector(null)}
                className="p-1 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg text-xs">
                <button
                  type="button"
                  onClick={() => setInspector((p) => (p ? { ...p, tab: 'raw' } : null))}
                  className={`px-3 py-1 rounded-md font-medium ${
                    inspector.tab === 'raw'
                      ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Raw API Response JSON
                </button>
                <button
                  type="button"
                  onClick={() => setInspector((p) => (p ? { ...p, tab: 'normalized' } : null))}
                  className={`px-3 py-1 rounded-md font-medium ${
                    inspector.tab === 'normalized'
                      ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Normalized Preview ({inspector.endpoint.normalized_preview.length})
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={downloadFullJson}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download JSON
                </button>
                <button
                  type="button"
                  onClick={copyDisplayedJson}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  {copiedJson ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedJson ? 'Copied' : 'Copy JSON'}
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-950 p-4">
              {inspector.loading ? (
                <div className="text-xs font-mono text-slate-400">Loading raw JSON payload...</div>
              ) : (
                <>
                  <pre className="text-[11px] font-mono text-emerald-300 whitespace-pre">
                    {inspector.tab === 'raw'
                      ? formattedRawJson.slice(0, inspector.displayChars)
                      : formattedNormalizedJson}
                  </pre>
                  {inspector.tab === 'raw' && formattedRawJson.length > inspector.displayChars && (
                    <div className="mt-4 pt-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-slate-300">
                      <span>
                        Showing {Math.round(inspector.displayChars / 1024)} KB of {Math.round(formattedRawJson.length / 1024)} KB formatted JSON to keep scrolling fast.
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setInspector((p) => (p ? { ...p, displayChars: p.displayChars + 120000 } : null))
                          }
                          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-md font-sans font-medium"
                        >
                          Load More (+120 KB)
                        </button>
                        <button
                          type="button"
                          onClick={downloadFullJson}
                          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-md font-sans font-medium"
                        >
                          Download Full File
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 pt-1">
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                Original API response preserved verbatim on the backend.
              </span>
              <button
                type="button"
                onClick={() => setInspector(null)}
                className="px-3 py-1.5 font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
