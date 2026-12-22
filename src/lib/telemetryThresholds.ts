export const BATTERY_CRITICAL_PERCENT = 10;
export const BATTERY_LOW_PERCENT = 20;
export interface BatteryThresholds {
  critical: number;
  low: number;
}

export const DEFAULT_BATTERY_THRESHOLDS: BatteryThresholds = {
  critical: BATTERY_CRITICAL_PERCENT,
  low: BATTERY_LOW_PERCENT,
};

export const DEMO_CRITICAL_BATTERY_PERCENT = 8;
export const ZONE_SIGNAL_WINDOW_SEC = 15;
export const ZONE_TRANSITION_CONFIDENCE = 0.52;
export const OPERATOR_ZONE_CONFIDENCE_FLOOR = 0.6;
export const GATEWAY_RSSI_MARGIN_DB = 3.5;
export const GATEWAY_OFFLINE_DEFAULT_SEC = 45;
export const GATEWAY_STALE_DEFAULT_SEC = 30;
export const GATEWAY_HEARTBEAT_MULTIPLIER = 3;
export const GATEWAY_HEARTBEAT_MIN_SEC = 10;
export const WORKFLOW_ANOMALY_DEFAULT_SCORE = 60;

export const BLE_SIGNAL_DBM = { strong: -65, moderate: -78 } as const;

export function classifyBleSignal(rssi: number) {
  if (rssi >= BLE_SIGNAL_DBM.strong) return 'Strong';
  if (rssi >= BLE_SIGNAL_DBM.moderate) return 'Moderate';
  return 'Weak';
}

export function getBeaconBatteryBand(
  battery: number | null | undefined,
  thresholds = DEFAULT_BATTERY_THRESHOLDS,
) {
  if (battery == null || !Number.isFinite(battery)) return 'Unknown';
  if (battery < thresholds.critical) return 'Critical';
  if (battery < thresholds.low) return 'Low';
  return 'Normal';
}

export function getGatewayOfflineWindowSec(offlineSettingSec: number, heartbeatIntervalMs: number | null) {
  const heartbeatSec = heartbeatIntervalMs
    ? Math.max(GATEWAY_HEARTBEAT_MIN_SEC, Math.round(heartbeatIntervalMs / 1000))
    : 0;
  return Math.max(offlineSettingSec, heartbeatSec * GATEWAY_HEARTBEAT_MULTIPLIER);
}
