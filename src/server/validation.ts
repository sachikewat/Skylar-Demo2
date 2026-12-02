import crypto from 'crypto';
import { db } from './db.ts';
import type { DataMode, UnifiedAssetAnalyticsResponse, ZoneAccuracyReport } from '../types/index.ts';

export interface GroundTruthFilter {
  sessionId?: string;
  assetId?: string;
  gatewayId?: string;
  zoneName?: string;
  scenario?: string;
  fromUtc?: string;
  toUtc?: string;
}

export function splitBySessionChronological<T extends { session_id: string; ts_utc?: string; entry_ts_utc?: string }>(
  items: T[]
): { train: T[]; val: T[]; test: T[] } {
  const bySession = new Map<string, T[]>();
  for (const item of items) {
    const arr = bySession.get(item.session_id) || [];
    arr.push(item);
    bySession.set(item.session_id, arr);
  }

  // Sort sessions chronologically by earliest record so there is zero leakage across train/val/test
  const orderedSessions = Array.from(bySession.entries()).sort((a, b) => {
    const ta = new Date(a[1][0].entry_ts_utc || a[1][0].ts_utc || 0).getTime();
    const tb = new Date(b[1][0].entry_ts_utc || b[1][0].ts_utc || 0).getTime();
    return ta - tb;
  });

  if (orderedSessions.length === 0) return { train: [], val: [], test: [] };
  if (orderedSessions.length === 1) {
    // Only one session exists — keep on test split without leaking into train
    return { train: [], val: [], test: orderedSessions[0][1] };
  }
  if (orderedSessions.length === 2) {
    return { train: orderedSessions[0][1], val: [], test: orderedSessions[1][1] };
  }

  const n = orderedSessions.length;
  const trainCut = Math.max(1, Math.floor(n * 0.6));
  const valCut = Math.max(trainCut + 1, Math.floor(n * 0.8));

  const train = orderedSessions.slice(0, trainCut).flatMap((s) => s[1]);
  const val = orderedSessions.slice(trainCut, valCut).flatMap((s) => s[1]);
  const test = orderedSessions.slice(valCut).flatMap((s) => s[1]);
  return { train, val, test };
}

export function computeZoneInferenceValidation(dataMode: DataMode, filter: GroundTruthFilter = {}): ZoneAccuracyReport {
  const zonesRows = db
    .prepare("SELECT id, name FROM zones WHERE data_mode = ? AND status = 'Active' ORDER BY id ASC")
    .all(dataMode) as Array<{ id: number; name: string }>;
  const zoneNames = zonesRows.map((z) => z.name);
  if (!zoneNames.includes('Unknown')) zoneNames.push('Unknown');

  let sql = `
    SELECT o.*, s.scenario, s.gateways_status_json
    FROM ground_truth_observations o
    JOIN ground_truth_sessions s ON s.session_id = o.session_id
    WHERE o.data_mode = ?
  `;
  const params: unknown[] = [dataMode];

  if (filter.sessionId && filter.sessionId !== 'ALL') {
    sql += ' AND o.session_id = ?';
    params.push(filter.sessionId);
  }
  if (filter.assetId && filter.assetId !== 'ALL') {
    sql += ' AND o.asset_id = ?';
    params.push(filter.assetId);
  }
  if (filter.zoneName && filter.zoneName !== 'ALL') {
    sql += ' AND o.actual_zone_name = ?';
    params.push(filter.zoneName);
  }
  if (filter.scenario && filter.scenario !== 'ALL') {
    sql += ' AND s.scenario = ?';
    params.push(filter.scenario);
  }
  if (filter.fromUtc) {
    sql += ' AND o.entry_ts_utc >= ?';
    params.push(filter.fromUtc);
  }
  if (filter.toUtc) {
    sql += ' AND o.entry_ts_utc <= ?';
    params.push(filter.toUtc);
  }

  sql += ' ORDER BY o.entry_ts_utc ASC';
  const gtObs = db.prepare(sql).all(...params) as Array<{
    id: number;
    session_id: string;
    asset_id: string;
    actual_zone_name: string;
    entry_ts_utc: string;
    exit_ts_utc: string | null;
    gateways_status_json: string;
  }>;

  if (gtObs.length === 0) {
    return {
      status: 'Not evaluated',
      sample_count: 0,
      overall_accuracy: null,
      correct_count: 0,
      incorrect_count: 0,
      unknown_count: 0,
      gateway_availability_pct: null,
      zones: zoneNames,
      confusion_matrix: zoneNames.map(() => zoneNames.map(() => 0)),
      per_zone_metrics: zoneNames
        .filter((z) => z !== 'Unknown')
        .map((z) => ({ zone: z, support: 0, precision: null, recall: null, f1: null })),
      note: 'No ground-truth observations recorded for the selected filters.',
    };
  }

  // Ensure any zone mentioned in ground truth is included in confusion matrix axes
  for (const obs of gtObs) {
    if (!zoneNames.includes(obs.actual_zone_name)) {
      zoneNames.splice(zoneNames.length - 1, 0, obs.actual_zone_name);
    }
  }

  const idxMap = new Map<string, number>(zoneNames.map((z, i) => [z, i]));
  const matrix: number[][] = zoneNames.map(() => zoneNames.map(() => 0));

  let correctCount = 0;
  let incorrectCount = 0;
  let unknownCount = 0;
  let onlineGwSamples = 0;
  let totalGwSlots = 0;

  for (const obs of gtObs) {
    const entryMs = new Date(obs.entry_ts_utc).getTime();
    const exitMs = obs.exit_ts_utc ? new Date(obs.exit_ts_utc).getTime() : entryMs + 30_000;
    const winStart = new Date(entryMs - 20_000).toISOString();
    const winEnd = new Date(exitMs + 20_000).toISOString();

    let evSql = `
      SELECT n.estimated_zone_id, z.name as estimated_zone_name, n.zone_confidence, n.gateway_id, n.ts_utc
      FROM normalized_events n
      LEFT JOIN zones z ON z.id = n.estimated_zone_id
      WHERE n.asset_id = ? AND n.data_mode = ? AND n.ts_utc BETWEEN ? AND ?
    `;
    const evParams: unknown[] = [obs.asset_id, dataMode, winStart, winEnd];
    if (filter.gatewayId && filter.gatewayId !== 'ALL') {
      evSql += ' AND n.gateway_id = ?';
      evParams.push(filter.gatewayId);
    }

    const candidates = db.prepare(evSql).all(...evParams) as Array<{
      estimated_zone_name: string | null;
      zone_confidence: number;
      ts_utc: string;
    }>;

    // Pick closest or highest-confidence inferred event inside the window
    let predictedZone = 'Unknown';
    if (candidates.length > 0) {
      const sorted = [...candidates].sort((a, b) => {
        const da = Math.abs(new Date(a.ts_utc).getTime() - entryMs);
        const dbDiff = Math.abs(new Date(b.ts_utc).getTime() - entryMs);
        return da - dbDiff;
      });
      const best = sorted[0];
      if (best.estimated_zone_name && best.zone_confidence >= 0.4) {
        predictedZone = best.estimated_zone_name;
      }
    }

    if (predictedZone !== 'Unknown' && !zoneNames.includes(predictedZone)) {
      zoneNames.splice(zoneNames.length - 1, 0, predictedZone);
      for (const row of matrix) row.splice(row.length - 1, 0, 0);
      matrix.splice(matrix.length - 1, 0, zoneNames.map(() => 0));
      zoneNames.forEach((z, i) => idxMap.set(z, i));
    }

    const actualIdx = idxMap.get(obs.actual_zone_name) ?? idxMap.get('Unknown')!;
    const predIdx = idxMap.get(predictedZone) ?? idxMap.get('Unknown')!;
    matrix[actualIdx][predIdx] += 1;

    if (predictedZone === 'Unknown') {
      unknownCount += 1;
    } else if (predictedZone === obs.actual_zone_name) {
      correctCount += 1;
    } else {
      incorrectCount += 1;
    }

    try {
      const gwMap = JSON.parse(obs.gateways_status_json || '{}') as Record<string, string>;
      const entries = Object.values(gwMap);
      if (entries.length > 0) {
        totalGwSlots += entries.length;
        onlineGwSamples += entries.filter((v) => String(v).toLowerCase() === 'online').length;
      }
    } catch {
      // ignore malformed gateway status JSON
    }
  }

  const totalSamples = gtObs.length;
  const overallAccuracy = totalSamples > 0 ? Number((correctCount / totalSamples).toFixed(4)) : null;
  const gatewayAvailabilityPct =
    totalGwSlots > 0 ? Number(((onlineGwSamples / totalGwSlots) * 100).toFixed(1)) : null;

  const perZoneMetrics = zoneNames
    .filter((z) => z !== 'Unknown')
    .map((z) => {
      const i = idxMap.get(z)!;
      const tp = matrix[i][i];
      const support = matrix[i].reduce((s, v) => s + v, 0);
      const predictedTotal = matrix.reduce((s, row) => s + row[i], 0);
      const precision = predictedTotal > 0 ? Number((tp / predictedTotal).toFixed(4)) : null;
      const recall = support > 0 ? Number((tp / support).toFixed(4)) : null;
      const f1 =
        precision !== null && recall !== null && precision + recall > 0
          ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4))
          : null;
      return { zone: z, support, precision, recall, f1 };
    });

  return {
    status: 'Evaluated',
    sample_count: totalSamples,
    overall_accuracy: overallAccuracy,
    correct_count: correctCount,
    incorrect_count: incorrectCount,
    unknown_count: unknownCount,
    gateway_availability_pct: gatewayAvailabilityPct,
    zones: zoneNames,
    confusion_matrix: matrix,
    per_zone_metrics: perZoneMetrics,
  };
}

export function getGatewayFailureComparison(dataMode: DataMode) {
  const normalSessions = db
    .prepare(
      `SELECT session_id FROM ground_truth_sessions
       WHERE data_mode = ? AND (failure_conditions = '' OR lower(failure_conditions) IN ('none', 'normal', 'normal_operation'))`
    )
    .all(dataMode) as Array<{ session_id: string }>;

  const degradedSessions = db
    .prepare(
      `SELECT session_id FROM ground_truth_sessions
       WHERE data_mode = ? AND failure_conditions != '' AND lower(failure_conditions) NOT IN ('none', 'normal', 'normal_operation')`
    )
    .all(dataMode) as Array<{ session_id: string }>;

  const evalSubset = (sessionIds: Array<{ session_id: string }>) => {
    if (sessionIds.length === 0) {
      return {
        status: 'Not evaluated' as const,
        session_count: 0,
        sample_count: 0,
        accuracy: null,
        unknown_rate: null,
        avg_confidence: null,
      };
    }
    let total = 0;
    let correct = 0;
    let unknown = 0;
    for (const s of sessionIds) {
      const rep = computeZoneInferenceValidation(dataMode, { sessionId: s.session_id });
      total += rep.sample_count;
      correct += rep.correct_count;
      unknown += rep.unknown_count;
    }
    return {
      status: total > 0 ? ('Evaluated' as const) : ('Not evaluated' as const),
      session_count: sessionIds.length,
      sample_count: total,
      accuracy: total > 0 ? Number((correct / total).toFixed(4)) : null,
      unknown_rate: total > 0 ? Number((unknown / total).toFixed(4)) : null,
      avg_confidence: null as number | null,
    };
  };

  // Also summarize live/demo gateway resilience health
  const gwStats = db
    .prepare(
      `SELECT g.gateway_id, g.status, p.total_packets, p.duplicate_packets, p.out_of_order_packets, p.missing_packet_events, p.avg_observation_delay_ms, p.adjacent_interference_events
       FROM gateways g LEFT JOIN packet_quality_metrics p ON p.gateway_id = g.gateway_id AND p.data_mode = g.data_mode
       WHERE g.data_mode = ?`
    )
    .all(dataMode);

  return {
    normal_condition: evalSubset(normalSessions),
    gateway_failure_condition: evalSubset(degradedSessions),
    gateway_packet_summary: gwStats,
  };
}

export function evaluateEtaHistory(dataMode: DataMode) {
  const matched = db
    .prepare(
      `SELECT e.*, z.name as zone_name
       FROM eta_prediction_history e
       LEFT JOIN zones z ON z.id = e.current_zone_id
       WHERE e.data_mode = ? AND e.matched_dispatch_id IS NOT NULL AND e.actual_remaining_sec IS NOT NULL
       ORDER BY e.predicted_at_utc DESC LIMIT 300`
    )
    .all(dataMode) as Array<{
    id: number;
    asset_id: string;
    zone_name: string | null;
    predicted_dispatch_sec: number;
    interval_low_sec: number;
    interval_high_sec: number;
    actual_remaining_sec: number;
    abs_error_sec: number;
    model_version: string;
    quantile_method: string;
    predicted_at_utc: string;
  }>;

  if (matched.length === 0) {
    return {
      status: 'Not evaluated' as const,
      sample_count: 0,
      mae_sec: null,
      mape_pct: null,
      interval_coverage_pct: null,
      avg_interval_width_sec: null,
      pairs: [],
      note: 'No completed asset dispatches matched against historical ETA predictions yet.',
    };
  }

  let sumAbsErr = 0;
  let sumApe = 0;
  let apeCount = 0;
  let coveredCount = 0;
  let sumWidth = 0;

  for (const m of matched) {
    sumAbsErr += m.abs_error_sec ?? Math.abs(m.actual_remaining_sec - m.predicted_dispatch_sec);
    if (m.actual_remaining_sec > 15) {
      sumApe += Math.abs(m.actual_remaining_sec - m.predicted_dispatch_sec) / m.actual_remaining_sec;
      apeCount += 1;
    }
    if (m.actual_remaining_sec >= m.interval_low_sec && m.actual_remaining_sec <= m.interval_high_sec) {
      coveredCount += 1;
    }
    sumWidth += Math.max(0, m.interval_high_sec - m.interval_low_sec);
  }

  return {
    status: 'Evaluated' as const,
    sample_count: matched.length,
    mae_sec: Number((sumAbsErr / matched.length).toFixed(1)),
    mape_pct: apeCount > 0 ? Number(((sumApe / apeCount) * 100).toFixed(1)) : null,
    interval_coverage_pct: Number(((coveredCount / matched.length) * 100).toFixed(1)),
    avg_interval_width_sec: Number((sumWidth / matched.length).toFixed(1)),
    pairs: matched.slice(0, 60).map((m) => ({
      asset_id: m.asset_id,
      zone: m.zone_name,
      predicted_sec: m.predicted_dispatch_sec,
      actual_sec: m.actual_remaining_sec,
      interval_low_sec: m.interval_low_sec,
      interval_high_sec: m.interval_high_sec,
      abs_error_sec: m.abs_error_sec,
      model_version: m.model_version,
      predicted_at_utc: m.predicted_at_utc,
    })),
  };
}

export function evaluateRouteAnomalyModels(dataMode: DataMode, filter: GroundTruthFilter = {}) {
  let sql = `
    SELECT l.*, s.scenario
    FROM ground_truth_labels l
    JOIN ground_truth_sessions s ON s.session_id = l.session_id
    WHERE l.data_mode = ?
  `;
  const params: unknown[] = [dataMode];
  if (filter.sessionId && filter.sessionId !== 'ALL') {
    sql += ' AND l.session_id = ?';
    params.push(filter.sessionId);
  }
  if (filter.scenario && filter.scenario !== 'ALL') {
    sql += ' AND s.scenario = ?';
    params.push(filter.scenario);
  }

  const labels = db.prepare(sql).all(...params) as Array<{
    id: number;
    session_id: string;
    asset_id: string;
    anomaly_category: string;
    is_anomaly: number;
    start_ts_utc: string;
    end_ts_utc: string | null;
  }>;

  const grouped = splitBySessionChronological(
    labels.map((l) => ({ ...l, ts_utc: l.start_ts_utc }))
  );

  if (labels.length === 0) {
    return {
      status: 'Not evaluated' as const,
      sample_count: 0,
      train_count: 0,
      val_count: 0,
      test_count: 0,
      models: [
        { model_version: 'rules-v1.0', precision: null, recall: null, f1: null, false_alerts_per_hr: null, avg_detection_delay_sec: null },
        { model_version: 'markov-seq-v1.2', precision: null, recall: null, f1: null, false_alerts_per_hr: null, avg_detection_delay_sec: null },
      ],
      per_category: [],
      note: 'No ground-truth anomaly labels available for evaluation.',
    };
  }

  const evalSet = grouped.test.length > 0 ? grouped.test : labels;
  const threshold = 60;

  const evaluateModel = (modelKey: 'rules-v1.0' | 'markov-seq-v1.2') => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    const delaysSec: number[] = [];

    for (const lbl of evalSet) {
      const startMs = new Date(lbl.start_ts_utc).getTime();
      const endMs = lbl.end_ts_utc ? new Date(lbl.end_ts_utc).getTime() : startMs + 60_000;
      const winStart = new Date(startMs - 15_000).toISOString();
      const winEnd = new Date(endMs + 30_000).toISOString();

      const detected = db
        .prepare(
          `SELECT detection_ts_utc, anomaly_score, rules_score, markov_score
           FROM anomalies
           WHERE asset_id = ? AND data_mode = ? AND detection_ts_utc BETWEEN ? AND ?
           ORDER BY detection_ts_utc ASC`
        )
        .all(lbl.asset_id, dataMode, winStart, winEnd) as Array<{
        detection_ts_utc: string;
        anomaly_score: number;
        rules_score: number;
        markov_score: number;
      }>;

      const flagged = detected.find((d) =>
        modelKey === 'rules-v1.0' ? d.rules_score >= threshold : d.anomaly_score >= threshold
      );
      const isActualAnom = lbl.is_anomaly === 1;

      if (isActualAnom && flagged) {
        tp += 1;
        delaysSec.push(Math.max(0, Math.round((new Date(flagged.detection_ts_utc).getTime() - startMs) / 1000)));
      } else if (isActualAnom && !flagged) {
        fn += 1;
      } else if (!isActualAnom && flagged) {
        fp += 1;
      }
    }

    const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : null;
    const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4))
        : null;
    const totalHours = Math.max(0.25, evalSet.length * (1 / 12));
    const falseAlertsPerHr = Number((fp / totalHours).toFixed(2));
    const avgDelay =
      delaysSec.length > 0
        ? Number((delaysSec.reduce((s, d) => s + d, 0) / delaysSec.length).toFixed(1))
        : null;

    return { model_version: modelKey, tp, fp, fn, precision, recall, f1, false_alerts_per_hr: falseAlertsPerHr, avg_detection_delay_sec: avgDelay };
  };

  // Per-category breakdown
  const categories = Array.from(new Set(evalSet.map((l) => l.anomaly_category)));
  const perCategory = categories.map((cat) => {
    const subset = evalSet.filter((l) => l.anomaly_category === cat);
    let matched = 0;
    for (const lbl of subset) {
      const startMs = new Date(lbl.start_ts_utc).getTime();
      const endMs = lbl.end_ts_utc ? new Date(lbl.end_ts_utc).getTime() : startMs + 60_000;
      const found = db
        .prepare(
          `SELECT id FROM anomalies WHERE asset_id = ? AND data_mode = ? AND detection_ts_utc BETWEEN ? AND ? LIMIT 1`
        )
        .get(lbl.asset_id, dataMode, new Date(startMs - 15_000).toISOString(), new Date(endMs + 30_000).toISOString());
      if ((lbl.is_anomaly === 1 && found) || (lbl.is_anomaly === 0 && !found)) matched += 1;
    }
    return {
      category: cat,
      support: subset.length,
      match_rate: Number((matched / subset.length).toFixed(4)),
    };
  });

  return {
    status: 'Evaluated' as const,
    sample_count: evalSet.length,
    train_count: grouped.train.length,
    val_count: grouped.val.length,
    test_count: grouped.test.length,
    models: [evaluateModel('rules-v1.0'), evaluateModel('markov-seq-v1.2')],
    per_category: perCategory,
  };
}

export function runAndPersistEvaluation(
  domain: 'zone_inference' | 'route_anomaly' | 'eta_prediction' | 'congestion_forecast' | 'route_optimization',
  dataMode: DataMode,
  filter: GroundTruthFilter = {}
) {
  const evalUid = `EVAL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const dataSource = dataMode === 'DEMO' ? 'demo_simulator_ground_truth' : 'live_physical_ground_truth';
  let status: 'Evaluated' | 'Not evaluated' | 'Insufficient data' = 'Not evaluated';
  let modelVersion = 'unknown';
  let sampleCount = 0;
  let trainCount = 0;
  let valCount = 0;
  let testCount = 0;
  let report: Record<string, unknown> = {};
  const metricsToStore: Array<{ name: string; scope: string; value: number | null; unit: string }> = [];

  if (domain === 'zone_inference') {
    modelVersion = 'rssi-softmax-v1.2';
    const rep = computeZoneInferenceValidation(dataMode, filter);
    status = rep.status;
    sampleCount = rep.sample_count;
    testCount = rep.sample_count;
    report = rep as unknown as Record<string, unknown>;
    if (rep.overall_accuracy !== null) {
      metricsToStore.push({ name: 'accuracy', scope: 'overall', value: rep.overall_accuracy, unit: 'ratio' });
    }
    if (rep.gateway_availability_pct !== null) {
      metricsToStore.push({ name: 'gateway_availability', scope: 'overall', value: rep.gateway_availability_pct, unit: '%' });
    }
  } else if (domain === 'route_anomaly') {
    modelVersion = 'markov-seq-v1.2 vs rules-v1.0';
    const rep = evaluateRouteAnomalyModels(dataMode, filter);
    status = rep.status;
    sampleCount = rep.sample_count;
    trainCount = rep.train_count;
    valCount = rep.val_count;
    testCount = rep.test_count;
    report = rep as unknown as Record<string, unknown>;
    for (const m of rep.models) {
      if (m.f1 !== null) metricsToStore.push({ name: 'f1', scope: m.model_version, value: m.f1, unit: 'ratio' });
      if (m.precision !== null) metricsToStore.push({ name: 'precision', scope: m.model_version, value: m.precision, unit: 'ratio' });
      if (m.recall !== null) metricsToStore.push({ name: 'recall', scope: m.model_version, value: m.recall, unit: 'ratio' });
    }
  } else if (domain === 'eta_prediction') {
    const rep = evaluateEtaHistory(dataMode);
    const completedCount = (
      db.prepare('SELECT COUNT(*) as c FROM actual_dispatch_records WHERE data_mode = ?').get(dataMode) as { c: number }
    ).c;
    modelVersion = completedCount >= 10 ? 'eta-quantile-reg-v2.0' : 'eta-baseline-v1.1';
    status = rep.status;
    sampleCount = rep.sample_count;
    testCount = rep.sample_count;
    report = rep as unknown as Record<string, unknown>;
    if (rep.mae_sec !== null) metricsToStore.push({ name: 'mae', scope: 'overall', value: rep.mae_sec, unit: 'sec' });
    if (rep.mape_pct !== null) metricsToStore.push({ name: 'mape', scope: 'overall', value: rep.mape_pct, unit: '%' });
    if (rep.interval_coverage_pct !== null) {
      metricsToStore.push({ name: 'interval_coverage', scope: 'overall', value: rep.interval_coverage_pct, unit: '%' });
    }
  } else if (domain === 'congestion_forecast') {
    modelVersion = 'congestion-queue-v0.9';
    const snaps = db
      .prepare('SELECT COUNT(*) as c FROM congestion_predictions WHERE data_mode = ?')
      .get(dataMode) as { c: number };
    const gtObsCount = (
      db.prepare('SELECT COUNT(*) as c FROM ground_truth_observations WHERE data_mode = ?').get(dataMode) as { c: number }
    ).c;
    sampleCount = gtObsCount;
    status = gtObsCount >= 5 && snaps.c > 0 ? 'Insufficient data' : 'Not evaluated';
    report = {
      status,
      snapshot_count: snaps.c,
      ground_truth_count: gtObsCount,
      note: 'Congestion forecasts are labeled P1 Experimental; prospective 5m/10m ground-truth occupancy validation pending shift baseline.',
    };
  } else {
    modelVersion = 'dijkstra-travel-v0.5';
    const edgeSamples = (
      db.prepare('SELECT COUNT(*) as c FROM route_travel_time_history WHERE data_mode = ?').get(dataMode) as { c: number }
    ).c;
    sampleCount = edgeSamples;
    status = edgeSamples >= 10 ? 'Evaluated' : 'Not evaluated';
    const avgObserved =
      edgeSamples > 0
        ? (
            db
              .prepare('SELECT AVG(observed_travel_sec) as avg_t FROM route_travel_time_history WHERE data_mode = ?')
              .get(dataMode) as { avg_t: number }
          ).avg_t
        : null;
    report = {
      status,
      sample_count: edgeSamples,
      avg_observed_edge_travel_sec: avgObserved !== null ? Number(avgObserved.toFixed(1)) : null,
      note:
        edgeSamples < 10
          ? 'Not evaluated — requires >= 10 completed edge traversal records for route optimization trial comparison.'
          : 'Evaluated against observed inter-zone travel durations (P1 Experimental).',
    };
    if (avgObserved !== null && status === 'Evaluated') {
      metricsToStore.push({ name: 'avg_edge_travel_sec', scope: 'overall', value: Number(avgObserved.toFixed(1)), unit: 'sec' });
    }
  }

  db.prepare(
    `INSERT INTO model_evaluation_runs (eval_uid, evaluation_domain, model_version, dataset_version, session_filter, scenario, data_source, train_count, val_count, test_count, sample_count, status, report_json, data_mode, trained_at_utc, evaluated_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    evalUid,
    domain,
    modelVersion,
    `${dataMode.toLowerCase()}-dataset-v1`,
    filter.sessionId || 'ALL',
    filter.scenario || 'ALL',
    dataSource,
    trainCount,
    valCount,
    testCount,
    sampleCount,
    status,
    JSON.stringify(report),
    dataMode,
    now,
    now
  );

  const insMetric = db.prepare(
    `INSERT INTO model_metrics (eval_uid, metric_name, metric_scope, metric_value, metric_unit, details_json, data_mode)
     VALUES (?, ?, ?, ?, ?, '{}', ?)`
  );
  for (const m of metricsToStore) {
    insMetric.run(evalUid, m.name, m.scope, m.value, m.unit, dataMode);
  }

  return {
    eval_uid: evalUid,
    evaluation_domain: domain,
    model_version: modelVersion,
    dataset_version: `${dataMode.toLowerCase()}-dataset-v1`,
    session_filter: filter.sessionId || 'ALL',
    scenario: filter.scenario || 'ALL',
    data_source: dataSource,
    train_count: trainCount,
    val_count: valCount,
    test_count: testCount,
    sample_count: sampleCount,
    status,
    report,
    evaluated_at_utc: now,
  };
}

export function getUnifiedAssetAnalytics(assetId: string, dataMode: DataMode): UnifiedAssetAnalyticsResponse | null {
  const asset = db
    .prepare(
      `SELECT a.*, z.name as current_zone_name,
              s.zone_probabilities_json, s.confidence as state_confidence, s.location_uncertainty as state_uncertainty,
              s.uncertainty_reason as state_uncertainty_reason,
              e.predicted_dispatch_sec, e.interval_low_sec, e.interval_high_sec, e.delay_risk, e.model_version as eta_model_version,
              cp.congestion_risk as zone_congestion_level, cp.model_version as congestion_model_version
       FROM assets a
       LEFT JOIN zones z ON z.id = a.current_zone_id
       LEFT JOIN asset_zone_states s ON s.asset_id = a.asset_id AND s.data_mode = a.data_mode
       LEFT JOIN eta_predictions e ON e.asset_id = a.asset_id AND e.data_mode = a.data_mode
       LEFT JOIN congestion_predictions cp ON cp.zone_id = a.current_zone_id AND cp.data_mode = a.data_mode
         AND cp.id = (SELECT MAX(id) FROM congestion_predictions WHERE zone_id = a.current_zone_id AND data_mode = a.data_mode)
       WHERE a.asset_id = ? AND a.data_mode = ?`
    )
    .get(assetId, dataMode) as Record<string, unknown> | undefined;

  if (!asset) return null;

  const wf = asset.assigned_workflow_id
    ? (db.prepare('SELECT expected_sequence_json FROM workflows WHERE id = ?').get(asset.assigned_workflow_id) as
        | { expected_sequence_json: string }
        | undefined)
    : undefined;
  let expectedRoute: string[] = [];
  if (wf?.expected_sequence_json) {
    try {
      expectedRoute = JSON.parse(wf.expected_sequence_json) as string[];
    } catch {
      expectedRoute = [];
    }
  }
  const recentMoves = db
    .prepare(
      `SELECT z.name as to_zone_name FROM movement_history mh
       LEFT JOIN zones z ON z.id = mh.to_zone_id
       WHERE mh.asset_id = ? AND mh.data_mode = ?
       ORDER BY mh.transition_ts_utc ASC LIMIT 12`
    )
    .all(assetId, dataMode) as Array<{ to_zone_name: string | null }>;
  const actualRoute = recentMoves.map((m) => m.to_zone_name).filter((n): n is string => Boolean(n));
  const openAnomalies = db
    .prepare(
      `SELECT anomaly_type, explanation FROM anomalies
       WHERE asset_id = ? AND data_mode = ? AND status IN ('Open', 'Acknowledged', 'Under Investigation')
       ORDER BY detection_ts_utc DESC LIMIT 5`
    )
    .all(assetId, dataMode) as Array<{ anomaly_type: string; explanation: string }>;
  const track = {
    expected_route: expectedRoute,
    actual_route: actualRoute,
    detected_categories: openAnomalies.map((a) => a.anomaly_type),
  };

  const gwSummary = db
    .prepare(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN status = 'Online' THEN 1 ELSE 0 END) as online
       FROM gateways WHERE data_mode = ?`
    )
    .get(dataMode) as { total: number; online: number };

  const lastSeenUtc = (asset.last_seen_utc as string | null) ?? null;
  const ageSec = lastSeenUtc ? Math.max(0, Math.round((Date.now() - new Date(lastSeenUtc).getTime()) / 1000)) : null;
  const isStale = ageSec === null || ageSec > 30;
  const dwellSec = asset.zone_entered_at_utc
    ? Math.max(0, Math.round((Date.now() - new Date(String(asset.zone_entered_at_utc)).getTime()) / 1000))
    : null;

  let zoneProbs: Record<string, number> | null = null;
  if (asset.zone_probabilities_json) {
    try {
      const parsed = JSON.parse(String(asset.zone_probabilities_json)) as Record<string, number>;
      if (Object.keys(parsed).length > 0) zoneProbs = parsed;
    } catch {
      zoneProbs = null;
    }
  }

  // Shortest available route from current zone to Dispatch (P1)
  let recommendedRoute: string[] | null = null;
  if (asset.current_zone_name && asset.current_zone_name !== 'Dispatch') {
    const edges = db
      .prepare(
        `SELECT fz.name as from_name, tz.name as to_name, re.base_travel_sec, re.congestion_penalty_sec, re.is_available, re.is_maintenance
         FROM route_edges re
         JOIN zones fz ON fz.id = re.from_zone_id
         JOIN zones tz ON tz.id = re.to_zone_id
         WHERE re.data_mode = ? AND re.is_available = 1 AND re.is_maintenance = 0`
      )
      .all(dataMode) as Array<{ from_name: string; to_name: string; base_travel_sec: number; congestion_penalty_sec: number }>;

    if (edges.length > 0) {
      // Simple Dijkstra from current_zone_name to Dispatch
      const dist = new Map<string, number>();
      const prev = new Map<string, string>();
      const unvisited = new Set<string>([String(asset.current_zone_name)]);
      for (const e of edges) {
        unvisited.add(e.from_name);
        unvisited.add(e.to_name);
      }
      for (const n of unvisited) dist.set(n, Infinity);
      dist.set(String(asset.current_zone_name), 0);

      while (unvisited.size > 0) {
        let u: string | null = null;
        let best = Infinity;
        for (const n of unvisited) {
          const d = dist.get(n) ?? Infinity;
          if (d < best) {
            best = d;
            u = n;
          }
        }
        if (!u || best === Infinity || u === 'Dispatch') break;
        unvisited.delete(u);
        for (const e of edges.filter((x) => x.from_name === u)) {
          const alt = best + e.base_travel_sec + e.congestion_penalty_sec;
          if (alt < (dist.get(e.to_name) ?? Infinity)) {
            dist.set(e.to_name, alt);
            prev.set(e.to_name, u);
          }
        }
      }

      if ((dist.get('Dispatch') ?? Infinity) < Infinity) {
        const pathArr: string[] = [];
        let curr: string | undefined = 'Dispatch';
        while (curr) {
          pathArr.unshift(curr);
          curr = prev.get(curr);
        }
        recommendedRoute = pathArr;
      }
    }
  }

  return {
    asset_id: assetId,
    data_mode: dataMode,
    current_zone: (asset.current_zone_name as string | null) ?? null,
    zone_probabilities: zoneProbs,
    location_uncertainty: ((asset.state_uncertainty || asset.location_uncertainty || null) as
      | 'Low'
      | 'Medium'
      | 'High'
      | 'Critical'
      | null),
    dwell_sec: dwellSec,
    expected_route: track.expected_route.length > 0 ? track.expected_route : null,
    actual_route: track.actual_route.length > 0 ? track.actual_route : null,
    anomaly_score: typeof asset.anomaly_score === 'number' ? asset.anomaly_score : null,
    anomaly_score_type: 'uncalibrated_risk_index',
    anomaly_type: openAnomalies[0]?.anomaly_type ?? (track.detected_categories[0] ?? null),
    anomaly_reasons:
      openAnomalies.length > 0
        ? openAnomalies.map((a) => a.explanation)
        : track.detected_categories.length > 0
        ? track.detected_categories
        : [],
    eta_dispatch_sec:
      typeof asset.predicted_dispatch_sec === 'number' ? asset.predicted_dispatch_sec : null,
    eta_interval_low_sec:
      typeof asset.interval_low_sec === 'number' ? asset.interval_low_sec : null,
    eta_interval_high_sec:
      typeof asset.interval_high_sec === 'number' ? asset.interval_high_sec : null,
    delay_risk: (asset.delay_risk as 'Low' | 'Medium' | 'High' | null) ?? null,
    zone_congestion_level: (asset.zone_congestion_level as string | null) ?? null,
    recommended_route: recommendedRoute,
    gateway_health_summary: {
      online_count: gwSummary.online || 0,
      total_count: gwSummary.total || 0,
      degraded: (gwSummary.online || 0) < (gwSummary.total || 0) || gwSummary.total === 0,
      stale_reason: (asset.state_uncertainty_reason as string | null) ?? null,
    },
    model_versions: {
      zone_inference: 'rssi-softmax-v1.2',
      route_anomaly: 'markov-seq-v1.2 + rules-v1.0',
      eta_prediction: (asset.eta_model_version as string) || 'eta-baseline-v1.1',
      congestion_forecast: (asset.congestion_model_version as string) || 'congestion-queue-v0.9',
    },
    data_freshness: {
      last_seen_utc: lastSeenUtc,
      age_sec: ageSec,
      is_stale: isStale,
    },
    timestamp_utc: new Date().toISOString(),
  };
}
