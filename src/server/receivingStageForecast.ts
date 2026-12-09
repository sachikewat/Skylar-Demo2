import model from './receiving-stage-model.json' with { type: 'json' };

const trainingCutoff = Date.parse(model.latest_source_timestamp_utc);
const dwellTimes = model.receiving_dwell_seconds;

function median(sorted: number[]) {
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

export function forecastReceivingToStorage(elapsedSeconds: number, asOf: number) {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0 || !Number.isFinite(asOf) || asOf <= trainingCutoff) {
    return null;
  }
  const stillInReceiving = dwellTimes.filter(seconds => seconds > elapsedSeconds);
  if (stillInReceiving.length < model.minimum_support) return null;

  const reference = model.method === 'conditional_median' ? stillInReceiving : dwellTimes;
  return {
    remaining_seconds: Math.max(1, Math.round(median(reference) - elapsedSeconds)),
    comparable_samples: stillInReceiving.length,
    model_version: model.version,
    heldout_mae_seconds: model.heldout_mae_seconds,
    heldout_trip_count: model.heldout_trip_count,
  };
}
