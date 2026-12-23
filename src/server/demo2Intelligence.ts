import { OPERATOR_ZONE_CONFIDENCE_FLOOR } from '../lib/telemetryThresholds.ts';
import { evaluateLiveSequence, liveCongestionEvidence, liveSequenceEvidence, liveUtilizationOutlook } from './liveDecisionEvidence.ts';
import { evaluateLiveDispatchEta } from './forecastHistory.ts';
import { getSetting } from './analytics.ts';
import { db } from './db.ts';
import { isFreshGatewayApiPacket } from './analytics.ts';
import { computeAssetUtilizationMetrics, computeRouteRecommendation } from './p1Engine.ts';
import type { DataMode } from '../types/index.ts';

type Zone = { id: number; name: string };
type Cart = { asset_id: string; asset_type: string; name: string; beacon_id: string | null; zone_id: number | null; zone_name: string | null;
  last_seen_utc: string | null; zone_confidence: number; location_uncertainty: string | null; movement_status: string; zone_entered_at_utc: string | null };
type Task = { id: number; asset_id: string; target_zone_id: number; started_at: string; completed_at: string | null; operator: string };
type Move = { asset_id: string; from_zone_id: number; to_zone_id: number; transition_ts_utc: string; confidence: number };
type Signal = { ts_utc: string; received_at_utc: string; accel_x: number; accel_y: number; accel_z: number };

const elapsed = (iso: string, now: number) => Math.max(0, (now - Date.parse(iso)) / 1000);
function readJson(source: string): unknown {
  try { return JSON.parse(source); } catch { return null; }
}

function stringList(source: string): string[] {
  const values = readJson(source);
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : [];
}

const median = (rows: number[]) => [...rows].sort((a, b) => a - b)[Math.floor(rows.length / 2)];

function rankTransitions(moves: Move[], from: number | null) {
  const outgoing = moves.filter(row => row.from_zone_id === from);
  const counts = new Map<number, number>();
  for (const row of outgoing) counts.set(row.to_zone_id, (counts.get(row.to_zone_id) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  const lead = ranked[0];
  return {
    samples: outgoing.length,
    nextZoneId: outgoing.length >= 5 && lead && lead[1] > (ranked[1]?.[1] ?? 0) ? lead[0] : null,
    routes: ranked.map(([zone, count]) => ({ zone, count })),
  };
}

export function getDemo2Intelligence(mode: DataMode, targetZoneId?: number) {
  const now = Date.now();
  const zones = db.prepare('SELECT id, name FROM zones WHERE data_mode = ? ORDER BY name').all(mode) as Zone[];
  const zoneById = new Map(zones.map(zone => [zone.id, zone.name]));
  const zoneName = (id: number | null) => id === null ? null : zoneById.get(id) ?? null;
  const carts = db.prepare(`SELECT a.asset_id, a.asset_type, a.name, a.beacon_id, a.current_zone_id AS zone_id, z.name AS zone_name,
    a.last_seen_utc, a.zone_confidence, a.location_uncertainty, a.movement_status, a.zone_entered_at_utc
    FROM assets a LEFT JOIN zones z ON z.id = a.current_zone_id AND z.data_mode = a.data_mode
    WHERE a.data_mode = ? ORDER BY a.asset_id`).all(mode) as Cart[];
  const moves = db.prepare(`SELECT asset_id, from_zone_id, to_zone_id, transition_ts_utc, confidence FROM movement_history
    WHERE data_mode = ? AND from_zone_id IS NOT NULL AND to_zone_id IS NOT NULL
      AND confidence >= 0.6 AND transition_ts_utc >= ? ORDER BY transition_ts_utc DESC`)
    .all(mode, new Date(now - 30 * 86400000).toISOString()) as Move[];
  const tasks = db.prepare('SELECT * FROM demo2_tasks WHERE data_mode = ? ORDER BY id DESC').all(mode) as Task[];
  const utilization = new Map(computeAssetUtilizationMetrics(mode).map(row => [row.asset_id, row]));
  const queryImu = db.prepare(`SELECT ts_utc, received_at_utc, accel_x, accel_y, accel_z FROM telemetry_ble_observations
    WHERE data_mode = ? AND beacon_id = ? AND ts_utc BETWEEN ? AND ? AND is_duplicate = 0 AND is_out_of_order = 0
      AND accel_x IS NOT NULL AND accel_y IS NOT NULL AND accel_z IS NOT NULL ORDER BY ts_utc DESC LIMIT 300`);
  const queryEta = db.prepare(`SELECT estimated_arrival_utc, predicted_dispatch_sec, is_baseline_estimate, current_zone_id, delay_risk, reason, feature_snapshot_json, updated_at_utc
    FROM eta_predictions WHERE data_mode = ? AND asset_id = ? AND is_data_insufficient = 0`);
  const queryAnomalies = db.prepare(`SELECT anomaly_uid, anomaly_type, anomaly_score, explanation, markov_score, rules_score, abstention_reason,
    trigger_condition, expected_route_json, actual_route_json
    FROM anomalies WHERE data_mode = ? AND asset_id = ? AND status IN ('Open', 'Acknowledged', 'Under Investigation')
    ORDER BY detection_ts_utc DESC LIMIT 10`);
  const querySpeed = db.prepare(`SELECT h.id, h.from_zone_id, h.to_zone_id, h.travel_sec, h.recorded_at_utc, r.distance_m FROM route_travel_time_history h
    JOIN route_edges r ON r.from_zone_id = h.from_zone_id AND r.to_zone_id = h.to_zone_id AND r.data_mode = h.data_mode
    WHERE h.data_mode = ? AND h.asset_id = ? AND h.travel_sec > 0 AND r.distance_m > 0 ORDER BY h.recorded_at_utc DESC LIMIT 1`);
  const speedHistory = db.prepare('SELECT travel_sec FROM route_travel_time_history WHERE data_mode = ? AND asset_id = ? AND from_zone_id = ? AND to_zone_id = ? AND id <> ? AND travel_sec > 0 ORDER BY recorded_at_utc DESC LIMIT 20');
  const queryCongestion = db.prepare(`SELECT occupancy_count, avg_dwell_sec, arrival_rate_per_hr, departure_rate_per_hr,
    congestion_risk, forecast_5m_count, forecast_10m_count, ts_utc, contributing_assets_json FROM congestion_predictions
    WHERE data_mode = ? AND zone_id = ? ORDER BY ts_utc DESC, id DESC LIMIT 1`);
  const queryDwell = db.prepare(`SELECT m.dwell_in_prev_sec
    FROM movement_history m WHERE m.data_mode = ? AND m.asset_id = ? AND m.from_zone_id = ? AND m.dwell_in_prev_sec > 0 ORDER BY m.transition_ts_utc DESC LIMIT 50`);

  const sequence = mode === 'LIVE' ? liveSequenceEvidence(now) : null;
  const assets = carts.map(cart => {
    const own = moves.filter(row => row.asset_id === cart.asset_id);
    const task = tasks.find(row => row.asset_id === cart.asset_id && !row.completed_at);
    const fresh = !!cart.last_seen_utc && isFreshGatewayApiPacket(cart.last_seen_utc, cart.last_seen_utc, now);
    const confident = fresh && cart.zone_confidence >= OPERATOR_ZONE_CONFIDENCE_FLOOR && !!cart.zone_id;
    const imu = cart.beacon_id ? queryImu.all(mode, cart.beacon_id,
      new Date(now - 120000).toISOString(), new Date(now).toISOString()) as Signal[] : [];
    const acceleration = imu.map(row => Math.abs(Math.hypot(row.accel_x, row.accel_y, row.accel_z) - 9.81));
    const latestImu = imu[0];
    const still = imu.filter(row => elapsed(row.ts_utc, now) <= 45);
    const coversStop = still.length >= 4 && elapsed(still.at(-1)!.ts_utc, now) >= 35
      && still.slice(1).every((row, i) => Date.parse(still[i].ts_utc) - Date.parse(row.ts_utc) <= 15000);
    const imuFresh = latestImu && isFreshGatewayApiPacket(latestImu.ts_utc, latestImu.received_at_utc, now)
      && elapsed(latestImu.ts_utc, now) <= 10;
    const movingBeforeStop = imu.slice(still.length).some((_, index) => acceleration[index + still.length] > 1.2);
    const atTarget = !!task && cart.zone_id === task.target_zone_id;
    const stoppage = task && confident && !atTarget && imuFresh && coversStop
      ? movingBeforeStop && acceleration.slice(0, still.length).every(value => value < 0.6) : null;
    const next = rankTransitions(own, cart.zone_id);
    const latestMove = own[0];
    const past = latestMove ? own.slice(1) : [];
    const behavior = latestMove ? rankTransitions(past, latestMove.from_zone_id) : null;
    const misuse = task && confident && !atTarget && latestMove && latestMove.to_zone_id === cart.zone_id
      && Date.parse(latestMove.transition_ts_utc) >= Date.parse(task.started_at)
      ? !db.prepare(`SELECT 1 FROM demo2_task_zones WHERE task_id = ? AND zone_id = ?`).get(task.id, cart.zone_id)
      : null;
    const nextFleet = rankTransitions(moves, cart.zone_id);
    const nextZone = confident ? zoneName(next.nextZoneId ?? nextFleet.nextZoneId) : null;
    const closed = tasks.filter(row => row.completed_at && row.asset_id === cart.asset_id && row.target_zone_id === task?.target_zone_id);
    const duration = closed.map(row => (Date.parse(row.completed_at!) - Date.parse(row.started_at)) / 1000)
      .filter(value => Number.isFinite(value) && value > 0);
    const taskAge = task ? elapsed(task.started_at, now) : 0;
    const comparable = duration.filter(value => value > taskAge);
    const eta = queryEta.get(mode, cart.asset_id) as { estimated_arrival_utc: string; predicted_dispatch_sec: number; is_baseline_estimate: number;
      current_zone_id: number | null; delay_risk: string; reason: string; feature_snapshot_json: string; updated_at_utc: string } | undefined;
    const arrival = Date.parse(eta?.estimated_arrival_utc ?? '');
    const canShowLiveEta = mode === 'LIVE' && fresh && !!cart.zone_id && !!cart.zone_name && !!eta
      && eta.current_zone_id === cart.zone_id && isFreshGatewayApiPacket(eta.updated_at_utc, eta.updated_at_utc, now);
    const dispatchSeconds = (mode === 'LIVE' ? canShowLiveEta : confident)
      && eta?.current_zone_id === cart.zone_id
      ? arrival > now ? Math.round((arrival - now) / 1000)
        : mode === 'LIVE' && confident && cart.zone_name === 'Dispatch' && eta.predicted_dispatch_sec === 0 ? 0 : null
      : null;
    const dispatchConditional = mode === 'LIVE' && dispatchSeconds !== null && !confident;
    const etaFeatures = eta ? readJson(eta.feature_snapshot_json) as {
      receivingStageForecast?: { remaining_seconds?: number; comparable_samples?: number };
      timeOfDayUsed?: boolean; empiricalInterval?: boolean; earlySlaWarning?: boolean;
    } | null : null;
    const stage = etaFeatures?.receivingStageForecast;
    const stageRemaining = (stage?.remaining_seconds ?? 0) - (eta ? elapsed(eta.updated_at_utc, now) : 0);
    const receivingStage = mode === 'LIVE' && confident && cart.zone_name === 'Receiving' &&
      cart.zone_id === eta?.current_zone_id && stageRemaining > 0
      ? { seconds: Math.ceil(stageRemaining), samples: stage?.comparable_samples ?? null } : null;
    const taskEta = !task || !confident ? null : atTarget ? 0 : comparable.length >= 3 ? Math.round(median(comparable) - taskAge)
      : zoneName(task.target_zone_id) === 'Dispatch' ? dispatchSeconds : null;
    const utilizationRow = utilization.get(cart.asset_id);
    const available = confident && !task && utilizationRow?.availability_status === 'Available for Dispatch';
    const speed = querySpeed.get(mode, cart.asset_id) as { id: number; from_zone_id: number; to_zone_id: number; travel_sec: number; distance_m: number; recorded_at_utc: string } | undefined;
    const comparison = speed ? speedHistory.all(mode, cart.asset_id, speed.from_zone_id, speed.to_zone_id, speed.id) as { travel_sec: number }[] : [];
    const typicalTravel = comparison.length >= 3 ? median(comparison.map(sample => sample.travel_sec)) : null;
    const currentDwell = confident && cart.zone_entered_at_utc ? elapsed(cart.zone_entered_at_utc, now) : null;
    const pastDwell = queryDwell.all(mode, cart.asset_id, cart.zone_id) as { dwell_in_prev_sec: number }[];
    const comparableDwell = currentDwell === null ? [] : pastDwell.filter(row => row.dwell_in_prev_sec > currentDwell);
    const remainingDwell = currentDwell !== null && comparableDwell.length >= 3
      ? Math.round(median(comparableDwell.map(row => row.dwell_in_prev_sec)) - currentDwell) : null;

    return {
      ...cart, confident, freshLocationSignal: fresh, receivingStage,
      liveEvidence: mode === 'LIVE' ? {
        sequence: sequence?.get(cart.asset_id) ?? null,
        utilization: liveUtilizationOutlook(tasks.filter(row => row.asset_id === cart.asset_id), now),
        timeOfDayUsed: etaFeatures?.timeOfDayUsed === true,
        empiricalInterval: etaFeatures?.empiricalInterval === true,
        earlySlaWarning: dispatchSeconds !== null && etaFeatures?.earlySlaWarning === true,
      } : null,
      task: task ? { ...task, target: zoneName(task.target_zone_id) } : null,
      dispatchSeconds, dispatchConditional, delayRisk: dispatchSeconds === null ? null : eta?.delay_risk,
      etaBasis: dispatchSeconds === null ? null : eta?.is_baseline_estimate ? 'Baseline' : 'History-based',
      taskEta, taskSamples: comparable.length, available, utilization: confident ? utilizationRow : null,
      availabilitySeconds: available ? 0 : taskEta,
      nextZone, nextScope: next.nextZoneId !== null ? 'Cart history' : 'Fleet history',
      nextSamples: next.nextZoneId !== null ? next.samples : nextFleet.samples,
      movementPattern: latestMove && behavior && behavior.samples >= 5 ? {
        expected: zoneName(behavior.nextZoneId), observed: zoneName(latestMove.to_zone_id),
        unusual: !behavior.routes.some(row => row.zone === latestMove.to_zone_id), samples: behavior.samples,
      } : null,
      anomalies: (queryAnomalies.all(mode, cart.asset_id) as { anomaly_uid: string; anomaly_type: string; anomaly_score: number;
        explanation: string; abstention_reason: string | null; trigger_condition: string;
        expected_route_json: string; actual_route_json: string; markov_score: number; rules_score: number }[])
        .map(({ expected_route_json, actual_route_json, ...alert }) => ({
          ...alert, expectedRoute: stringList(expected_route_json), observedRoute: stringList(actual_route_json),
        })),
      misuse, stoppage, acceleration: imuFresh ? acceleration[0] : null,
      speed: speed ? { mps: speed.distance_m / speed.travel_sec, at: speed.recorded_at_utc,
        unusual: typicalTravel === null ? null : speed.travel_sec > typicalTravel * 1.5 || speed.travel_sec < typicalTravel * 0.67 } : null,
      remainingDwell, dwellSamples: comparableDwell.length,
    };
  });

  const target = zones.find(zone => zone.id === targetZoneId);
  const recommendations = target ? assets.filter(asset => asset.available)
    .map(asset => ({
      assetId: asset.asset_id, name: asset.name, currentZone: asset.zone_name,
      assetType: asset.asset_type, predictedBusyPercent: asset.liveEvidence?.utilization.busyPercent ?? null,
      expectedTurnaround: asset.liveEvidence?.utilization.expectedTurnaround ?? null,
      inTarget: asset.zone_id === target.id, idleSeconds: asset.utilization?.idle_duration_sec ?? 0,
      routeSeconds: asset.zone_id === target.id ? 0 : asset.zone_name
        ? computeRouteRecommendation({ dataMode: mode, fromZoneName: asset.zone_name, toZoneName: target.name }).recommended_estimated_sec : null,
    }))
    .sort((a, b) => (a.routeSeconds ?? Infinity) - (b.routeSeconds ?? Infinity) ||
      (mode === 'LIVE' ? (a.predictedBusyPercent ?? 100) - (b.predictedBusyPercent ?? 100) : 0) || b.idleSeconds - a.idleSeconds) : [];

  const congestion = zones.map(zone => {
    const snapshot = queryCongestion.get(mode, zone.id) as { occupancy_count: number; avg_dwell_sec: number; arrival_rate_per_hr: number;
      departure_rate_per_hr: number; congestion_risk: string; forecast_5m_count: number; forecast_10m_count: number; ts_utc: string; contributing_assets_json: string } | undefined;
    const recent = snapshot && elapsed(snapshot.ts_utc, now) <= 300 ? snapshot : null;
    return {
      ...zone, snapshot: recent, liveEvidence: mode === 'LIVE' ? liveCongestionEvidence(zone.id, now) : null, contributingAssets: recent ? stringList(recent.contributing_assets_json) : [],
      bottleneck: recent ? recent.occupancy_count >= 2 && recent.arrival_rate_per_hr > recent.departure_rate_per_hr
        && recent.forecast_10m_count > recent.occupancy_count : null,
    };
  });

  const evaluation = mode === 'LIVE' ? evaluateLiveDispatchEta(now, getSetting<number>('ai.etaMinCompletedCycles', 20)) : null;
  return { mode, zones, assets, congestion, recommendations, evaluation, sequenceEvaluation: mode === 'LIVE' ? evaluateLiveSequence() : null, markovNote: 'Next-zone estimates require five outgoing observations per zone.' };
}
