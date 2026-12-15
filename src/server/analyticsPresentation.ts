const explanationKeys = new Set([
  'anomaly_type', 'alert_type', 'explanation', 'abstention_reason', 'uncertainty_note',
  'uncertainty_reason', 'trigger_condition', 'description', 'title', 'message', 'calibration_notes',
]);

export function presentAnalyticsText(key: string, value: unknown): unknown {
  if (typeof value !== 'string' || !explanationKeys.has(key)) return value;
  return value
    .replace(/Learned Markov surprisal index [^.)]*\(P=[\d.]+\)/gi, 'This transition is unusual in recorded route history')
    .replace(/learned Markov P\([^)]+\)=[\d.]+ from (\d+)\/(\d+) observed transitions/gi, 'seen in $1 of $2 comparable transitions')
    .replace(/Markov model \w+ \((\d+)\/(\d+) transitions\) — deterministic workflow rule triggered/gi, 'the configured workflow flagged this transition while more route history is collected')
    .replace(/ \(rules_score=\d+, (?:markov_score=\d+|rules-only)\)/gi, '')
    .replace(/Rare Markov Transition/gi, 'Unusual Route Transition')
    .replace(/(?:Data-Driven )?Markov (?:Transition|Route) Scorer/gi, 'Route Anomaly Detection')
    .replace(/Deterministic Workflow Rules/gi, 'Workflow Rules')
    .replace(/Markov transition baseline still accumulating training observations/gi, 'More route history is needed')
    .replace(/Insufficient Markov training data/gi, 'Insufficient route history')
    .replace(/Dwell (\d+s) > max_dwell_sec (\d+s) in (.+)/gi, 'Time in $3 reached $1, above the $2 limit')
    .replace(/Battery (\d+(?:\.\d+)?)% < (\d+)% threshold/gi, 'Battery is $1%, below the $2% threshold')
    .replace(/Dynamic accelerometer magnitude delta > 4.2 m\/s² on (.+)/gi, 'An unusually strong movement was detected on $1');
}
