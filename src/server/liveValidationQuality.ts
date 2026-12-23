import { db } from './db.ts';
import { getDemo2Intelligence } from './demo2Intelligence.ts';
import { computeRouteRecommendation } from './p1Engine.ts';
import { MARKOV_MODEL_VERSION } from './markov.ts';

function zoneProbabilities(source: string | null | undefined): Record<string, number> {
  try { return JSON.parse(source ?? '{}') ?? {}; } catch { return {}; }
}

export function liveValidationQuality(now = Date.now()) {
  const sessions = db.prepare(`SELECT id,started_at_utc,ended_at_utc FROM ground_truth_sessions
    WHERE data_mode='LIVE' AND dataset_source='REAL' AND ended_at_utc IS NOT NULL
    ORDER BY ended_at_utc DESC LIMIT 20`).all() as { id: number; started_at_utc: string; ended_at_utc: string }[];
  const labelsForSession = db.prepare(`SELECT asset_id,true_zone_name,observed_at_utc,is_anomaly
    FROM ground_truth_observations WHERE session_id=? ORDER BY observed_at_utc LIMIT 5000`);
  const observedZone = db.prepare(`SELECT z.name AS zone FROM normalized_events e
    LEFT JOIN zones z ON z.id=e.estimated_zone_id AND z.data_mode=e.data_mode
    WHERE e.data_mode='LIVE' AND e.asset_id=? AND e.ts_utc BETWEEN ? AND ?
    ORDER BY e.ts_utc DESC,e.id DESC LIMIT 1`);
  const alertWindow = db.prepare(`SELECT anomaly_uid,detection_ts_utc FROM anomalies WHERE data_mode='LIVE'
    AND asset_id=? AND detection_ts_utc BETWEEN ? AND ? ORDER BY detection_ts_utc,id`);
  const confusion = new Map<string, Map<string, number>>();
  const delays: number[] = [];
  const observedAlerts = new Map<string, boolean>();
  let labelledRows = 0;
  let unmatchedZones = 0;
  let auditedSeconds = 0;
  for (const session of sessions) {
    const labels = labelsForSession.all(session.id) as {
      asset_id: string; true_zone_name: string; observed_at_utc: string; is_anomaly: number;
    }[];
    const end = Date.parse(session.ended_at_utc);
    const auditedThrough = new Map<string, number>();
    for (const label of labels) {
      const at = Date.parse(label.observed_at_utc);
      if (!Number.isFinite(at) || at > end) continue;
      const iso = new Date(at).toISOString();
      const match = observedZone.get(label.asset_id, new Date(at - 30_000).toISOString(), iso) as { zone: string | null } | undefined;
      const predicted = match?.zone ?? 'Unobserved';
      labelledRows++;
      if (!match?.zone) unmatchedZones++;
      const counts = confusion.get(label.true_zone_name) ?? new Map<string, number>();
      counts.set(predicted, (counts.get(predicted) ?? 0) + 1);
      confusion.set(label.true_zone_name, counts);
      const windowEnd = Math.min(end, at + 60_000);
      auditedSeconds += Math.max(0, windowEnd - Math.max(at, auditedThrough.get(label.asset_id) ?? at)) / 1000;
      auditedThrough.set(label.asset_id, windowEnd);
      const alerts = alertWindow.all(label.asset_id, iso, new Date(windowEnd).toISOString()) as {
        anomaly_uid: string; detection_ts_utc: string;
      }[];
      const first = alerts[0];
      if (label.is_anomaly && first) delays.push((Date.parse(first.detection_ts_utc) - at) / 1000);
      for (const alert of alerts) observedAlerts.set(alert.anomaly_uid, Boolean(label.is_anomaly) || observedAlerts.get(alert.anomaly_uid) === true);
    }
  }
  const falseAlerts = [...observedAlerts.values()].filter(flag => !flag).length;
  const packets = db.prepare(`SELECT payload_json FROM telemetry_ble_observations WHERE data_mode='LIVE'
    AND ts_utc BETWEEN ? AND ? AND is_duplicate=0 AND is_out_of_order=0 ORDER BY ts_utc DESC,id DESC LIMIT 5000`)
    .all(new Date(now - 900_000).toISOString(), new Date(now).toISOString()) as { payload_json: string }[];
  let gapEstimate = 0, gapSamples = 0;
  for (const packet of packets) {
    const value = (zoneProbabilities(packet.payload_json) as { missing_packets_est?: number }).missing_packets_est;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) { gapSamples++; gapEstimate += value; }
  }
  return {
    closedSessions: sessions.length, labelledRows, unmatchedZones,
    zoneConfusion: [...confusion].flatMap(([actual, counts]) => [...counts].map(([predicted, count]) => ({ actual, predicted, count }))),
    detectedLabels: delays.length, meanDetectionSeconds: delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : null,
    falseAlerts, auditedAssetHours: auditedSeconds / 3600,
    falseAlertsPerAuditedAssetHour: auditedSeconds > 0 ? falseAlerts * 3600 / auditedSeconds : null,
    packetGapEstimate: { packets: gapSamples, estimatedMissing: gapSamples ? gapEstimate : null, minutes: 15 },
  };
}

export function liveAssetDecisionContract(assetId: string, destination?: string) {
  const data = getDemo2Intelligence('LIVE');
  const asset = data.assets.find(row => row.asset_id === assetId);
  if (!asset) return null;
  const location = db.prepare("SELECT zone_probabilities_json FROM asset_zone_states WHERE asset_id=? AND data_mode='LIVE'")
    .get(assetId) as { zone_probabilities_json: string } | undefined;
  const eta = db.prepare("SELECT interval_low_sec,interval_high_sec,model_version FROM eta_predictions WHERE asset_id=? AND data_mode='LIVE'")
    .get(assetId) as { interval_low_sec: number; interval_high_sec: number; model_version: string } | undefined;
  const congestion = data.congestion.find(zone => zone.id === asset.zone_id)?.snapshot;
  const route = destination && asset.confident && asset.zone_name && asset.zone_name !== destination
    ? computeRouteRecommendation({ fromZoneName: asset.zone_name, toZoneName: destination, dataMode: 'LIVE' }) : null;
  return {
    schema_version: '1.0', data_mode: 'LIVE', asset_id: asset.asset_id,
    zone_probs: zoneProbabilities(location?.zone_probabilities_json), zone_confidence: asset.zone_confidence,
    route_likelihood: asset.liveEvidence?.sequence?.steps.at(-1)?.probability ?? null,
    eta_seconds: asset.dispatchSeconds,
    eta_interval: asset.dispatchSeconds !== null && eta ? { low_seconds: eta.interval_low_sec, high_seconds: eta.interval_high_sec, basis: 'at_calculation' } : null,
    delay_risk: asset.delayRisk, eta_conditional: asset.dispatchConditional,
    congestion_risk: congestion?.congestion_risk ?? null,
    utilization_score: asset.utilization?.current_utilization_pct ?? null,
    suggested_route: route?.recommended_reachable ? route.recommended_route : null,
    model_version: { sequence: 'conditional-markov-v1', route_baseline: MARKOV_MODEL_VERSION, eta: eta?.model_version ?? null,
      congestion: 'congestion-queue-v0.9', utilization: 'utilization-ranker-v0.8', route: 'dijkstra-segment-v1' },
  };
}
