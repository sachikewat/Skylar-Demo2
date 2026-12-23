import { db } from './db.ts';
import {
  MARKOV_MODEL_NAME,
  MARKOV_MODEL_VERSION,
  MARKOV_STATES,
  computeLaplaceMatrix,
  datasetSourceForMode,
  getMarkovModelSummary,
  toCanonicalMarkovState,
  type DatasetSource,
  type MarkovState,
} from './markov.ts';
import { getSystemStatusSummary } from './statusService.ts';
import { countCompletedCycles } from './forecastHistory.ts';
import type { DataMode, McNemarComparison } from '../types/index.ts';

export const MIN_EVAL_SAMPLES = 5;
export const MIN_CALIBRATION_SAMPLES = 10;
export const MIN_MCNEMAR_DISCORDANT_PAIRS = 10;

export type SplitStrategy = 'day' | 'site' | 'location' | 'session' | 'asset';

export interface GroundTruthObservationInput {
  asset_id: string;
  true_zone_name: string;
  previous_zone_name?: string | null;
  from_zone_name?: string | null;
  observed_at_utc?: string;
  site_name?: string;
  is_anomaly: boolean;
  true_anomaly_type?: string | null;
  severity?: 'Low' | 'Medium' | 'High';
  confidence_score?: number;
  notes?: string;
}

export interface StoredGroundTruthObs {
  id: number;
  session_id: number;
  asset_id: string;
  true_zone_id: number | null;
  true_zone_name: string;
  previous_zone_name: string | null;
  observed_at_utc: string;
  site_name: string;
  day_key: string;
  is_anomaly: number;
  true_anomaly_type: string | null;
  severity: string | null;
  notes: string | null;
}

export interface ConfidenceInterval {
  low: number;
  high: number;
}

export interface ClassifierMetrics {
  accuracy: number;
  precision: number;
  recall: number;
  f1: number;
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  false_alerts_per_shift: number;
  missed_anomaly_rate: number | null;
  ci_95: {
    accuracy: ConfidenceInterval | null;
    precision: ConfidenceInterval | null;
    recall: ConfidenceInterval | null;
  };
}

export interface ReliabilityBin {
  bin_label: string;
  bin_min: number;
  bin_max: number;
  count: number;
  avg_confidence: number | null;
  empirical_accuracy: number | null;
  gap: number | null;
}

export interface RiskCoveragePoint {
  threshold: number;
  accepted_count: number;
  abstained_count: number;
  coverage: number;
  selective_risk: number | null;
  selective_accuracy: number | null;
}

/**
 * Wilson score 95% binomial confidence interval.
 */
export function wilsonConfidenceInterval(successes: number, total: number, z = 1.96): ConfidenceInterval | null {
  if (total <= 0) return null;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    low: Number(Math.max(0, center - margin).toFixed(4)),
    high: Number(Math.min(1, center + margin).toFixed(4)),
  };
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) {
    sum += Math.log(i);
  }
  return sum;
}

/**
 * Exact two-sided binomial p-value for paired McNemar discordant counts (b, c).
 * Evaluates P(X <= min(b, c) or X >= max(b, c)) under Binomial(n = b + c, p = 0.5).
 */
export function exactMcNemarTwoSidedPValue(modelOnlyCorrect: number, baselineOnlyCorrect: number): number | null {
  const b = Math.max(0, Math.floor(modelOnlyCorrect));
  const c = Math.max(0, Math.floor(baselineOnlyCorrect));
  const n = b + c;
  if (n <= 0) return null;
  const k = Math.min(b, c);
  const logFactN = logFactorial(n);
  const logHalfPowN = n * Math.log(0.5);

  let tailProb = 0;
  let logFactI = 0;
  let logFactNMinusI = logFactN;
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) {
      logFactI += Math.log(i);
      logFactNMinusI -= Math.log(n - i + 1);
    }
    const logBinomProb = logFactN - logFactI - logFactNMinusI + logHalfPowN;
    tailProb += Math.exp(logBinomProb);
  }

  return Number(Math.min(1, 2 * tailProb).toFixed(6));
}

/**
 * Exact paired McNemar comparison between Route Anomaly Detection and Workflow Rules
 * on the exact same held-out observations. Never infers significance from simulated
 * or underpowered (< MIN_MCNEMAR_DISCORDANT_PAIRS) discordant samples.
 */
export function computeMcNemarComparison(
  modelPairs: Array<{ predicted: boolean; actual: boolean }>,
  baselinePairs: Array<{ predicted: boolean; actual: boolean }>,
  datasetSource: DatasetSource
): McNemarComparison {
  const totalPaired = Math.min(modelPairs.length, baselinePairs.length);
  if (totalPaired === 0) {
    return {
      total_paired: 0,
      both_correct: 0,
      model_only_correct: 0,
      baseline_only_correct: 0,
      both_wrong: 0,
      discordant_pairs: 0,
      exact_two_sided_p_value: null,
      min_discordant_pairs: MIN_MCNEMAR_DISCORDANT_PAIRS,
      dataset_source: datasetSource,
      direction: 'no_data',
      status: 'insufficient_data',
      statistically_significant: false,
      note: `No paired held-out ${datasetSource} observations are available yet.`,
    };
  }

  let bothCorrect = 0;
  let modelOnlyCorrect = 0;
  let baselineOnlyCorrect = 0;
  let bothWrong = 0;

  for (let i = 0; i < totalPaired; i += 1) {
    const modelCorrect = modelPairs[i].predicted === modelPairs[i].actual;
    const baselineCorrect = baselinePairs[i].predicted === baselinePairs[i].actual;
    if (modelCorrect && baselineCorrect) bothCorrect += 1;
    else if (modelCorrect && !baselineCorrect) modelOnlyCorrect += 1;
    else if (!modelCorrect && baselineCorrect) baselineOnlyCorrect += 1;
    else bothWrong += 1;
  }

  const discordant = modelOnlyCorrect + baselineOnlyCorrect;
  const pValue = exactMcNemarTwoSidedPValue(modelOnlyCorrect, baselineOnlyCorrect);

  if (discordant === 0) {
    return {
      total_paired: totalPaired,
      both_correct: bothCorrect,
      model_only_correct: 0,
      baseline_only_correct: 0,
      both_wrong: bothWrong,
      discordant_pairs: 0,
      exact_two_sided_p_value: null,
      min_discordant_pairs: MIN_MCNEMAR_DISCORDANT_PAIRS,
      dataset_source: datasetSource,
      direction: 'no_discordant',
      status: 'no_discordant_pairs',
      statistically_significant: false,
      note: `Both detectors agreed on all ${totalPaired} held-out observations (0 discordant pairs); no difference can be inferred.`,
    };
  }

  const direction: McNemarComparison['direction'] =
    modelOnlyCorrect > baselineOnlyCorrect
      ? 'model_higher'
      : baselineOnlyCorrect > modelOnlyCorrect
      ? 'baseline_higher'
      : 'tied';

  if (datasetSource === 'SIMULATED') {
    return {
      total_paired: totalPaired,
      both_correct: bothCorrect,
      model_only_correct: modelOnlyCorrect,
      baseline_only_correct: baselineOnlyCorrect,
      both_wrong: bothWrong,
      discordant_pairs: discordant,
      exact_two_sided_p_value: pValue,
      min_discordant_pairs: MIN_MCNEMAR_DISCORDANT_PAIRS,
      dataset_source: datasetSource,
      direction,
      status: 'simulated_only',
      statistically_significant: false,
      note: `Simulated diagnostic only (${discordant} discordant pair(s), exact two-sided p=${pValue?.toFixed(4)}). Excluded from real-world significance claims.`,
    };
  }

  if (discordant < MIN_MCNEMAR_DISCORDANT_PAIRS) {
    return {
      total_paired: totalPaired,
      both_correct: bothCorrect,
      model_only_correct: modelOnlyCorrect,
      baseline_only_correct: baselineOnlyCorrect,
      both_wrong: bothWrong,
      discordant_pairs: discordant,
      exact_two_sided_p_value: pValue,
      min_discordant_pairs: MIN_MCNEMAR_DISCORDANT_PAIRS,
      dataset_source: datasetSource,
      direction,
      status: 'underpowered',
      statistically_significant: false,
      note: `Only ${discordant} discordant pair(s) (minimum ${MIN_MCNEMAR_DISCORDANT_PAIRS} required). Exact two-sided p=${pValue?.toFixed(4)}; do not infer significance from tiny samples.`,
    };
  }

  const significant = pValue !== null && pValue < 0.05;
  return {
    total_paired: totalPaired,
    both_correct: bothCorrect,
    model_only_correct: modelOnlyCorrect,
    baseline_only_correct: baselineOnlyCorrect,
    both_wrong: bothWrong,
    discordant_pairs: discordant,
    exact_two_sided_p_value: pValue,
    min_discordant_pairs: MIN_MCNEMAR_DISCORDANT_PAIRS,
    dataset_source: datasetSource,
    direction,
    status: 'evaluated',
    statistically_significant: significant,
    note: significant
      ? `Exact two-sided McNemar p=${pValue?.toFixed(4)} across ${discordant} discordant REAL pairs (${modelOnlyCorrect} Route Anomaly Detection only vs ${baselineOnlyCorrect} Workflow Rules only). Multi-shift physical validation still required for production sign-off.`
      : `No statistically significant difference at alpha=0.05 (exact two-sided p=${pValue?.toFixed(4)} across ${discordant} discordant REAL pairs).`,
  };
}

/**
 * Deterministic grouped splitting by day, site, or location (zone) so observations from the
 * same temporal day or physical location never leak across train and evaluation splits.
 */
export function splitGroundTruthByGroup<T extends { day_key: string; site_name: string; true_zone_name: string; observed_at_utc: string; session_id?: number; asset_id?: string }>(
  rows: T[],
  splitBy: SplitStrategy
): { train: T[]; eval: T[]; groupCount: number } {
  if (rows.length === 0) return { train: [], eval: [], groupCount: 0 };

  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key =
      splitBy === 'site'
        ? r.site_name || 'Main Warehouse'
        : splitBy === 'location'
        ? r.true_zone_name || 'Other'
        : splitBy === 'session'
        ? String(r.session_id ?? 'Unknown session')
        : splitBy === 'asset'
        ? r.asset_id || 'Unknown asset'
        : r.day_key || r.observed_at_utc.slice(0, 10);
    const list = groups.get(key) || [];
    list.push(r);
    groups.set(key, list);
  }

  const orderedGroups = Array.from(groups.entries()).sort((a, b) => {
    if (splitBy === 'day') return a[0].localeCompare(b[0]);
    const ta = Date.parse(a[1][0]?.observed_at_utc || '') || 0;
    const tb = Date.parse(b[1][0]?.observed_at_utc || '') || 0;
    return ta !== tb ? ta - tb : a[0].localeCompare(b[0]);
  });

  if (orderedGroups.length === 1 && (splitBy === 'session' || splitBy === 'asset')) {
    return { train: orderedGroups[0][1], eval: [], groupCount: 1 };
  }

  if (orderedGroups.length === 1) {
    // Only 1 group exists: split strictly chronologically inside that group without random shuffling
    const sortedRows = [...orderedGroups[0][1]].sort((a, b) => a.observed_at_utc.localeCompare(b.observed_at_utc));
    const cut = Math.max(1, Math.floor(sortedRows.length * 0.6));
    return {
      train: sortedRows.slice(0, cut),
      eval: sortedRows.slice(cut),
      groupCount: 1,
    };
  }

  const trainGroupCount = Math.max(1, Math.floor(orderedGroups.length * 0.6));
  const train = orderedGroups.slice(0, trainGroupCount).flatMap((g) => g[1]);
  const evalSet = orderedGroups.slice(trainGroupCount).flatMap((g) => g[1]);
  return { train, eval: evalSet, groupCount: orderedGroups.length };
}

export function createGroundTruthSession(params: {
  sessionName: string;
  dataMode: DataMode;
  datasetSource?: DatasetSource;
  siteName?: string;
  operatorName?: string;
  notes?: string;
  observations: GroundTruthObservationInput[];
}) {
  const source: DatasetSource =
    params.datasetSource === 'SIMULATED' || params.dataMode === 'DEMO' ? 'SIMULATED' : 'REAL';
  const now = new Date().toISOString();

  const zonesByName = new Map<string, number>();
  const zoneRows = db
    .prepare('SELECT id, name FROM zones WHERE data_mode = ?')
    .all(params.dataMode) as Array<{ id: number; name: string }>;
  for (const z of zoneRows) zonesByName.set(z.name.toLowerCase(), z.id);

  let sessionId = 0;
  const tx = db.transaction(() => {
    const res = db
      .prepare(
        `INSERT INTO ground_truth_sessions (session_name, data_mode, dataset_source, site_name, operator_name, started_at_utc, notes, created_at_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.sessionName,
        params.dataMode,
        source,
        params.siteName || 'Main Warehouse',
        params.operatorName || 'operator',
        params.observations[0]?.observed_at_utc || now,
        params.notes || null,
        now
      );
    sessionId = Number(res.lastInsertRowid);

    const insObs = db.prepare(
      `INSERT INTO ground_truth_observations (session_id, asset_id, true_zone_id, true_zone_name, previous_zone_name, observed_at_utc, site_name, day_key, is_anomaly, true_anomaly_type, severity, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const obs of params.observations) {
      const obsTs = obs.observed_at_utc || now;
      const dayKey = obsTs.slice(0, 10);
      const zId = zonesByName.get(obs.true_zone_name.toLowerCase()) ?? null;
      insObs.run(
        sessionId,
        obs.asset_id,
        zId,
        obs.true_zone_name,
        obs.previous_zone_name ?? obs.from_zone_name ?? null,
        obsTs,
        obs.site_name || params.siteName || 'Main Warehouse',
        dayKey,
        obs.is_anomaly ? 1 : 0,
        obs.true_anomaly_type ?? null,
        obs.severity || (obs.is_anomaly ? 'High' : 'Low'),
        obs.notes ?? null
      );
    }
  });

  tx();
  return { session_id: sessionId, dataset_source: source, observation_count: params.observations.length };
}

function emptyCounts(): Record<MarkovState, Record<MarkovState, number>> {
  const mat = {} as Record<MarkovState, Record<MarkovState, number>>;
  for (const f of MARKOV_STATES) {
    mat[f] = {} as Record<MarkovState, number>;
    for (const t of MARKOV_STATES) mat[f][t] = 0;
  }
  return mat;
}

function rulePredictsAnomaly(prevZone: string | null, currZone: string, expectedSeq = ['Receiving', 'Storage', 'Dispatch']): boolean {
  if (!prevZone) return false;
  const currState = toCanonicalMarkovState(currZone);
  const prevState = toCanonicalMarkovState(prevZone);
  const prevIdx = expectedSeq.indexOf(prevState);
  const currIdx = expectedSeq.indexOf(currState);
  if (currIdx === -1) return true; // Other / detour zone
  if (prevIdx !== -1 && currIdx < prevIdx) return true; // Backward regression
  if (prevIdx !== -1 && currIdx > prevIdx + 1) return true; // Skipped stage
  return false;
}

function computeClassifierStats(
  pairs: Array<{ predicted: boolean; actual: boolean }>,
  shiftCount: number
): ClassifierMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const p of pairs) {
    if (p.predicted && p.actual) tp += 1;
    else if (p.predicted && !p.actual) fp += 1;
    else if (!p.predicted && !p.actual) tn += 1;
    else fn += 1;
  }
  const n = pairs.length;
  const accuracy = n > 0 ? Number(((tp + tn) / n).toFixed(4)) : 0;
  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 0;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : 0;
  const f1 =
    precision + recall > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4)) : 0;
  const falseAlertsPerShift = Number((fp / Math.max(1, shiftCount)).toFixed(2));
  const missedAnomalyRate = tp + fn > 0 ? Number((fn / (tp + fn)).toFixed(4)) : null;

  return {
    accuracy,
    precision,
    recall,
    f1,
    tp,
    fp,
    tn,
    fn,
    false_alerts_per_shift: falseAlertsPerShift,
    missed_anomaly_rate: missedAnomalyRate,
    ci_95: {
      accuracy: wilsonConfidenceInterval(tp + tn, n),
      precision: wilsonConfidenceInterval(tp, tp + fp),
      recall: wilsonConfidenceInterval(tp, tp + fn),
    },
  };
}

function computeReliabilityAndEce(
  samples: Array<{ confidence: number; isCorrect: boolean }>
): { ece: number | null; bins: ReliabilityBin[] } {
  const ranges: Array<[number, number, string]> = [
    [0.0, 0.2, '0.00–0.20'],
    [0.2, 0.4, '0.20–0.40'],
    [0.4, 0.6, '0.40–0.60'],
    [0.6, 0.8, '0.60–0.80'],
    [0.8, 1.01, '0.80–1.00'],
  ];

  const bins: ReliabilityBin[] = ranges.map(([bMin, bMax, label]) => {
    const inBin = samples.filter((s) => s.confidence >= bMin && s.confidence < bMax);
    if (inBin.length === 0) {
      return {
        bin_label: label,
        bin_min: bMin,
        bin_max: Math.min(1, bMax),
        count: 0,
        avg_confidence: null,
        empirical_accuracy: null,
        gap: null,
      };
    }
    const avgConf = inBin.reduce((s, x) => s + x.confidence, 0) / inBin.length;
    const empAcc = inBin.filter((x) => x.isCorrect).length / inBin.length;
    return {
      bin_label: label,
      bin_min: bMin,
      bin_max: Math.min(1, bMax),
      count: inBin.length,
      avg_confidence: Number(avgConf.toFixed(4)),
      empirical_accuracy: Number(empAcc.toFixed(4)),
      gap: Number(Math.abs(avgConf - empAcc).toFixed(4)),
    };
  });

  if (samples.length < MIN_CALIBRATION_SAMPLES) {
    return { ece: null, bins };
  }

  let ece = 0;
  for (const b of bins) {
    if (b.count > 0 && b.gap !== null) {
      ece += (b.count / samples.length) * b.gap;
    }
  }
  return { ece: Number(ece.toFixed(4)), bins };
}

function computeRiskCoverageCurve(
  samples: Array<{ confidence: number; isCorrect: boolean }>
): RiskCoveragePoint[] {
  const thresholds = [0.0, 0.5, 0.65, 0.8, 0.9];
  const total = samples.length;
  return thresholds.map((t) => {
    const accepted = samples.filter((s) => s.confidence >= t);
    const abstainedCount = total - accepted.length;
    const coverage = total > 0 ? Number((accepted.length / total).toFixed(4)) : 0;
    if (accepted.length === 0) {
      return {
        threshold: t,
        accepted_count: 0,
        abstained_count: abstainedCount,
        coverage,
        selective_risk: null,
        selective_accuracy: null,
      };
    }
    const errors = accepted.filter((s) => !s.isCorrect).length;
    const acc = accepted.length > 0 ? (accepted.length - errors) / accepted.length : 0;
    return {
      threshold: t,
      accepted_count: accepted.length,
      abstained_count: abstainedCount,
      coverage,
      selective_risk: Number((errors / accepted.length).toFixed(4)),
      selective_accuracy: Number(acc.toFixed(4)),
    };
  });
}

/**
 * Evaluates Data-Driven Markov vs Rules baseline strictly on ground-truth observations matching
 * the requested dataset provenance ('REAL' or 'SIMULATED'). Never presents simulated metrics as real-world performance.
 */
export function runModelEvaluation(params: {
  dataMode: DataMode;
  datasetSource?: DatasetSource;
  splitBy?: SplitStrategy;
}) {
  const source: DatasetSource =
    params.datasetSource === 'SIMULATED' || params.dataMode === 'DEMO' ? 'SIMULATED' : 'REAL';
  const splitBy: SplitStrategy = params.splitBy || 'day';
  const now = new Date().toISOString();

  const rows = db
    .prepare(
      `SELECT o.*
       FROM ground_truth_observations o
       JOIN ground_truth_sessions s ON s.id = o.session_id
       WHERE s.data_mode = ? AND s.dataset_source = ?
         ${params.dataMode === 'LIVE' && (splitBy === 'session' || splitBy === 'asset') ? 'AND s.ended_at_utc IS NOT NULL' : ''}
       ORDER BY o.observed_at_utc ASC, o.id ASC`
    )
    .all(params.dataMode, source) as StoredGroundTruthObs[];

  if (rows.length === 0) {
    const insRun = db.prepare(
      `INSERT INTO model_evaluation_runs (model_name, model_version, data_mode, dataset_source, split_strategy, train_size, eval_size, metrics_sufficient, status_note, started_at_utc, completed_at_utc)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`
    );
    const note = `No ${source} ground-truth observations recorded yet.`;
    const res = insRun.run(MARKOV_MODEL_NAME, MARKOV_MODEL_VERSION, params.dataMode, source, splitBy, note, now, now);
    const emptyMcNemar = computeMcNemarComparison([], [], source);
    return {
      id: Number(res.lastInsertRowid),
      model_name: MARKOV_MODEL_NAME,
      model_version: MARKOV_MODEL_VERSION,
      dataset_source: source,
      split_strategy: splitBy,
      train_size: 0,
      eval_size: 0,
      metrics_sufficient: false,
      status_note: note,
      accuracy: null,
      precision_score: null,
      recall_score: null,
      f1_score: null,
      false_alerts_per_shift: null,
      missed_anomaly_rate: null,
      ece: null,
      baseline_accuracy: null,
      baseline_precision: null,
      baseline_recall: null,
      baseline_f1: null,
      ci: { mcnemar: emptyMcNemar },
      mcnemar: emptyMcNemar,
      markov_metrics: null,
      baseline_metrics: null,
      reliability_bins: [],
      risk_coverage: [],
      evaluated_at_utc: now,
    };
  }

  const split = splitGroundTruthByGroup(rows, splitBy);
  const evalRows = split.eval.length > 0 || splitBy === 'session' || splitBy === 'asset' ? split.eval : rows;
  const trainRows = split.train;

  // Train isolated Laplace-smoothed Markov counts strictly on train split (no leakage from evalRows)
  const trainCounts = emptyCounts();
  let trainTransitions = 0;
  for (const r of trainRows) {
    if (!r.is_anomaly && r.previous_zone_name) {
      const f = toCanonicalMarkovState(r.previous_zone_name);
      const t = toCanonicalMarkovState(r.true_zone_name);
      trainCounts[f][t] += 1;
      trainTransitions += 1;
    }
  }
  const { exact: trainProbs } = computeLaplaceMatrix(trainCounts, 1.0);

  // Estimate shift span from evaluation timestamps (8h = 28,800,000 ms)
  const tsValues = evalRows.map((r) => Date.parse(r.observed_at_utc)).filter((t) => Number.isFinite(t));
  const spanMs = tsValues.length >= 2 ? Math.max(...tsValues) - Math.min(...tsValues) : 0;
  const shifts = Math.max(1, spanMs / (8 * 3600 * 1000));

  const markovPairs: Array<{ predicted: boolean; actual: boolean }> = [];
  const rulesPairs: Array<{ predicted: boolean; actual: boolean }> = [];
  const calibrationSamples: Array<{ confidence: number; isCorrect: boolean }> = [];

  for (const r of evalRows) {
    const actualAnomaly = Boolean(r.is_anomaly);
    const rulesPred = rulePredictsAnomaly(r.previous_zone_name, r.true_zone_name);
    rulesPairs.push({ predicted: rulesPred, actual: actualAnomaly });

    let markovPred = rulesPred;
    let modelConfidence = 0.65;

    if (r.previous_zone_name && trainTransitions >= 3) {
      const f = toCanonicalMarkovState(r.previous_zone_name);
      const t = toCanonicalMarkovState(r.true_zone_name);
      const p = trainProbs[f][t];
      const surpriseScore = Math.min(98, Math.round((-Math.log2(Math.max(1e-6, p)) / 5.5) * 100));
      markovPred = rulesPred || surpriseScore >= 55;
      // Probability Margin confidence: normal transitions with high p -> higher confidence in normal; rare transition -> higher confidence in anomaly
      modelConfidence = Number(
        Math.min(0.97, Math.max(0.42, markovPred ? 1 - p * 0.75 : 0.55 + p * 0.45)).toFixed(3)
      );
    } else if (rulesPred) {
      modelConfidence = 0.85;
    } else {
      modelConfidence = 0.6;
    }

    // Match observed asset confidence if a normalized_event exists near timestamp
    const nearbyEvent = db
      .prepare(
        `SELECT zone_confidence FROM normalized_events
         WHERE asset_id = ? AND data_mode = ?
         ORDER BY ABS(strftime('%s', ts_utc) - strftime('%s', ?)) ASC LIMIT 1`
      )
      .get(r.asset_id, params.dataMode, r.observed_at_utc) as { zone_confidence: number } | undefined;

    if (nearbyEvent && Number.isFinite(nearbyEvent.zone_confidence)) {
      modelConfidence = Number(((modelConfidence + nearbyEvent.zone_confidence) / 2).toFixed(3));
    }

    markovPairs.push({ predicted: markovPred, actual: actualAnomaly });
    calibrationSamples.push({
      confidence: modelConfidence,
      isCorrect: markovPred === actualAnomaly,
    });
  }

  const metricsSufficient = evalRows.length >= MIN_EVAL_SAMPLES;
  const markovMetrics = metricsSufficient ? computeClassifierStats(markovPairs, shifts) : null;
  const baselineMetrics = metricsSufficient ? computeClassifierStats(rulesPairs, shifts) : null;
  const mcnemar = metricsSufficient
    ? computeMcNemarComparison(markovPairs, rulesPairs, source)
    : computeMcNemarComparison([], [], source);
  const reliability = computeReliabilityAndEce(calibrationSamples);
  const riskCoverage = metricsSufficient ? computeRiskCoverageCurve(calibrationSamples) : [];

  const statusNote = !metricsSufficient
    ? `Insufficient evaluation samples (${evalRows.length}/${MIN_EVAL_SAMPLES} required) in ${source} dataset.`
    : reliability.ece === null
    ? `Evaluated on n=${evalRows.length} ${source} observations (${splitBy}-based split). Need ${MIN_CALIBRATION_SAMPLES}+ evaluation samples for ECE calibration.`
    : `Evaluated on n=${evalRows.length} ${source} observations (${splitBy}-based split, ${split.groupCount} group(s)).`;

  const ciPayload = markovMetrics
    ? {
        accuracy: markovMetrics.ci_95.accuracy,
        precision: markovMetrics.ci_95.precision,
        recall: markovMetrics.ci_95.recall,
        shifts: Number(shifts.toFixed(2)),
        group_count: split.groupCount,
        mcnemar,
      }
    : { mcnemar };

  const runRes = db
    .prepare(
      `INSERT INTO model_evaluation_runs (
        model_name, model_version, data_mode, dataset_source, split_strategy,
        train_size, eval_size, accuracy, precision_score, recall_score, f1_score,
        false_alerts_per_shift, missed_anomaly_rate, ece,
        baseline_accuracy, baseline_precision, baseline_recall, baseline_f1,
        ci_json, reliability_bins_json, risk_coverage_json,
        metrics_sufficient, status_note, started_at_utc, completed_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      MARKOV_MODEL_NAME,
      MARKOV_MODEL_VERSION,
      params.dataMode,
      source,
      splitBy,
      trainRows.length,
      evalRows.length,
      markovMetrics?.accuracy ?? null,
      markovMetrics?.precision ?? null,
      markovMetrics?.recall ?? null,
      markovMetrics?.f1 ?? null,
      markovMetrics?.false_alerts_per_shift ?? null,
      markovMetrics?.missed_anomaly_rate ?? null,
      reliability.ece,
      baselineMetrics?.accuracy ?? null,
      baselineMetrics?.precision ?? null,
      baselineMetrics?.recall ?? null,
      baselineMetrics?.f1 ?? null,
      JSON.stringify(ciPayload),
      JSON.stringify(reliability.bins),
      JSON.stringify(riskCoverage),
      metricsSufficient ? 1 : 0,
      statusNote,
      now,
      now
    );

  const runId = Number(runRes.lastInsertRowid);
  if (markovMetrics) {
    const insMetric = db.prepare(
      `INSERT INTO model_metrics (evaluation_run_id, metric_name, metric_value, ci_low, ci_high, notes, created_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    insMetric.run(runId, 'accuracy', markovMetrics.accuracy, markovMetrics.ci_95.accuracy?.low ?? null, markovMetrics.ci_95.accuracy?.high ?? null, source, now);
    insMetric.run(runId, 'precision', markovMetrics.precision, markovMetrics.ci_95.precision?.low ?? null, markovMetrics.ci_95.precision?.high ?? null, source, now);
    insMetric.run(runId, 'recall', markovMetrics.recall, markovMetrics.ci_95.recall?.low ?? null, markovMetrics.ci_95.recall?.high ?? null, source, now);
    insMetric.run(runId, 'f1', markovMetrics.f1, null, null, source, now);
  }

  return {
    id: runId,
    model_name: MARKOV_MODEL_NAME,
    model_version: MARKOV_MODEL_VERSION,
    dataset_source: source,
    split_strategy: splitBy,
    train_size: trainRows.length,
    eval_size: evalRows.length,
    metrics_sufficient: metricsSufficient,
    status_note: statusNote,
    accuracy: markovMetrics?.accuracy ?? null,
    precision_score: markovMetrics?.precision ?? null,
    recall_score: markovMetrics?.recall ?? null,
    f1_score: markovMetrics?.f1 ?? null,
    false_alerts_per_shift: markovMetrics?.false_alerts_per_shift ?? null,
    missed_anomaly_rate: markovMetrics?.missed_anomaly_rate ?? null,
    ece: reliability.ece,
    baseline_accuracy: baselineMetrics?.accuracy ?? null,
    baseline_precision: baselineMetrics?.precision ?? null,
    baseline_recall: baselineMetrics?.recall ?? null,
    baseline_f1: baselineMetrics?.f1 ?? null,
    ci: ciPayload,
    mcnemar,
    markov_metrics: markovMetrics,
    baseline_metrics: baselineMetrics,
    reliability_bins: reliability.bins,
    risk_coverage: riskCoverage,
    evaluated_at_utc: now,
  };
}

export function getModelPerformanceDashboard(mode: DataMode) {
  const source = datasetSourceForMode(mode);
  const markov = getMarkovModelSummary(mode);
  const systemStatus = getSystemStatusSummary(mode, false);

  const sessions = db
    .prepare(
      `SELECT s.*, COUNT(o.id) as observation_count
       FROM ground_truth_sessions s
       LEFT JOIN ground_truth_observations o ON o.session_id = s.id
       WHERE s.data_mode = ? AND s.dataset_source = ?
       GROUP BY s.id
       ORDER BY s.created_at_utc DESC`
    )
    .all(mode, source) as Array<Record<string, unknown>>;

  const totalGroundTruthObs = sessions.reduce((sum, s) => sum + Number(s.observation_count || 0), 0);

  const runsRaw = db
    .prepare(
      `SELECT * FROM model_evaluation_runs
       WHERE data_mode = ? AND dataset_source = ?
       ORDER BY completed_at_utc DESC, id DESC LIMIT 20`
    )
    .all(mode, source) as Array<Record<string, unknown>>;

  const runs = runsRaw.map((r) => {
    const parsedCi = (() => {
      try {
        return JSON.parse(String(r.ci_json || '{}')) as {
          accuracy?: { low: number; high: number } | null;
          precision?: { low: number; high: number } | null;
          recall?: { low: number; high: number } | null;
          shifts?: number;
          group_count?: number;
          mcnemar?: McNemarComparison | null;
        };
      } catch {
        return {};
      }
    })();
    return {
      id: Number(r.id),
      model_name: String(r.model_name),
      model_version: String(r.model_version),
      dataset_source: String(r.dataset_source) as DatasetSource,
      split_strategy: String(r.split_strategy),
      train_size: Number(r.train_size),
      eval_size: Number(r.eval_size),
      metrics_sufficient: Boolean(r.metrics_sufficient),
      status_note: String(r.status_note || ''),
      accuracy: r.accuracy !== null ? Number(r.accuracy) : null,
      precision_score: r.precision_score !== null ? Number(r.precision_score) : null,
      recall_score: r.recall_score !== null ? Number(r.recall_score) : null,
      f1_score: r.f1_score !== null ? Number(r.f1_score) : null,
      false_alerts_per_shift: r.false_alerts_per_shift !== null ? Number(r.false_alerts_per_shift) : null,
      missed_anomaly_rate: r.missed_anomaly_rate !== null ? Number(r.missed_anomaly_rate) : null,
      ece: r.ece !== null ? Number(r.ece) : null,
      baseline_accuracy: r.baseline_accuracy !== null ? Number(r.baseline_accuracy) : null,
      baseline_precision: r.baseline_precision !== null ? Number(r.baseline_precision) : null,
      baseline_recall: r.baseline_recall !== null ? Number(r.baseline_recall) : null,
      baseline_f1: r.baseline_f1 !== null ? Number(r.baseline_f1) : null,
      ci: parsedCi,
      mcnemar: parsedCi.mcnemar ?? null,
      reliability_bins: (() => {
        try {
          return JSON.parse(String(r.reliability_bins_json || '[]'));
        } catch {
          return [];
        }
      })(),
      risk_coverage: (() => {
        try {
          return JSON.parse(String(r.risk_coverage_json || '[]'));
        } catch {
          return [];
        }
      })(),
      evaluated_at_utc: String(r.completed_at_utc),
    };
  });

  const latestSufficientRun = runs.find((r) => r.metrics_sufficient) || null;
  const latestRun = runs[0] || null;

  const modelRows = db
    .prepare('SELECT version, status, is_active FROM model_versions')
    .all() as Array<{ version: string; status: string; is_active: number }>;
  const modelByVersion = new Map(modelRows.map((m) => [m.version, m]));

  const readSetting = <T,>(key: string, fallback: T): T => {
    const row = db.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  };

  const etaModel = modelByVersion.get('eta-baseline-v1.1');
  const congModel = modelByVersion.get('congestion-queue-v0.9');
  const etaEnabled =
    readSetting<boolean>('ai.etaPredictionEnabled', true) &&
    (etaModel ? Boolean(etaModel.is_active) && etaModel.status !== 'Archived' : true);
  const congEnabled =
    readSetting<boolean>('ai.congestionForecastEnabled', true) &&
    (congModel ? Boolean(congModel.is_active) && congModel.status !== 'Archived' : true);
  const etaMinCycles = Math.max(1, Math.round(readSetting<number>('ai.etaMinCompletedCycles', 20)));
  const completedCycles = countCompletedCycles(mode);
  const latestEtaRow = db
    .prepare('SELECT MAX(updated_at_utc) as ts, COUNT(*) as c FROM eta_predictions WHERE data_mode = ?')
    .get(mode) as { ts: string | null; c: number };
  const latestCongRow = db
    .prepare('SELECT MAX(ts_utc) as ts, COUNT(*) as c FROM congestion_predictions WHERE data_mode = ?')
    .get(mode) as { ts: string | null; c: number };

  const module_readiness = [
    {
      key: 'route_anomaly',
      display_name: 'Route Anomaly Detection',
      status_label: markov.learning_status === 'ACTIVE' ? 'Active' : 'Collecting History',
      enabled: true,
      sample_size: markov.total_transitions,
      required_samples: markov.min_required_transitions,
      last_updated_utc: markov.last_trained_utc,
      summary:
        markov.learning_status === 'ACTIVE'
          ? `Learned from ${markov.total_transitions} zone transitions in ${source} telemetry.`
          : `Collected ${markov.total_transitions}/${markov.min_required_transitions} zone transitions; Workflow Rules remain active until history is sufficient.`,
    },
    {
      key: 'workflow_rules',
      display_name: 'Workflow Rules',
      status_label: 'Active',
      enabled: true,
      sample_size: systemStatus.observation_count,
      required_samples: 1,
      last_updated_utc: systemStatus.last_data_utc,
      summary: 'Evaluates expected zone sequence, dwell limits, and gateway/beacon freshness on every observation.',
    },
    {
      key: 'dispatch_eta',
      display_name: 'Dispatch ETA',
      status_label: etaModel?.status || 'Baseline',
      enabled: etaEnabled,
      sample_size: completedCycles,
      required_samples: etaMinCycles,
      last_updated_utc: latestEtaRow.ts,
      summary: !etaEnabled
        ? 'Disabled by administrator in Settings.'
        : completedCycles >= etaMinCycles
        ? `Using ${completedCycles} completed warehouse cycles across ${latestEtaRow.c} active asset estimate(s).`
        : `Baseline estimate active (${completedCycles}/${etaMinCycles} completed cycles recorded).`,
    },
    {
      key: 'zone_congestion',
      display_name: 'Zone Congestion',
      status_label: congModel?.status || 'Experimental',
      enabled: congEnabled,
      sample_size: latestCongRow.c,
      required_samples: 1,
      last_updated_utc: latestCongRow.ts,
      summary: !congEnabled
        ? 'Disabled by administrator in Settings.'
        : latestCongRow.c > 0
        ? `Experimental forecast active with ${latestCongRow.c} snapshot row(s) recorded in ${source} mode.`
        : 'Awaiting zone observations to generate 5-minute and 10-minute occupancy projections.',
    },
  ];

  const isReal = source === 'REAL';
  const hasRealEval = isReal && Boolean(latestSufficientRun);
  const hasRealCalibration = isReal && Boolean(latestSufficientRun && latestSufficientRun.ece !== null);

  const validation_checklist = [
    {
      key: 'held_out_eval',
      label: 'Held-out route evaluation (grouped by day/site/location)',
      status: hasRealEval ? ('Verified' as const) : latestSufficientRun ? ('Simulated Only' as const) : ('Pending' as const),
      detail: hasRealEval
        ? `Computed on n=${latestSufficientRun!.eval_size} held-out REAL labelled observations (split by ${latestSufficientRun!.split_strategy}).`
        : latestSufficientRun
        ? `Computed on n=${latestSufficientRun.eval_size} SIMULATED demo observations only — excluded from real-world claims.`
        : `Requires at least ${MIN_EVAL_SAMPLES} held-out labelled observations in ${source} mode.`,
    },
    {
      key: 'calibration_ece',
      label: 'Confidence calibration & risk-coverage audit',
      status: hasRealCalibration
        ? ('Verified' as const)
        : latestSufficientRun?.ece !== null && latestSufficientRun?.ece !== undefined
        ? ('Simulated Only' as const)
        : ('Pending' as const),
      detail: hasRealCalibration
        ? `Calibration gap computed on n=${latestSufficientRun!.eval_size} REAL observations.`
        : latestSufficientRun?.ece !== null && latestSufficientRun?.ece !== undefined
        ? `Calibration gap computed on SIMULATED data only (not real hardware evidence).`
        : `Requires at least ${MIN_CALIBRATION_SAMPLES} held-out labelled observations to report calibration error.`,
    },
    {
      key: 'physical_protocol',
      label: 'Physical hardware validation protocol (live site walkthrough)',
      status: 'Not Verified' as const,
      detail: 'Requires physical BLE beacon/gateway walkthrough across target warehouse zones with independent ground-truth logging.',
    },
    {
      key: 'production_performance',
      label: 'Sustained production shift performance sign-off',
      status: 'Not Verified' as const,
      detail: 'Requires multi-shift production telemetry review against operational dispatch logs before production certification.',
    },
    {
      key: 'human_override_monitoring',
      label: 'Human override & dismissal feedback monitoring',
      status: 'Not Verified' as const,
      detail: 'Operator anomaly dismissals and resolutions are logged, but automated override-rate thresholds are not yet certified.',
    },
    {
      key: 'statistical_significance',
      label: 'Statistical significance test vs Workflow Rules',
      status: 'Not Verified' as const,
      detail:
        hasRealEval && latestSufficientRun?.mcnemar
          ? `Exact paired McNemar computed on latest REAL run (${latestSufficientRun.mcnemar.discordant_pairs} discordant pair(s)${
              latestSufficientRun.mcnemar.exact_two_sided_p_value !== null
                ? `, p=${latestSufficientRun.mcnemar.exact_two_sided_p_value.toFixed(4)}`
                : ''
            }). Remains Not Verified until multi-shift physical walkthrough data meets power and sign-off criteria.`
          : `95% Wilson intervals and exact paired McNemar counts run on held-out REAL evaluations (requires ≥ ${MIN_MCNEMAR_DISCORDANT_PAIRS} discordant pairs across multi-shift warehouse data for sign-off).`,
    },
    {
      key: 'robustness_slicing',
      label: 'Robustness slicing (by zone, shift, tag model, gateway density)',
      status: 'Not Verified' as const,
      detail: 'Subgroup slice testing across warehouse shifts and hardware models has not been completed.',
    },
    {
      key: 'scheduled_monitoring',
      label: 'Scheduled recurring drift & performance monitoring',
      status: 'Not Verified' as const,
      detail: 'On-demand drift checks run in the server; scheduled recurring validation jobs and alerting policies remain open.',
    },
  ];

  const model_card = {
    intended_use:
      'Assists warehouse teams by flagging unusual asset route transitions, workflow deviations, dispatch ETA delays, and short-term zone congestion from local BLE gateway observations.',
    inputs:
      'Local SQLite records of BLE gateway observations, mapped warehouse zones, asset/beacon assignments, and configured workflow sequences.',
    outputs:
      'Route anomaly alerts with plain-language explanations, qualitative confidence levels (High, Medium, Needs Check), dispatch ETA ranges, and 5/10-minute zone occupancy projections.',
    limitations: [
      'BLE signal reflections, single-gateway coverage, or unmapped gateways reduce zone certainty and trigger Needs Check or abstention.',
      'Simulated Demo diagnostics are strictly isolated and never counted as real hardware validation evidence.',
      'Dispatch ETA (Baseline) and Zone Congestion (Experimental) remain uncertified until validated against multi-shift site data.',
    ],
    provenance_policy:
      'All computation stays on the local server; REAL and SIMULATED observations, training counts, and evaluation runs are strictly segregated by mode and dataset source.',
  };

  return {
    model_name: markov.model_name,
    display_name: 'Route Anomaly Detection',
    baseline_display_name: 'Workflow Rules',
    model_version: markov.model_version,
    data_mode: mode,
    dataset_source: source,
    learning_status: markov.learning_status,
    training_sample_size: markov.total_transitions,
    min_required_training_samples: markov.min_required_transitions,
    training_date_utc: markov.last_trained_utc,
    evaluation_sample_size: latestSufficientRun?.eval_size ?? latestRun?.eval_size ?? 0,
    min_required_eval_samples: MIN_EVAL_SAMPLES,
    min_calibration_samples: MIN_CALIBRATION_SAMPLES,
    evaluation_date_utc: latestSufficientRun?.evaluated_at_utc ?? latestRun?.evaluated_at_utc ?? null,
    data_freshness: {
      last_data_utc: systemStatus.last_data_utc,
      age_sec: systemStatus.data_freshness_sec,
      system_status: systemStatus.system_status,
    },
    drift: {
      score: markov.drift_score,
      status: markov.drift_status,
    },
    markov,
    latest_evaluation: latestSufficientRun,
    latest_attempt: latestRun,
    evaluation_history: runs,
    ground_truth_sessions: sessions,
    total_ground_truth_observations: totalGroundTruthObs,
    module_readiness,
    model_card,
    validation_checklist,
  };
}
