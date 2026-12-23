import { db } from './db.ts';
import type { DataMode } from '../types/index.ts';

const DAY_MS = 86_400_000;
interface Move {
  asset_id: string;
  workflow_id: number | null;
  from_name: string | null;
  to_name: string;
  transition_ts_utc: string;
  is_expected: number;
}

interface Cycle {
  workflowId: number | null;
  completedAt: number;
  startedAt: number;
  stages: Map<string, number>;
}

const cycleCache = new Map<DataMode, { bucket: number; cycles: Cycle[] }>();

function completedCycles(mode: DataMode, asOf: number): Cycle[] {
  const bucket = Math.floor(asOf / 15_000);
  const cutoff = bucket * 15_000;
  const cached = cycleCache.get(mode);
  if (cached?.bucket === bucket) return cached.cycles;

  const moves = db.prepare(`
    SELECT m.asset_id, a.workflow_id, f.name AS from_name, t.name AS to_name,
      m.transition_ts_utc, m.is_expected
    FROM movement_history m
    JOIN assets a ON a.asset_id = m.asset_id AND a.data_mode = m.data_mode
    JOIN zones t ON t.id = m.to_zone_id AND t.data_mode = m.data_mode
    LEFT JOIN zones f ON f.id = m.from_zone_id AND f.data_mode = m.data_mode
    WHERE m.data_mode = ? AND m.transition_ts_utc >= ? AND m.transition_ts_utc < ?
    ORDER BY m.transition_ts_utc DESC, m.id DESC LIMIT 30000
  `).all(mode, new Date(cutoff - 90 * DAY_MS).toISOString(), new Date(cutoff).toISOString()) as Move[];
  const workflows = db.prepare('SELECT id, expected_sequence_json FROM workflows WHERE data_mode = ?')
    .all(mode) as { id: number; expected_sequence_json: string }[];
  const routes = new Map(workflows.map(w => [w.id, JSON.parse(w.expected_sequence_json) as string[]]));
  const pending = new Map<string, { entered: number[] }>();
  const cycles: Cycle[] = [];
  for (const move of moves.reverse()) {
    const route = (move.workflow_id === null ? undefined : routes.get(move.workflow_id)) ?? ['Receiving', 'Storage', 'Dispatch'];
    const dispatchIndex = route.indexOf('Dispatch');
    if (dispatchIndex < 1) continue;
    const time = Date.parse(move.transition_ts_utc);
    if (!Number.isFinite(time)) continue;
    if (move.to_name === route[0]) {
      pending.set(move.asset_id, { entered: [time] });
      continue;
    }
    const cycle = pending.get(move.asset_id);
    if (!cycle) continue;
    const stage = cycle.entered.length;
    if (!move.is_expected || move.from_name !== route[stage - 1] ||
        move.to_name !== route[stage] || time <= cycle.entered[stage - 1] || time - cycle.entered[0] > DAY_MS) {
      pending.delete(move.asset_id);
      continue;
    }
    if (stage === dispatchIndex) {
      cycles.push({
        workflowId: move.workflow_id,
        completedAt: time,
        startedAt: cycle.entered[0],
        stages: new Map(cycle.entered.map((entered, i) => [route[i], (time - entered) / 1000])),
      });
      pending.delete(move.asset_id);
    } else {
      cycle.entered.push(time);
    }
  }
  const newest = cycleCache.get(mode);
  if (!newest || bucket >= newest.bucket) cycleCache.set(mode, { bucket, cycles });
  return cycles;
}

export function countCompletedCycles(mode: DataMode, asOf = Date.now()) {
  return completedCycles(mode, asOf).length;
}

export function learnRemainingTime(mode: DataMode, workflowId: number | null, zone: string, dwell: number, minimum: number, asOf: number) {
  const eligible = completedCycles(mode, asOf)
    .filter(cycle => cycle.workflowId === workflowId && cycle.completedAt < asOf)
    .flatMap(cycle => {
      const seconds = cycle.stages.get(zone);
      if (seconds === undefined || seconds <= dwell) return [];
      return [{ seconds, stageAt: cycle.completedAt - seconds * 1000 }];
    });
  // Three UTC shift buckets are available in Live; the aggregate is retained when a shift has sparse history.
  const shift = (t: number) => Math.floor(new Date(t).getUTCHours() / 8);
  const shiftSamples = mode === 'LIVE' ? eligible.filter(row => shift(row.stageAt) === shift(asOf)) : [];
  const timeOfDayUsed = mode === 'LIVE' && shiftSamples.length >= minimum;
  const samples = (timeOfDayUsed ? shiftSamples : eligible).map(row => row.seconds).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  const seconds = samples.length < minimum ? null
    : (samples[mid] + samples[Math.floor((samples.length - 1) / 2)]) / 2 - dwell;
  const interval = mode === 'LIVE' && samples.length >= minimum
    ? [samples[Math.floor((samples.length - 1) * 0.1)] - dwell, samples[Math.ceil((samples.length - 1) * 0.9)] - dwell] : null;
  return { seconds, sampleCount: samples.length, timeOfDayUsed, interval };
}

export function evaluateLiveDispatchEta(asOf = Date.now(), minimum = 20) {
  const cycles = completedCycles('LIVE', asOf);
  const dates = [...new Set(cycles.map(cycle => new Date(cycle.startedAt).toISOString().slice(0, 10)))].sort();
  const cutoff = dates.length >= 2 ? Date.parse(dates[Math.max(1, Math.floor(dates.length * 0.7))] + 'T00:00:00Z') : null;
  const train = cutoff === null ? [] : cycles.filter(cycle => cycle.completedAt < cutoff);
  const heldOut = cutoff === null ? [] : cycles.filter(cycle => cycle.startedAt >= cutoff);
  const workflows = db.prepare("SELECT id,expected_sequence_json,expected_dwell_json FROM workflows WHERE data_mode='LIVE'")
    .all() as { id: number; expected_sequence_json: string; expected_dwell_json: string }[];
  const baselines = new Map(workflows.map(w => {
    const seq = JSON.parse(w.expected_sequence_json) as string[];
    const dwell = JSON.parse(w.expected_dwell_json) as Record<string, number>;
    return [w.id, seq.slice(0, seq.indexOf('Dispatch')).reduce((sum, zone) => sum + (dwell[zone] ?? 0), 0)];
  }));
  let modelError = 0, baselineError = 0, compared = 0;
  for (const cycle of heldOut) {
    const observed = (cycle.completedAt - cycle.startedAt) / 1000;
    const samples = train.filter(row => row.workflowId === cycle.workflowId)
      .map(row => (row.completedAt - row.startedAt) / 1000).sort((a,b) => a-b);
    const baseline = cycle.workflowId === null ? 480 : baselines.get(cycle.workflowId);
    if (samples.length < minimum || !baseline) continue;
    modelError += Math.abs(samples[Math.floor(samples.length / 2)] - observed);
    baselineError += Math.abs(baseline - observed);
    compared++;
  }
  return { totalRuns: cycles.length, trainRuns: train.length, heldOutRuns: heldOut.length, compared,
    cutoffUtc: cutoff === null ? null : new Date(cutoff).toISOString(), minimumTrainingPerWorkflow: minimum,
    modelMaeSeconds: compared ? Math.round(modelError / compared) : null,
    baselineMaeSeconds: compared ? Math.round(baselineError / compared) : null };
}

const stageCache = new Map<string, { bucket: number; dwellTimes: number[] }>();

export function learnStageDwell(mode: DataMode, workflowId: number | null, fromZone: string, toZone: string, dwell: number, minimum: number, asOf: number) {
  const bucket = Math.floor(asOf / 60_000);
  const end = bucket * 60_000;
  const key = JSON.stringify([mode, workflowId, fromZone, toZone]);
  let sample = stageCache.get(key);
  if (sample?.bucket !== bucket) {
    const rows = db.prepare(`
      SELECT m.dwell_in_prev_sec AS seconds
      FROM movement_history m
      JOIN assets a ON a.asset_id = m.asset_id AND a.data_mode = m.data_mode
      JOIN zones f ON f.id = m.from_zone_id AND f.data_mode = m.data_mode
      JOIN zones t ON t.id = m.to_zone_id AND t.data_mode = m.data_mode
      WHERE m.data_mode = ? AND a.workflow_id IS ? AND f.name = ? AND t.name = ?
        AND m.is_expected = 1 AND m.dwell_in_prev_sec > 0 AND m.dwell_in_prev_sec <= 86400
        AND m.transition_ts_utc >= ? AND m.transition_ts_utc < ?
      ORDER BY m.transition_ts_utc DESC LIMIT 3000
    `).all(mode, workflowId, fromZone, toZone, new Date(end - 90 * DAY_MS).toISOString(), new Date(end).toISOString()) as { seconds: number }[];
    sample = { bucket, dwellTimes: rows.map(row => row.seconds).sort((a, b) => a - b) };
    stageCache.set(key, sample);
  }
  const eligible = sample.dwellTimes.filter(seconds => seconds > dwell);
  const middle = Math.floor(eligible.length / 2);
  return { sampleCount: eligible.length, seconds: eligible.length >= minimum
    ? (eligible[middle] + eligible[Math.floor((eligible.length - 1) / 2)]) / 2 - dwell : null };
}

const dwellTailCache = new Map<number, { minute: number; seconds: number | null }>();

export function liveZoneDwellP90(zoneId: number, asOf: number): number | null {
  const minute = Math.floor(asOf / 60_000);
  const cached = dwellTailCache.get(zoneId);
  if (cached?.minute === minute) return cached.seconds;
  const end = minute * 60_000;
  const history = db.prepare(`SELECT dwell_in_prev_sec AS seconds FROM movement_history
    WHERE data_mode='LIVE' AND from_zone_id=? AND confidence>=0.6 AND dwell_in_prev_sec>0
      AND transition_ts_utc BETWEEN ? AND ?
    ORDER BY transition_ts_utc DESC LIMIT 500`)
    .all(zoneId, new Date(end - 30 * DAY_MS).toISOString(), new Date(end).toISOString()) as { seconds: number }[];
  const sorted = history.map(row => row.seconds).sort((a,b) => a-b);
  const seconds = sorted.length >= 10 ? sorted[Math.ceil(sorted.length * 0.9) - 1] : null;
  dwellTailCache.set(zoneId, { minute, seconds });
  return seconds;
}

const flowCache = new Map<string, { bucket: number; minutes: number; result: { arrivalsPerHour: number; departuresPerHour: number; days: number; windows: number } }>();

export function learnZoneFlow(mode: DataMode, zoneId: number, asOf: number, recentMinutes: number) {
  const bucket = Math.floor(asOf / 60_000);
  const hourStart = Math.floor(asOf / 3_600_000) * 3_600_000;
  const key = `${mode}:${zoneId}`;
  const cached = flowCache.get(key);
  if (cached?.bucket === bucket && cached.minutes === recentMinutes) return cached.result;
  // Use matching UTC hours on previous days, disjoint from the recent flow window.
  const counts = db.prepare(`
    SELECT COUNT(CASE WHEN to_zone_id = @zone THEN 1 END) AS arrivals,
      COUNT(CASE WHEN from_zone_id = @zone THEN 1 END) AS departures
    FROM movement_history
    WHERE data_mode = @mode AND transition_ts_utc >= @start AND transition_ts_utc < @end
      AND (from_zone_id = @zone OR to_zone_id = @zone)
  `);
  let days = 0;
  let arrivals = 0;
  let departures = 0;
  for (let offset = 1; offset <= 28; offset++) {
    const start = hourStart - offset * DAY_MS;
    const row = counts.get({ mode, zone: zoneId, start: new Date(start).toISOString(),
      end: new Date(start + 3_600_000).toISOString() }) as { arrivals: number; departures: number };
    if (row.arrivals + row.departures === 0) continue;
    days++;
    arrivals += row.arrivals;
    departures += row.departures;
  }
  let windows = 0;
  let exposureHours = days;
  if (days < 3) {
    // Use older traffic from this shift when matching days are still scarce.
    const windowMs = recentMinutes * 60_000;
    const historyEnd = Math.floor((bucket * 60_000 - windowMs) / windowMs) * windowMs;
    arrivals = 0;
    departures = 0;
    for (let offset = 1; offset <= Math.min(12, Math.floor(360 / recentMinutes)); offset++) {
      const start = historyEnd - offset * windowMs;
      const row = counts.get({ mode, zone: zoneId, start: new Date(start).toISOString(),
        end: new Date(start + windowMs).toISOString() }) as { arrivals: number; departures: number };
      if (row.arrivals + row.departures === 0) continue;
      windows++;
      arrivals += row.arrivals;
      departures += row.departures;
    }
    exposureHours = windows * recentMinutes / 60;
  }
  const result = { arrivalsPerHour: exposureHours ? arrivals / exposureHours : 0,
    departuresPerHour: exposureHours ? departures / exposureHours : 0, days, windows };
  flowCache.set(key, { bucket, minutes: recentMinutes, result });
  return result;
}
