import { db } from './db.ts';
import type { DataMode } from '../types/index.ts';

export const MARKOV_STATES = ['Receiving', 'Storage', 'Dispatch', 'Other'] as const;
export type MarkovState = (typeof MARKOV_STATES)[number];
export type DatasetSource = 'REAL' | 'SIMULATED';
export type MarkovLearningStatus = 'UNINITIALIZED' | 'INSUFFICIENT_DATA' | 'ACTIVE';

export const MARKOV_MODEL_NAME = 'Data-Driven Markov Route Scorer';
export const MARKOV_MODEL_VERSION = 'markov-dd-v2.0';
export const MIN_MARKOV_TRANSITIONS = 10;
export const DEFAULT_LAPLACE_ALPHA = 1.0;

export function datasetSourceForMode(mode: DataMode): DatasetSource {
  return mode === 'DEMO' ? 'SIMULATED' : 'REAL';
}

export function toCanonicalMarkovState(zoneNameOrType?: string | null): MarkovState {
  if (!zoneNameOrType) return 'Other';
  const norm = zoneNameOrType.trim().toLowerCase();
  if (norm === 'receiving' || norm.includes('receiv') || norm.includes('inbound') || norm.includes('dock')) {
    return 'Receiving';
  }
  if (norm === 'storage' || norm.includes('stor') || norm.includes('rack') || norm.includes('shelf') || norm.includes('aisle')) {
    return 'Storage';
  }
  if (norm === 'dispatch' || norm.includes('dispatch') || norm.includes('outbound') || norm.includes('ship')) {
    return 'Dispatch';
  }
  return 'Other';
}

function emptyCountsMatrix(): Record<MarkovState, Record<MarkovState, number>> {
  const mat = {} as Record<MarkovState, Record<MarkovState, number>>;
  for (const f of MARKOV_STATES) {
    mat[f] = {} as Record<MarkovState, number>;
    for (const t of MARKOV_STATES) {
      mat[f][t] = 0;
    }
  }
  return mat;
}

/**
 * Deterministic Laplace-smoothed probability calculation.
 * Each row's 3-decimal probabilities sum strictly to 1.000 using largest remainder adjustment.
 */
export function computeLaplaceMatrix(
  counts: Record<MarkovState, Record<MarkovState, number>>,
  alpha = DEFAULT_LAPLACE_ALPHA
): {
  exact: Record<MarkovState, Record<MarkovState, number>>;
  rounded: Record<MarkovState, Record<MarkovState, number>>;
} {
  const k = MARKOV_STATES.length;
  const exact = {} as Record<MarkovState, Record<MarkovState, number>>;
  const rounded = {} as Record<MarkovState, Record<MarkovState, number>>;

  for (const from of MARKOV_STATES) {
    exact[from] = {} as Record<MarkovState, number>;
    rounded[from] = {} as Record<MarkovState, number>;

    const rowTotal = MARKOV_STATES.reduce((sum, to) => sum + (counts[from][to] || 0), 0);
    const denom = rowTotal + alpha * k;

    const rawProbs = MARKOV_STATES.map((to) => ((counts[from][to] || 0) + alpha) / denom);
    const scaled = rawProbs.map((p) => p * 1000);
    const floors = scaled.map((v) => Math.floor(v));
    let remainder = 1000 - floors.reduce((a, b) => a + b, 0);

    const order = scaled
      .map((v, idx) => ({ idx, frac: v - floors[idx] }))
      .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : a.idx - b.idx));

    for (let i = 0; i < order.length && remainder > 0; i += 1) {
      floors[order[i].idx] += 1;
      remainder -= 1;
    }

    MARKOV_STATES.forEach((to, idx) => {
      exact[from][to] = rawProbs[idx];
      rounded[from][to] = Number((floors[idx] / 1000).toFixed(3));
    });
  }

  return { exact, rounded };
}

function resolveLearningStatus(totalTransitions: number): MarkovLearningStatus {
  if (totalTransitions <= 0) return 'UNINITIALIZED';
  if (totalTransitions < MIN_MARKOV_TRANSITIONS) return 'INSUFFICIENT_DATA';
  return 'ACTIVE';
}

function ensureMarkovTablesSeeded(mode: DataMode, source: DatasetSource): void {
  const complete = db.prepare(
    `SELECT 1 FROM markov_model_state WHERE data_mode = ? AND dataset_source = ?
     AND (SELECT COUNT(*) FROM markov_transitions WHERE data_mode = ? AND dataset_source = ?) = ?`
  ).get(mode, source, mode, source, MARKOV_STATES.length ** 2);
  if (complete) return;

  const now = new Date().toISOString();
  const insertCell = db.prepare(`
    INSERT OR IGNORE INTO markov_transitions (from_state, to_state, transition_count, data_mode, dataset_source, updated_at_utc)
    VALUES (?, ?, 0, ?, ?, ?)
  `);
  for (const f of MARKOV_STATES) {
    for (const t of MARKOV_STATES) {
      insertCell.run(f, t, mode, source, now);
    }
  }

  db.prepare(`
    INSERT OR IGNORE INTO markov_model_state (
      data_mode, dataset_source, model_name, model_version, learning_status,
      total_transitions, min_required_transitions, alpha, drift_score, drift_status,
      created_at_utc, updated_at_utc
    ) VALUES (?, ?, ?, ?, 'UNINITIALIZED', 0, ?, ?, 0, 'Insufficient Data', ?, ?)
  `).run(mode, source, MARKOV_MODEL_NAME, MARKOV_MODEL_VERSION, MIN_MARKOV_TRANSITIONS, DEFAULT_LAPLACE_ALPHA, now, now);
}

function computeDriftFromHistory(
  mode: DataMode,
  baselineMatrix: Record<MarkovState, Record<MarkovState, number>> | null,
  alpha: number
): { driftScore: number; driftStatus: string } {
  const validMoves = db
    .prepare(
      `SELECT zf.name as from_name, zf.zone_type as from_type, zt.name as to_name, zt.zone_type as to_type
       FROM movement_history m
       JOIN zones zf ON zf.id = m.from_zone_id
       JOIN zones zt ON zt.id = m.to_zone_id
       WHERE m.data_mode = ?
       ORDER BY m.transition_ts_utc DESC, m.id DESC
       LIMIT 30`
    )
    .all(mode) as Array<{
    from_name: string | null;
    from_type: string | null;
    to_name: string | null;
    to_type: string | null;
  }>;

  if (!baselineMatrix || validMoves.length < 15) {
    return { driftScore: 0, driftStatus: 'Insufficient Data' };
  }

  const recentCounts = emptyCountsMatrix();
  for (const mv of validMoves) {
    const f = toCanonicalMarkovState(mv.from_type || mv.from_name);
    const t = toCanonicalMarkovState(mv.to_type || mv.to_name);
    recentCounts[f][t] += 1;
  }

  const { exact: recentProbs } = computeLaplaceMatrix(recentCounts, alpha);

  let tvSum = 0;
  for (const f of MARKOV_STATES) {
    let rowL1 = 0;
    for (const t of MARKOV_STATES) {
      rowL1 += Math.abs((recentProbs[f][t] || 0) - (baselineMatrix[f]?.[t] ?? 0.25));
    }
    tvSum += 0.5 * rowL1;
  }
  const driftScore = Number((tvSum / MARKOV_STATES.length).toFixed(4));
  const driftStatus =
    driftScore >= 0.3 ? 'Drift Detected' : driftScore >= 0.15 ? 'Monitor' : 'Stable';

  return { driftScore, driftStatus };
}

/**
 * Deterministically initializes or rebuilds the SQLite Markov model state from existing movement_history.
 */
export function rebuildMarkovFromHistory(mode: DataMode): ReturnType<typeof getMarkovModelSummary> {
  const source = datasetSourceForMode(mode);
  const now = new Date().toISOString();

  const tx = db.transaction(() => {
    ensureMarkovTablesSeeded(mode, source);

    db.prepare(
      `UPDATE markov_transitions SET transition_count = 0, updated_at_utc = ?
       WHERE data_mode = ? AND dataset_source = ?`
    ).run(now, mode, source);

    const rows = db
      .prepare(
        `SELECT zf.name as from_name, zf.zone_type as from_type,
                zt.name as to_name, zt.zone_type as to_type,
                m.transition_ts_utc
         FROM movement_history m
         JOIN zones zf ON zf.id = m.from_zone_id
         JOIN zones zt ON zt.id = m.to_zone_id
         WHERE m.data_mode = ?
         ORDER BY m.transition_ts_utc ASC, m.id ASC`
      )
      .all(mode) as Array<{
      from_name: string | null;
      from_type: string | null;
      to_name: string | null;
      to_type: string | null;
      transition_ts_utc: string;
    }>;

    const counts = emptyCountsMatrix();
    let baselineCounts: Record<MarkovState, Record<MarkovState, number>> | null = null;
    let lastObsTs: string | null = null;

    rows.forEach((r, idx) => {
      const f = toCanonicalMarkovState(r.from_type || r.from_name);
      const t = toCanonicalMarkovState(r.to_type || r.to_name);
      counts[f][t] += 1;
      lastObsTs = r.transition_ts_utc;

      if (idx + 1 === MIN_MARKOV_TRANSITIONS) {
        baselineCounts = JSON.parse(JSON.stringify(counts)) as Record<MarkovState, Record<MarkovState, number>>;
      }
    });

    const updateCell = db.prepare(`
      UPDATE markov_transitions
      SET transition_count = ?, updated_at_utc = ?
      WHERE from_state = ? AND to_state = ? AND data_mode = ? AND dataset_source = ?
    `);
    for (const f of MARKOV_STATES) {
      for (const t of MARKOV_STATES) {
        updateCell.run(counts[f][t], now, f, t, mode, source);
      }
    }

    const total = rows.length;
    const status = resolveLearningStatus(total);
    const baselineMatrix =
      baselineCounts !== null
        ? computeLaplaceMatrix(baselineCounts, DEFAULT_LAPLACE_ALPHA).exact
        : total >= MIN_MARKOV_TRANSITIONS
        ? computeLaplaceMatrix(counts, DEFAULT_LAPLACE_ALPHA).exact
        : null;

    const { driftScore, driftStatus } = computeDriftFromHistory(mode, baselineMatrix, DEFAULT_LAPLACE_ALPHA);

    db.prepare(`
      UPDATE markov_model_state
      SET learning_status = ?,
          total_transitions = ?,
          last_trained_utc = ?,
          last_observation_utc = ?,
          baseline_matrix_json = ?,
          drift_score = ?,
          drift_status = ?,
          updated_at_utc = ?
      WHERE data_mode = ? AND dataset_source = ?
    `).run(
      status,
      total,
      total > 0 ? now : null,
      lastObsTs,
      baselineMatrix ? JSON.stringify(baselineMatrix) : null,
      driftScore,
      driftStatus,
      now,
      mode,
      source
    );
  });

  tx();
  return getMarkovModelSummary(mode);
}

/**
 * Ensures Markov rows exist and hydrates from movement_history if model has 0 counts while history exists.
 */
export function initializeMarkovModel(mode: DataMode): ReturnType<typeof getMarkovModelSummary> {
  const source = datasetSourceForMode(mode);

  const stateRow = db
    .prepare('SELECT total_transitions FROM markov_model_state WHERE data_mode = ? AND dataset_source = ?')
    .get(mode, source) as { total_transitions: number } | undefined;

  if ((stateRow?.total_transitions ?? 0) === 0 && db.prepare(
    `SELECT 1 FROM movement_history
     WHERE data_mode = ? AND from_zone_id IS NOT NULL AND to_zone_id IS NOT NULL LIMIT 1`
  ).get(mode)) {
    return rebuildMarkovFromHistory(mode);
  }

  return getMarkovModelSummary(mode);
}

/**
 * Records a new valid zone-to-zone transition and updates SQLite Markov counts + learning status atomically.
 */
export function recordMarkovTransition(
  mode: DataMode,
  fromZoneNameOrType: string | null | undefined,
  toZoneNameOrType: string | null | undefined,
  observedAtUtc?: string
): ReturnType<typeof getMarkovModelSummary> {
  const source = datasetSourceForMode(mode);
  ensureMarkovTablesSeeded(mode, source);

  if (!fromZoneNameOrType || !toZoneNameOrType) {
    return getMarkovModelSummary(mode);
  }

  const fromState = toCanonicalMarkovState(fromZoneNameOrType);
  const toState = toCanonicalMarkovState(toZoneNameOrType);
  const now = new Date().toISOString();
  const obsTs = observedAtUtc || now;

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE markov_transitions
      SET transition_count = transition_count + 1, updated_at_utc = ?
      WHERE from_state = ? AND to_state = ? AND data_mode = ? AND dataset_source = ?
    `).run(now, fromState, toState, mode, source);

    const rows = db
      .prepare(
        `SELECT from_state, to_state, transition_count FROM markov_transitions
         WHERE data_mode = ? AND dataset_source = ?`
      )
      .all(mode, source) as Array<{ from_state: MarkovState; to_state: MarkovState; transition_count: number }>;

    const counts = emptyCountsMatrix();
    let total = 0;
    for (const r of rows) {
      counts[r.from_state][r.to_state] = r.transition_count;
      total += r.transition_count;
    }

    const status = resolveLearningStatus(total);
    const existingState = db
      .prepare('SELECT alpha, baseline_matrix_json FROM markov_model_state WHERE data_mode = ? AND dataset_source = ?')
      .get(mode, source) as { alpha: number; baseline_matrix_json: string | null } | undefined;

    const alpha = existingState?.alpha ?? DEFAULT_LAPLACE_ALPHA;
    let baselineMatrix: Record<MarkovState, Record<MarkovState, number>> | null = null;
    if (existingState?.baseline_matrix_json) {
      try {
        baselineMatrix = JSON.parse(existingState.baseline_matrix_json) as Record<MarkovState, Record<MarkovState, number>>;
      } catch {
        baselineMatrix = null;
      }
    }
    if (!baselineMatrix && total >= MIN_MARKOV_TRANSITIONS) {
      baselineMatrix = computeLaplaceMatrix(counts, alpha).exact;
    }

    const { driftScore, driftStatus } = computeDriftFromHistory(mode, baselineMatrix, alpha);

    db.prepare(`
      UPDATE markov_model_state
      SET learning_status = ?,
          total_transitions = ?,
          last_trained_utc = ?,
          last_observation_utc = ?,
          baseline_matrix_json = COALESCE(baseline_matrix_json, ?),
          drift_score = ?,
          drift_status = ?,
          updated_at_utc = ?
      WHERE data_mode = ? AND dataset_source = ?
    `).run(
      status,
      total,
      now,
      obsTs,
      baselineMatrix ? JSON.stringify(baselineMatrix) : null,
      driftScore,
      driftStatus,
      now,
      mode,
      source
    );
  });

  tx();
  return getMarkovModelSummary(mode);
}

export interface MarkovEvaluationResult {
  ready: boolean;
  learning_status: MarkovLearningStatus;
  total_transitions: number;
  min_required_transitions: number;
  from_state: MarkovState | null;
  to_state: MarkovState;
  observed_transition_count: number;
  from_state_total: number;
  probability: number | null;
  markov_score: number | null;
  abstention_reason: string | null;
}

/**
 * Deterministic scoring for an observed transition using persisted SQLite Laplace-smoothed counts.
 * Never returns misleading high-confidence Markov anomaly scores when training data is insufficient.
 */
export function scoreMarkovTransition(
  mode: DataMode,
  fromZoneNameOrType: string | null | undefined,
  toZoneNameOrType: string
): MarkovEvaluationResult {
  const summary = initializeMarkovModel(mode);
  const toState = toCanonicalMarkovState(toZoneNameOrType);

  if (!fromZoneNameOrType) {
    return {
      ready: false,
      learning_status: summary.learning_status,
      total_transitions: summary.total_transitions,
      min_required_transitions: summary.min_required_transitions,
      from_state: null,
      to_state: toState,
      observed_transition_count: 0,
      from_state_total: 0,
      probability: null,
      markov_score: null,
      abstention_reason: 'No prior zone recorded for this asset — initial entry transition.',
    };
  }

  const fromState = toCanonicalMarkovState(fromZoneNameOrType);
  const rowCounts = summary.countsMatrix[fromState];
  const fromTotal = MARKOV_STATES.reduce((s, t) => s + (rowCounts[t] || 0), 0);
  const observedCount = rowCounts[toState] || 0;

  if (summary.learning_status !== 'ACTIVE' || summary.total_transitions < summary.min_required_transitions) {
    return {
      ready: false,
      learning_status: summary.learning_status,
      total_transitions: summary.total_transitions,
      min_required_transitions: summary.min_required_transitions,
      from_state: fromState,
      to_state: toState,
      observed_transition_count: observedCount,
      from_state_total: fromTotal,
      probability: null,
      markov_score: null,
      abstention_reason: `Insufficient Markov training data (${summary.total_transitions}/${summary.min_required_transitions} transitions observed in ${summary.dataset_source} dataset). Using deterministic workflow rules only.`,
    };
  }

  const p = summary.exactProbabilityMatrix[fromState][toState];
  // Surprisal normalized against maximum 4-state smoothed rarity, deterministic 0-100 index (not calibrated probability)
  const surpriseBits = -Math.log2(Math.max(1e-6, p));
  const markovScore = Math.min(98, Math.max(2, Math.round((surpriseBits / 5.5) * 100)));

  return {
    ready: true,
    learning_status: summary.learning_status,
    total_transitions: summary.total_transitions,
    min_required_transitions: summary.min_required_transitions,
    from_state: fromState,
    to_state: toState,
    observed_transition_count: observedCount,
    from_state_total: fromTotal,
    probability: Number(p.toFixed(4)),
    markov_score: markovScore,
    abstention_reason: null,
  };
}

export function getMarkovModelSummary(mode: DataMode) {
  const source = datasetSourceForMode(mode);
  ensureMarkovTablesSeeded(mode, source);

  const stateRow = db
    .prepare('SELECT * FROM markov_model_state WHERE data_mode = ? AND dataset_source = ?')
    .get(mode, source) as {
    model_name: string;
    model_version: string;
    learning_status: MarkovLearningStatus;
    total_transitions: number;
    min_required_transitions: number;
    alpha: number;
    last_trained_utc: string | null;
    last_observation_utc: string | null;
    drift_score: number;
    drift_status: string;
  };

  const cellRows = db
    .prepare(
      `SELECT from_state, to_state, transition_count FROM markov_transitions
       WHERE data_mode = ? AND dataset_source = ?`
    )
    .all(mode, source) as Array<{ from_state: MarkovState; to_state: MarkovState; transition_count: number }>;

  const counts = emptyCountsMatrix();
  for (const r of cellRows) {
    counts[r.from_state][r.to_state] = r.transition_count;
  }

  const alpha = stateRow?.alpha ?? DEFAULT_LAPLACE_ALPHA;
  const { exact, rounded } = computeLaplaceMatrix(counts, alpha);

  return {
    model_name: stateRow?.model_name || MARKOV_MODEL_NAME,
    model_version: stateRow?.model_version || MARKOV_MODEL_VERSION,
    data_mode: mode,
    dataset_source: source,
    learning_status: (stateRow?.learning_status || resolveLearningStatus(stateRow?.total_transitions ?? 0)) as MarkovLearningStatus,
    total_transitions: stateRow?.total_transitions ?? 0,
    min_required_transitions: stateRow?.min_required_transitions ?? MIN_MARKOV_TRANSITIONS,
    alpha,
    last_trained_utc: stateRow?.last_trained_utc || null,
    last_observation_utc: stateRow?.last_observation_utc || null,
    drift_score: stateRow?.drift_score ?? 0,
    drift_status: stateRow?.drift_status || 'Insufficient Data',
    states: [...MARKOV_STATES],
    countsMatrix: counts,
    probabilityMatrix: rounded,
    exactProbabilityMatrix: exact,
    smoothing_method: `Laplace smoothing (alpha=${alpha})`,
  };
}
