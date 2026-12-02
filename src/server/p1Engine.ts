import crypto from 'crypto';
import { db } from './db.ts';
import type { DataMode } from '../types/index.ts';

export function computeAssetUtilizationMetrics(dataMode: DataMode) {
  const assets = db
    .prepare(
      `SELECT a.*, z.name as current_zone_name, z.expected_dwell_sec, z.max_dwell_sec
       FROM assets a LEFT JOIN zones z ON z.id = a.current_zone_id
       WHERE a.data_mode = ?
       ORDER BY a.asset_id ASC`
    )
    .all(dataMode) as Array<{
    asset_id: string;
    name: string;
    asset_type: string;
    workflow_status: string;
    anomaly_status: string;
    current_zone_name: string | null;
    zone_entered_at_utc: string | null;
    last_seen_utc: string | null;
    movement_status: string;
    expected_dwell_sec: number | null;
    max_dwell_sec: number | null;
  }>;

  const avgCycleRow = db
    .prepare('SELECT AVG(actual_total_sec) as avg_sec, COUNT(*) as cnt FROM actual_dispatch_records WHERE data_mode = ?')
    .get(dataMode) as { avg_sec: number | null; cnt: number };

  return assets.map((a) => {
    const moveRows = db
      .prepare('SELECT dwell_in_prev_sec, transition_ts_utc FROM movement_history WHERE asset_id = ? AND data_mode = ?')
      .all(a.asset_id, dataMode) as Array<{ dwell_in_prev_sec: number; transition_ts_utc: string }>;

    const dispatches = db
      .prepare('SELECT actual_total_sec FROM actual_dispatch_records WHERE asset_id = ? AND data_mode = ?')
      .all(a.asset_id, dataMode) as Array<{ actual_total_sec: number }>;

    const currentDwellSec = a.zone_entered_at_utc
      ? Math.max(0, Math.round((Date.now() - new Date(a.zone_entered_at_utc).getTime()) / 1000))
      : 0;

    const isIdle =
      a.movement_status === 'Stationary' || a.workflow_status === 'Idle' || a.current_zone_name === 'Dispatch';
    const idleDurationSec = isIdle ? currentDwellSec : 0;

    // Utilization heuristic bounded [0, 100] from transitions & movement status
    const activeTransitionFactor = Math.min(1, moveRows.length / 8);
    const activeBonus = a.movement_status === 'Moving' ? 0.28 : a.workflow_status === 'In Storage' ? 0.12 : 0;
    const idlePenalty = idleDurationSec > 360 ? 0.25 : 0;
    const currentUtilizationPct = Math.max(
      5,
      Math.min(98, Math.round((0.32 + activeTransitionFactor * 0.45 + activeBonus - idlePenalty) * 100))
    );

    const avgTurnaroundSec =
      dispatches.length > 0
        ? Math.round(dispatches.reduce((s, d) => s + d.actual_total_sec, 0) / dispatches.length)
        : avgCycleRow.avg_sec
        ? Math.round(avgCycleRow.avg_sec)
        : null;

    let utilizationRisk: 'Balanced' | 'Under-utilized' | 'Over-utilized' | 'Unavailable (Anomaly)' = 'Balanced';
    if (a.anomaly_status === 'Critical' || a.anomaly_status === 'Anomaly') {
      utilizationRisk = 'Unavailable (Anomaly)';
    } else if (currentUtilizationPct >= 82 || moveRows.length >= 10) {
      utilizationRisk = 'Over-utilized';
    } else if (idleDurationSec > 240 || currentUtilizationPct < 35) {
      utilizationRisk = 'Under-utilized';
    }

    const availabilityStatus =
      a.anomaly_status === 'Critical' || a.anomaly_status === 'Anomaly'
        ? 'Hold (Anomaly)'
        : a.current_zone_name === 'Dispatch' || a.workflow_status === 'Idle'
        ? 'Available for Dispatch'
        : a.movement_status === 'Stationary' && currentDwellSec > 180
        ? 'Staged / Idle'
        : 'Busy in Workflow';

    return {
      asset_id: a.asset_id,
      name: a.name,
      asset_type: a.asset_type,
      current_zone: a.current_zone_name || 'Unobserved',
      availability_status: availabilityStatus,
      idle_duration_sec: idleDurationSec,
      current_dwell_sec: currentDwellSec,
      current_utilization_pct: currentUtilizationPct,
      historical_transitions: moveRows.length,
      completed_dispatches: dispatches.length,
      avg_turnaround_sec: avgTurnaroundSec,
      utilization_risk: utilizationRisk,
      last_seen_utc: a.last_seen_utc,
      model_label: 'Deterministic Ranking Baseline (P1 Experimental)',
    };
  });
}

export function createUtilizationRecommendation(params: {
  requestedBy: string;
  assetType: string;
  quantityRequested: number;
  targetZoneName: string;
  targetTimeUtc: string;
  maxDwellConstraintSec: number;
  notes?: string;
  dataMode: DataMode;
}) {
  const metrics = computeAssetUtilizationMetrics(params.dataMode);

  const candidates = metrics
    .filter((m) => params.assetType === 'All' || m.asset_type === params.assetType)
    .map((m) => {
      // Deterministic ranking score: prefer available / under-utilized carts, penalize anomalies & dwell violations
      let score = 50;
      if (m.availability_status === 'Available for Dispatch') score += 32;
      else if (m.availability_status === 'Staged / Idle') score += 18;
      else if (m.availability_status === 'Busy in Workflow') score -= 12;
      else score -= 45; // Hold (Anomaly)

      if (m.current_zone === params.targetZoneName) score += 12;
      if (m.utilization_risk === 'Under-utilized') score += 14;
      if (m.utilization_risk === 'Over-utilized') score -= 18;
      if (m.current_dwell_sec > params.maxDwellConstraintSec) score -= 20;

      const boundedScore = Math.max(0, Math.min(100, Math.round(score)));
      const rationale =
        m.availability_status === 'Hold (Anomaly)'
          ? 'Excluded / penalized due to open anomaly status'
          : `${m.availability_status} in ${m.current_zone}; utilization ${m.current_utilization_pct}%, idle ${m.idle_duration_sec}s`;

      return {
        asset_id: m.asset_id,
        name: m.name,
        asset_type: m.asset_type,
        current_zone: m.current_zone,
        availability_status: m.availability_status,
        idle_duration_sec: m.idle_duration_sec,
        utilization_pct: m.current_utilization_pct,
        score: boundedScore,
        rationale,
      };
    })
    .sort((a, b) => b.score - a.score);

  const selectedIds = candidates
    .filter((c) => c.availability_status !== 'Hold (Anomaly)')
    .slice(0, Math.max(1, params.quantityRequested))
    .map((c) => c.asset_id);

  const requestUid = `REQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO utilization_recommendations (request_uid, requested_by, asset_type, quantity_requested, target_zone_name, target_time_utc, max_dwell_constraint_sec, ranked_candidates_json, selected_asset_ids_json, model_version, status, notes, data_mode, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'utilization-ranker-v0.8 (Baseline)', 'Pending Approval', ?, ?, ?)`
  ).run(
    requestUid,
    params.requestedBy,
    params.assetType,
    params.quantityRequested,
    params.targetZoneName,
    params.targetTimeUtc,
    params.maxDwellConstraintSec,
    JSON.stringify(candidates),
    JSON.stringify(selectedIds),
    params.notes || '',
    params.dataMode,
    now
  );

  return {
    request_uid: requestUid,
    ranked_candidates: candidates,
    selected_asset_ids: selectedIds,
    status: 'Pending Approval',
  };
}

export function computeRouteRecommendation(params: {
  fromZoneName: string;
  toZoneName: string;
  dataMode: DataMode;
}) {
  const zones = db
    .prepare("SELECT id, name, status FROM zones WHERE data_mode = ?")
    .all(params.dataMode) as Array<{ id: number; name: string; status: string }>;
  const zoneByName = new Map(zones.map((z) => [z.name, z]));

  const edges = db
    .prepare(
      `SELECT re.*, fz.name as from_name, tz.name as to_name
       FROM route_edges re
       JOIN zones fz ON fz.id = re.from_zone_id
       JOIN zones tz ON tz.id = re.to_zone_id
       WHERE re.data_mode = ?`
    )
    .all(params.dataMode) as Array<{
    id: number;
    from_zone_id: number;
    to_zone_id: number;
    from_name: string;
    to_name: string;
    distance_meters: number;
    base_travel_sec: number;
    is_available: number;
    is_maintenance: number;
    congestion_penalty_sec: number;
    notes: string;
  }>;

  // Step 1: Travel-time estimation module (separated from graph optimization)
  const historyRows = db
    .prepare('SELECT from_zone_id, to_zone_id, observed_travel_sec FROM route_travel_time_history WHERE data_mode = ?')
    .all(params.dataMode) as Array<{ from_zone_id: number; to_zone_id: number; observed_travel_sec: number }>;

  const liveOccupancy = db
    .prepare('SELECT current_zone_id, COUNT(*) as cnt FROM assets WHERE data_mode = ? GROUP BY current_zone_id')
    .all(params.dataMode) as Array<{ current_zone_id: number | null; cnt: number }>;
  const occMap = new Map<number, number>();
  for (const r of liveOccupancy) {
    if (r.current_zone_id !== null) occMap.set(r.current_zone_id, r.cnt);
  }

  const estimatedEdges = edges.map((e) => {
    const samples = historyRows.filter((h) => h.from_zone_id === e.from_zone_id && h.to_zone_id === e.to_zone_id);
    const empiricalSec =
      samples.length >= 3
        ? Math.round(samples.reduce((s, v) => s + v.observed_travel_sec, 0) / samples.length)
        : e.base_travel_sec;
    const destOcc = occMap.get(e.to_zone_id) || 0;
    const dynamicCongestionPenalty = destOcc >= 3 ? (destOcc - 2) * 28 : 0;
    const totalCostSec = empiricalSec + e.congestion_penalty_sec + dynamicCongestionPenalty;
    const feasible = e.is_available === 1 && e.is_maintenance === 0 && zoneByName.get(e.to_name)?.status === 'Active';

    return {
      ...e,
      sample_count: samples.length,
      estimated_travel_sec: totalCostSec,
      dynamic_congestion_penalty_sec: dynamicCongestionPenalty,
      feasible,
    };
  });

  // Step 2: Deterministic Constrained Dijkstra Optimizer
  const feasibleEdges = estimatedEdges.filter((e) => e.feasible);
  const runDijkstra = (start: string, goal: string) => {
    const nodes = new Set<string>([start, goal]);
    for (const e of feasibleEdges) {
      nodes.add(e.from_name);
      nodes.add(e.to_name);
    }
    const dist = new Map<string, number>();
    const prev = new Map<string, string>();
    for (const n of nodes) dist.set(n, Infinity);
    dist.set(start, 0);

    const unvisited = new Set(nodes);
    while (unvisited.size > 0) {
      let u: string | null = null;
      let minD = Infinity;
      for (const n of unvisited) {
        const d = dist.get(n) ?? Infinity;
        if (d < minD) {
          minD = d;
          u = n;
        }
      }
      if (!u || minD === Infinity || u === goal) break;
      unvisited.delete(u);

      for (const e of feasibleEdges.filter((x) => x.from_name === u)) {
        const alt = minD + e.estimated_travel_sec;
        if (alt < (dist.get(e.to_name) ?? Infinity)) {
          dist.set(e.to_name, alt);
          prev.set(e.to_name, u);
        }
      }
    }

    const totalSec = dist.get(goal) ?? Infinity;
    if (totalSec === Infinity) return { reachable: false, path: [] as string[], totalSec: null as number | null };
    const path: string[] = [];
    let cur: string | undefined = goal;
    while (cur) {
      path.unshift(cur);
      cur = prev.get(cur);
    }
    return { reachable: true, path, totalSec: Math.round(totalSec) };
  };

  const recommended = runDijkstra(params.fromZoneName, params.toZoneName);

  // Baseline fixed workflow route comparison
  const baselinePath =
    params.fromZoneName === 'Receiving' && params.toZoneName === 'Dispatch'
      ? ['Receiving', 'Storage', 'Dispatch']
      : [params.fromZoneName, params.toZoneName];

  let baselineSec = 0;
  let baselineFeasible = true;
  for (let i = 0; i < baselinePath.length - 1; i++) {
    const edge = estimatedEdges.find((e) => e.from_name === baselinePath[i] && e.to_name === baselinePath[i + 1]);
    if (!edge || !edge.feasible) {
      baselineFeasible = false;
      break;
    }
    baselineSec += edge.estimated_travel_sec;
  }

  const timeSavingsSec =
    recommended.reachable && recommended.totalSec !== null && baselineFeasible
      ? Math.round(baselineSec - recommended.totalSec)
      : null;

  return {
    from_zone: params.fromZoneName,
    to_zone: params.toZoneName,
    recommended_route: recommended.path,
    recommended_estimated_sec: recommended.totalSec,
    recommended_reachable: recommended.reachable,
    baseline_route: baselinePath,
    baseline_estimated_sec: baselineFeasible ? Math.round(baselineSec) : null,
    baseline_feasible: baselineFeasible,
    estimated_time_savings_sec: timeSavingsSec,
    travel_time_samples_count: historyRows.length,
    is_illustrative: historyRows.length < 10,
    status_label:
      historyRows.length < 10
        ? 'Illustrative / Baseline Graph (Insufficient historical traversal samples < 10)'
        : 'P1 Experimental Graph Optimizer',
    edges: estimatedEdges,
  };
}
