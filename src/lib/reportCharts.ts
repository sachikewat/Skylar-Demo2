import { DEFAULT_BATTERY_THRESHOLDS, getBeaconBatteryBand } from './telemetryThresholds.ts';
import { defaultPresentation, type Presentation } from './presentation.ts';

export type ReportRow = Record<string, unknown>;
export interface ReportChart {
  title: string;
  unit: string;
  points: Array<{ label: string; value: number; color?: string }>;
}

export interface ReportAnalyticsBundle {
  kpis: Array<{ label: string; value: string }>;
  primary: ReportChart | null;
  secondary: ReportChart | null;
  trendTitle?: string;
  trend?: Array<{ label: string; value: number }>;
}

export function reportColumnLabel(key: string) {
  return key.replaceAll('_', ' ')
    .replace(/\b(?:id|uid|utc|rssi)\b/g, (word) => word.toUpperCase())
    .replace(/\bts\b/g, 'time')
    .replace(/\bsec\b/g, '(s)')
    .replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

function countBy(rows: ReportRow[], labelFor: (row: ReportRow) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = labelFor(row);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts, ([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}

function countField(rows: ReportRow[], key: string) {
  return countBy(rows, (row) => String(row[key] ?? 'Unknown'));
}

function averageDwellByZone(rows: ReportRow[]) {
  const zones = new Map<string, { weightedSeconds: number; transitions: number }>();
  for (const row of rows) {
    const label = String(row.zone_name ?? 'Unknown zone');
    const zone = zones.get(label) ?? { weightedSeconds: 0, transitions: 0 };
    const transitions = Number(row.transitions);
    zone.weightedSeconds += Number(row.avg_dwell_sec) * transitions;
    zone.transitions += transitions;
    zones.set(label, zone);
  }
  return Array.from(zones, ([label, zone]) => ({
    label,
    value: Math.round(zone.weightedSeconds / zone.transitions),
  })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}

export function getReportChart(type: string, rows: ReportRow[], thresholds = DEFAULT_BATTERY_THRESHOLDS): ReportChart | null {
  if (!rows.length) return null;

  switch (type) {
    case 'asset-movement':
      return { title: 'Arrivals by destination zone', unit: 'transitions', points: countField(rows, 'to_zone') };
    case 'dwell-time':
      return { title: 'Average dwell by zone', unit: 'seconds', points: averageDwellByZone(rows) };
    case 'anomalies':
      return { title: 'Incidents by severity', unit: 'incidents', points: countField(rows, 'severity') };
    case 'eta-delay':
      return { title: 'Assets by delay risk', unit: 'assets', points: countBy(rows, (row) =>
        row.predicted_dispatch_sec === 'Data Insufficient' ? 'Data insufficient' : String(row.delay_risk ?? 'Unknown')) };
    case 'gateway-health':
      return { title: 'Gateways by connection status', unit: 'gateways', points: countField(rows, 'status') };
    case 'beacon-battery': {
      const uniqueBeacons = [...new Map(rows.map((row) => [row.beacon_id, row])).values()];
      const labels = {
        Critical: `Critical (<${thresholds.critical}%)`,
        Low: `Low (${thresholds.critical}% to <${thresholds.low}%)`,
        Normal: `Normal (≥${thresholds.low}%)`,
        Unknown: 'No battery reading',
      };
      return {
        title: 'Beacons by battery level',
        unit: 'beacons',
        points: countBy(uniqueBeacons, (row) => labels[getBeaconBatteryBand(
          typeof row.battery_level === 'number' ? row.battery_level : null, thresholds
        )]),
      };
    }
    default:
      return null;
  }
}

export function getReportAnalytics(type: string, rows: ReportRow[], thresholds = DEFAULT_BATTERY_THRESHOLDS, colors: Presentation['charts'] = defaultPresentation.charts): ReportAnalyticsBundle {
  if (!rows.length) {
    return { kpis: [], primary: null, secondary: null };
  }

  const primary = getReportChart(type, rows, thresholds);

  switch (type) {
    case 'asset-movement': {
      const uniqueAssets = new Set(rows.map((r) => String(r.asset_id ?? '')).filter(Boolean)).size;
      const expectedCount = rows.filter((r) => String(r.expected ?? '').toLowerCase() === 'yes' || r.is_expected === 1 || r.is_expected === true).length;
      const expectedPct = Math.round((expectedCount / rows.length) * 100);
      const timestamps = rows
        .map((r) => Date.parse(String(r.ts_utc ?? r.transition_ts_utc ?? '')))
        .filter((ms) => Number.isFinite(ms));
      const minTs = timestamps.length ? Math.min(...timestamps) : 0;
      const maxTs = timestamps.length ? Math.max(...timestamps) : 0;
      const spanMin = (maxTs - minTs) / 60_000;
      const bucketMs = spanMin <= 90 ? 60_000 : spanMin <= 360 ? 15 * 60_000 : 3_600_000;

      const timeBuckets = new Map<number, number>();
      for (const ms of timestamps) {
        const b = Math.floor(ms / bucketMs) * bucketMs;
        timeBuckets.set(b, (timeBuckets.get(b) ?? 0) + 1);
      }
      const trend = Array.from(timeBuckets.entries())
        .sort((a, b) => a[0] - b[0])
        .slice(-24)
        .map(([ms, value]) => {
          const d = new Date(ms);
          const label = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          return { label, value };
        });

      return {
        kpis: [
          { label: 'Total Transitions', value: rows.length.toLocaleString() },
          { label: 'Tracked Assets', value: String(uniqueAssets) },
          { label: 'Expected Sequence Rate', value: `${expectedPct}%` },
        ],
        primary,
        secondary: {
          title: 'Transitions by asset',
          unit: 'transitions',
          points: countBy(rows, (r) => String(r.asset_id ?? 'Unknown')).slice(0, 10),
        },
        trendTitle: 'Movement activity over time',
        trend: trend.length >= 2 ? trend : undefined,
      };
    }

    case 'dwell-time': {
      const zoneTotals = new Map<string, number>();
      let totalTransitions = 0;
      let weightedSum = 0;
      for (const r of rows) {
        const zn = String(r.zone_name ?? 'Unknown');
        const tr = Number(r.transitions) || 0;
        const avg = Number(r.avg_dwell_sec) || 0;
        zoneTotals.set(zn, (zoneTotals.get(zn) ?? 0) + tr);
        totalTransitions += tr;
        weightedSum += avg * tr;
      }
      const overallAvg = totalTransitions > 0 ? Math.round(weightedSum / totalTransitions) : 0;
      return {
        kpis: [
          { label: 'Zones Covered', value: String(zoneTotals.size) },
          { label: 'Total Transitions', value: totalTransitions.toLocaleString() },
          { label: 'Weighted Avg Dwell', value: `${overallAvg}s` },
        ],
        primary,
        secondary: {
          title: 'Transitions by zone',
          unit: 'transitions',
          points: Array.from(zoneTotals, ([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
        },
      };
    }

    case 'anomalies': {
      const highCrit = rows.filter((r) => ['High', 'Critical'].includes(String(r.severity ?? ''))).length;
      const openCount = rows.filter((r) => ['Open', 'Acknowledged', 'Under Investigation'].includes(String(r.status ?? ''))).length;
      const styledPrimary = primary
        ? {
            ...primary,
            points: primary.points.map((p) => ({
              ...p,
              color:
                p.label === 'Critical' || p.label === 'High'
                  ? colors.critical
                  : p.label === 'Medium'
                  ? colors.warning
                  : colors.observed,
            })),
          }
        : null;
      return {
        kpis: [
          { label: 'Total Incidents', value: String(rows.length) },
          { label: 'High / Critical', value: String(highCrit) },
          { label: 'Open / Investigating', value: String(openCount) },
        ],
        primary: styledPrimary,
        secondary: {
          title: 'Incidents by category / type',
          unit: 'incidents',
          points: countBy(rows, (r) => String(r.anomaly_type ?? r.category ?? 'Unknown')),
        },
      };
    }

    case 'eta-delay': {
      const highRisk = rows.filter((r) => String(r.delay_risk ?? '') === 'High').length;
      const slaRisk = rows.filter((r) => ['At Risk', 'Breached'].includes(String(r.sla_status ?? ''))).length;
      const etaPoints = rows
        .map((r) => ({
          label: String(r.asset_id ?? 'Asset'),
          value: Number(r.predicted_dispatch_sec),
          color: String(r.delay_risk ?? '') === 'High' ? colors.critical : colors.observed,
        }))
        .filter((p) => Number.isFinite(p.value) && p.value >= 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 10);
      return {
        kpis: [
          { label: 'Tracked Assets', value: String(rows.length) },
          { label: 'High Delay Risk', value: String(highRisk) },
          { label: 'SLA At Risk / Breached', value: String(slaRisk) },
        ],
        primary,
        secondary: {
          title: 'Predicted Dispatch ETA by asset',
          unit: 'seconds',
          points: etaPoints,
        },
      };
    }

    case 'gateway-health': {
      const online = rows.filter((r) => String(r.status ?? '').toUpperCase() === 'ONLINE').length;
      const totalObsPerMin = rows.reduce((s, r) => s + (Number(r.obs_per_min) || 0), 0);
      return {
        kpis: [
          { label: 'Configured Gateways', value: String(rows.length) },
          { label: 'Online Gateways', value: `${online}/${rows.length}` },
          { label: 'Combined Throughput', value: `${totalObsPerMin.toFixed(1)} obs/min` },
        ],
        primary,
        secondary: {
          title: 'Observations per minute by gateway',
          unit: 'obs/min',
          points: rows
            .map((r) => ({
              label: String(r.gateway_id ?? 'Gateway'),
              value: Number(r.obs_per_min) || 0,
            }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 10),
        },
      };
    }

    case 'beacon-battery': {
      const uniqueBeacons = [...new Map(rows.map((row) => [row.beacon_id, row])).values()];
      const criticalCount = uniqueBeacons.filter(
        (r) => getBeaconBatteryBand(typeof r.battery_level === 'number' ? r.battery_level : null, thresholds) === 'Critical'
      ).length;
      const lowCount = uniqueBeacons.filter(
        (r) => getBeaconBatteryBand(typeof r.battery_level === 'number' ? r.battery_level : null, thresholds) === 'Low'
      ).length;
      const batteryPoints = uniqueBeacons
        .filter((r) => typeof r.battery_level === 'number' && Number.isFinite(r.battery_level))
        .map((r) => {
          const v = Number(r.battery_level);
          const band = getBeaconBatteryBand(v, thresholds);
          return {
            label: String(r.beacon_id ?? 'Beacon'),
            value: v,
            color: band === 'Critical' ? colors.critical : band === 'Low' ? colors.warning : colors.normal,
          };
        })
        .sort((a, b) => a.value - b.value)
        .slice(0, 12);

      return {
        kpis: [
          { label: 'Unique Beacons', value: String(uniqueBeacons.length) },
          { label: `Critical (<${thresholds.critical}%)`, value: String(criticalCount) },
          { label: `Low (${thresholds.critical}% to <${thresholds.low}%)`, value: String(lowCount) },
        ],
        primary,
        secondary: {
          title: 'Lowest beacon battery levels',
          unit: '%',
          points: batteryPoints,
        },
      };
    }

    default:
      return { kpis: [{ label: 'Records', value: String(rows.length) }], primary, secondary: null };
  }
}
