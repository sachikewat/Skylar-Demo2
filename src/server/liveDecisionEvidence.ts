import { db } from './db.ts';

const DAY = 86_400_000;
const HOUR = 3600_000;
const MIN_SUPPORT = 5;
const asIso = (time: number) => new Date(time).toISOString();

export function quantile(values: number[], q: number) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * q;
  return Math.round(sorted[Math.floor(index)] + (sorted[Math.ceil(index)] - sorted[Math.floor(index)]) * (index % 1));
}

type TrackMove = {
  asset_id: string; asset_type: string; context: string; track: string; from_name: string; to_name: string;
  transition_ts_utc: string; is_expected: number;
};

export function liveSequenceEvidence(now: number) {
  const rows = db.prepare(`SELECT m.asset_id, a.asset_type, f.name AS from_name, z.name AS to_name,
    m.transition_ts_utc, m.is_expected,
    CASE WHEN task.id IS NOT NULL THEN 'Task → ' || destination.name ELSE 'Workflow → ' || COALESCE(w.name, 'Unassigned') END AS context,
    CASE WHEN task.id IS NOT NULL THEN 'task-' || CAST(task.id AS TEXT) ELSE 'workflow-' || COALESCE(CAST(w.id AS TEXT), 'unassigned') END AS track
    FROM movement_history m JOIN assets a ON a.asset_id=m.asset_id AND a.data_mode=m.data_mode
    JOIN zones f ON f.id=m.from_zone_id AND f.data_mode=m.data_mode
    JOIN zones z ON z.id=m.to_zone_id AND z.data_mode=m.data_mode
    LEFT JOIN workflows w ON w.id=a.workflow_id AND w.data_mode=m.data_mode
    LEFT JOIN demo2_tasks task ON task.asset_id=m.asset_id AND task.data_mode=m.data_mode
      AND task.started_at<=m.transition_ts_utc AND (task.completed_at IS NULL OR task.completed_at>m.transition_ts_utc)
    LEFT JOIN zones destination ON destination.id=task.target_zone_id AND destination.data_mode=m.data_mode
    WHERE m.data_mode='LIVE' AND m.confidence>=0.6 AND m.transition_ts_utc BETWEEN ? AND ?
    ORDER BY m.transition_ts_utc DESC,m.id DESC LIMIT 10000`).all(asIso(now - 90 * DAY), asIso(now)) as TrackMove[];
  const normal = rows.filter(row => row.is_expected);
  const recent = new Map<string, TrackMove[]>();
  for (const row of rows) {
    const latest = recent.get(row.asset_id);
    if (!latest) recent.set(row.asset_id, [row]);
    else if (latest.length < 20 && latest[0].track === row.track && latest.at(-1)!.from_name === row.to_name
      && Date.parse(latest.at(-1)!.transition_ts_utc) - Date.parse(row.transition_ts_utc) < 4 * HOUR
      && !latest.some(move => move.from_name === 'Receiving')) latest.push(row);
  }
  const zones = new Set(rows.flatMap(row => [row.from_name, row.to_name]));
  const evidence = new Map([...recent].map(([assetId, track]) => {
    const first = Date.parse(track.at(-1)!.transition_ts_utc);
    const history = normal.filter(row => row.asset_type === track[0].asset_type && row.context === track[0].context &&
      Date.parse(row.transition_ts_utc) < first);
    const steps = [...track].reverse().map((move, i, steps) => {
      const prior = history.filter(row => row.from_name === move.from_name);
      const hits = prior.filter(row => row.to_name === move.to_name).length;
      const probability = prior.length >= MIN_SUPPORT ? (hits + 1) / (prior.length + Math.max(zones.size, 2)) : null;
      const repeatedReturn = steps.slice(0, i).filter(step => step.from_name === move.to_name).length >= 2;
      return { from: move.from_name, to: move.to_name, at: move.transition_ts_utc, samples: prior.length, probability,
        score: probability === null ? null : Math.min(100, Math.round(-Math.log2(probability) * 20)),
        rulesFlag: !move.is_expected || repeatedReturn, repeatedReturn };
    });
    const scores = steps.flatMap(step => step.score === null ? [] : [step.score]);
    return [assetId, {
      context: track[0].context, assetType: track[0].asset_type, steps,
      trackScore: scores.length === steps.length ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null,
      rulesFlags: steps.filter(step => step.rulesFlag).length,
      disagreement: steps.filter(step => step.score !== null && (step.score >= 55) !== step.rulesFlag).length,
    }] as const;
  }));
  return evidence;
}

export function evaluateLiveSequence() {
  const labels = db.prepare(`SELECT s.started_at_utc,o.observed_at_utc,o.previous_zone_name,o.true_zone_name,
    o.is_anomaly,a.asset_type,COALESCE(w.name,'Unassigned') AS workflow,w.expected_sequence_json,d.name AS task_zone
    FROM ground_truth_observations o JOIN ground_truth_sessions s ON s.id=o.session_id
    JOIN assets a ON a.asset_id=o.asset_id AND a.data_mode=s.data_mode
    LEFT JOIN workflows w ON w.id=a.workflow_id AND w.data_mode=a.data_mode
    LEFT JOIN demo2_tasks t ON t.asset_id=a.asset_id AND t.data_mode=a.data_mode AND t.started_at<=o.observed_at_utc
      AND (t.completed_at IS NULL OR t.completed_at>o.observed_at_utc)
    LEFT JOIN zones d ON d.id=t.target_zone_id AND d.data_mode=t.data_mode
    WHERE s.data_mode='LIVE' AND s.dataset_source='REAL' AND s.ended_at_utc IS NOT NULL AND o.previous_zone_name IS NOT NULL
    ORDER BY o.observed_at_utc DESC LIMIT 500`).all() as { started_at_utc:string; previous_zone_name:string; true_zone_name:string;
      is_anomaly:number; asset_type:string; workflow:string; expected_sequence_json:string|null; task_zone:string|null }[];
  const training = db.prepare(`SELECT COUNT(*) AS n,COUNT(CASE WHEN z.name=? THEN 1 END) AS hits
    FROM movement_history m JOIN assets a ON a.asset_id=m.asset_id AND a.data_mode=m.data_mode
    JOIN zones f ON f.id=m.from_zone_id AND f.data_mode=m.data_mode
    JOIN zones z ON z.id=m.to_zone_id AND z.data_mode=m.data_mode
    LEFT JOIN workflows w ON w.id=a.workflow_id AND w.data_mode=a.data_mode
    LEFT JOIN demo2_tasks t ON t.asset_id=a.asset_id AND t.data_mode=a.data_mode AND t.started_at<=m.transition_ts_utc
      AND (t.completed_at IS NULL OR t.completed_at>m.transition_ts_utc)
    LEFT JOIN zones d ON d.id=t.target_zone_id AND d.data_mode=t.data_mode
    WHERE m.data_mode='LIVE' AND m.is_expected=1 AND m.confidence>=0.6 AND m.transition_ts_utc<?
      AND a.asset_type=? AND f.name=? AND ((? IS NOT NULL AND d.name=?) OR (? IS NULL AND t.id IS NULL AND COALESCE(w.name,'Unassigned')=?))`);
  const k = (db.prepare("SELECT COUNT(*) AS n FROM zones WHERE data_mode='LIVE'").get() as { n:number }).n;
  const tally = () => ({ caught: 0, falseAlerts: 0, missed: 0 });
  const rules = tally(), model = tally();
  function count(result: ReturnType<typeof tally>, predicted: boolean, actual: boolean) {
    if (actual) result[predicted ? 'caught' : 'missed']++;
    else if (predicted) result.falseAlerts++;
  }
  let compared = 0;
  for (const row of labels) {
    const prior = training.get(row.true_zone_name,row.started_at_utc,row.asset_type,row.previous_zone_name,
      row.task_zone,row.task_zone,row.task_zone,row.workflow) as { n:number;hits:number };
    if (prior.n < MIN_SUPPORT) continue;
    const route = row.expected_sequence_json ? JSON.parse(row.expected_sequence_json) as string[] : ['Receiving','Storage','Dispatch'];
    const fromIndex = route.indexOf(row.previous_zone_name);
    const rulesFlag = fromIndex < 0 || route[fromIndex + 1] !== row.true_zone_name;
    const modelFlag = -Math.log2((prior.hits + 1) / (prior.n + Math.max(k, 2))) * 20 >= 55;
    compared++;
    count(rules,rulesFlag,Boolean(row.is_anomaly));
    count(model,modelFlag || rulesFlag,Boolean(row.is_anomaly));
  }
  return { labels: labels.length, compared, rules, model };
}

export function liveCongestionEvidence(zoneId: number, now: number) {
  const rows = db.prepare(`SELECT m.asset_id,m.dwell_in_prev_sec,m.transition_ts_utc,
    m.to_zone_id,f.name AS from_name,z.name AS to_name
    FROM movement_history m JOIN zones f ON f.id=m.from_zone_id AND f.data_mode=m.data_mode
    JOIN zones z ON z.id=m.to_zone_id AND z.data_mode=m.data_mode
    WHERE m.data_mode='LIVE' AND m.confidence>=0.6 AND (m.from_zone_id=? OR m.to_zone_id=?)
      AND m.transition_ts_utc BETWEEN ? AND ? ORDER BY m.transition_ts_utc DESC LIMIT 2000`)
    .all(zoneId, zoneId, asIso(now - 30 * DAY), asIso(now)) as {
      asset_id: string; dwell_in_prev_sec: number; transition_ts_utc: string; to_zone_id: number; from_name: string; to_name: string;
    }[];
  const dwell = rows.filter(row => row.to_zone_id !== zoneId && row.dwell_in_prev_sec > 0).map(row => row.dwell_in_prev_sec);
  const movements = rows.filter(row => Date.parse(row.transition_ts_utc) >= now - 600_000).slice(0, 8);
  const audits = db.prepare(`SELECT observed_at_utc,observed_count,sensor_count FROM live_zone_count_checks
    WHERE zone_id=? ORDER BY observed_at_utc DESC,id DESC LIMIT 25`).all(zoneId) as {
      observed_at_utc: string; observed_count: number; sensor_count: number;
    }[];
  return { dwellSamples: dwell.length, medianDwell: dwell.length ? quantile(dwell, 0.5) : null,
    p90Dwell: dwell.length ? quantile(dwell, 0.9) : null, movements,
    countChecks: audits.length, lastCountCheck: audits[0] ?? null,
    meanAbsoluteCountError: audits.length ? audits.reduce((sum, check) => sum + Math.abs(check.observed_count - check.sensor_count), 0) / audits.length : null };
}

type WorkTask = { started_at: string; completed_at: string | null };
export function liveUtilizationOutlook(tasks: WorkTask[], now: number) {
  const ended = tasks.flatMap(task => {
    const start = Date.parse(task.started_at), end = Date.parse(task.completed_at ?? '');
    return Number.isFinite(start) && end > start && end <= now ? [{ start, end }] : [];
  });
  const turnaround = ended.map(task => (task.end - task.start) / 1000);
  const comparable: number[] = [];
  for (let day = 1; day <= 14; day++) {
    const start = now - day * DAY, end = start + HOUR;
    const hasTaskRecords = ended.some(task => task.start < start + DAY / 2 && task.end > start - DAY / 2);
    if (hasTaskRecords) comparable.push(Math.min(1, ended.reduce((sum, task) =>
      sum + Math.max(0, Math.min(end, task.end) - Math.max(start, task.start)), 0) / HOUR));
  }
  const predicted = comparable.length >= 3 ? quantile(comparable.map(value => value * 100), 0.5) : null;
  return {
    samples: comparable.length, completedTasks: turnaround.length, busyPercent: predicted,
    interval: predicted === null ? null : [quantile(comparable.map(value => value * 100), 0.1), quantile(comparable.map(value => value * 100), 0.9)],
    expectedTurnaround: turnaround.length >= 3 ? quantile(turnaround, 0.5) : null,
    outlook: predicted === null ? null : predicted >= 80 ? 'Likely overused' : predicted <= 20 ? 'Likely idle' : 'Balanced',
  };
}

export function liveRouteTrials(origin: string, destination: string, baselinePath: string[], recommendedPath: string[]) {
  const rows = db.prepare(`SELECT baseline_seconds,recommended_seconds,baseline_path_json,recommended_path_json FROM live_route_trials
    WHERE origin_name=? AND destination_name=? ORDER BY observed_at_utc DESC,id DESC LIMIT 100`)
    .all(origin, destination) as { baseline_seconds: number; recommended_seconds: number; baseline_path_json: string; recommended_path_json: string }[];
  const matched = rows.filter(row => row.baseline_path_json === JSON.stringify(baselinePath) && row.recommended_path_json === JSON.stringify(recommendedPath));
  const savings = matched.map(row => row.baseline_seconds - row.recommended_seconds);
  return { pairedTrials: matched.length, recordedTrials: rows.length,
    medianSavingsSeconds: savings.length >= 3 ? quantile(savings, 0.5) : null,
    fasterTrials: savings.filter(value => value > 0).length };
}
