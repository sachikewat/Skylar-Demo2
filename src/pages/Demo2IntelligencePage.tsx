import { useState, type FormEvent } from 'react';
import { useApp } from '../context/AppContext.js';
import { apiFetch, formatDuration, formatLocalTime } from '../lib/api.js';
import { hasPermission } from '../lib/permissions.js';
import { useModeData } from '../lib/useModeData.js';
import type { getDemo2Intelligence } from '../server/demo2Intelligence.ts';
import type { computeRouteRecommendation } from '../server/p1Engine.ts';

type Intelligence = ReturnType<typeof getDemo2Intelligence>;
type Route = ReturnType<typeof computeRouteRecommendation> & {
  measuredComparison?: { pairedTrials: number; recordedTrials: number; medianSavingsSeconds: number | null; fasterTrials: number };
};
const input = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900';
const button = 'rounded-lg bg-[#0D597C] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50';
const panel = 'rounded-xl border border-slate-200 bg-white p-4 text-slate-900';
const unavailable = 'Insufficient evidence';

export function Demo2IntelligencePage() {
  const { dataMode, user, notify } = useApp();
  return <Workspace key={dataMode} mode={dataMode} canAssign={hasPermission(user, 'write:assets')}
    canConfigure={hasPermission(user, 'write:zones')} notify={notify} />;
}

function Workspace({ mode, canAssign, canConfigure, notify }: {
  mode: 'LIVE' | 'DEMO'; canAssign: boolean; canConfigure: boolean;
  notify: (kind: 'success' | 'error', text: string) => void;
}) {
  const [cartId, setCart] = useState('');
  const [target, setTarget] = useState('');
  const [origin, setOrigin] = useState('');
  const [allowed, setAllowed] = useState<string[]>([]);
  const [route, setRoute] = useState<Route | null>(null);
  const [busy, setBusy] = useState(false);
  const [distance, setDistance] = useState('');
  const [seconds, setSeconds] = useState('');
  const [measured, setMeasured] = useState('');
  const [physicalCount, setPhysicalCount] = useState('');
  const [baselineMeasured, setBaselineMeasured] = useState('');
  const [recommendedMeasured, setRecommendedMeasured] = useState('');
  const [assetType, setAssetType] = useState('');
  const [maxWait, setMaxWait] = useState('');
  const [refresh, setRefresh] = useState(0);
  const { data, error, loading, reload } = useModeData(mode, refresh, current =>
    apiFetch<Intelligence>('/api/demo2/intelligence?targetZone=' + encodeURIComponent(target), { modeOverride: current }), [target]);
  const cart = data?.assets.find(item => item.asset_id === cartId) ?? data?.assets[0];
  const selected = cart?.asset_id ?? '';
  const alert = cart?.anomalies[0];
  const live = mode === 'LIVE';
  const routeOptions = !!origin && !!target && origin !== target;
  const evidence = cart?.liveEvidence;
  const dispatchCandidates = live ? data?.recommendations.filter(candidate => (!assetType || candidate.assetType === assetType)
    && (!maxWait || (candidate.routeSeconds !== null && candidate.routeSeconds <= Number(maxWait) * 60))) ?? []
    : data?.recommendations ?? [];
  const recommended = dispatchCandidates[0];
  const canPairRoute = route?.recommended_reachable && route.baseline_feasible &&
    route.recommended_route.join(' → ') !== route.baseline_route.join(' → ');
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try { await operation(); }
    catch (failure) { notify('error', failure instanceof Error ? failure.message : 'The request failed.'); }
    finally { setBusy(false); }
  };
  const write = (path: string, payload: object, message: string, method = 'POST') => run(async () => {
    await apiFetch('/api/demo2/' + path, { method, modeOverride: mode, body: JSON.stringify(payload) });
    notify('success', message);
    setRefresh(value => value + 1);
  });
  const plan = (event: FormEvent) => {
    event.preventDefault();
    const from = data?.zones.find(z => String(z.id) === origin)?.name ?? '';
    const to = data?.zones.find(z => String(z.id) === target)?.name ?? '';
    void run(async () => {
      setRoute(await apiFetch<Route>('/api/demo2/route?' + new URLSearchParams({ from, to }), { modeOverride: mode }));
    });
  };

  return <div className="space-y-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-xl font-bold">Asset Intelligence</h1>
        <p className="text-sm text-slate-600">{mode === 'LIVE' ? 'Live gateway observations and confirmed warehouse records' : 'Simulated warehouse dataset'}</p>
      </div>
      <button className={button} onClick={() => void reload()} disabled={loading}>Refresh</button>
    </header>
    {loading && !data && <p role="status">Loading warehouse evidence…</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {data && <>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={panel} aria-labelledby="asset-intelligence">
          <h2 id="asset-intelligence" className="mb-3 font-bold">Cart movement and workflow</h2>
          <label className="flex flex-wrap items-center gap-2 text-sm">Cart
            <select className={input} value={selected} onChange={event => setCart(event.target.value)}>
              {!cart && <option value="">No carts registered</option>}
              {data.assets.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.name} · {asset.asset_id}</option>)}
            </select>
          </label>
          {cart && <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
            {live && <Metric name="Estimated warehouse zone" value={cart.zone_name
              ? cart.zone_name + ' · ' + Math.round(cart.zone_confidence * 100) + '% confidence' +
              (cart.confident ? '' : cart.freshLocationSignal ? ' · Verify location' : ' · Last known zone')
              : 'Zone unconfirmed'} />}
            {live && cart.location_uncertainty && !cart.confident && <Metric name="Location evidence" value={cart.location_uncertainty} />}
            {live && <Metric name="Last BLE observation" value={cart.last_seen_utc ? formatLocalTime(cart.last_seen_utc) : 'Awaiting signal'} />}
            <Metric name="Route / sequence anomaly" value={cart.anomalies[0] ? cart.anomalies[0].anomaly_type + ' · score ' + Math.round(cart.anomalies[0].anomaly_score) : 'No open route alerts'} />
            <Metric name="Dwell and Dispatch ETA" value={(cart.dispatchSeconds === null ? unavailable : (cart.dispatchSeconds === 0 ? 'Arrived' : formatDuration(cart.dispatchSeconds)) + ' · ' + cart.etaBasis + ' · ' + cart.delayRisk + ' delay risk' +
              (cart.dispatchConditional ? ' · Conditional on last accepted zone: ' + cart.zone_name : '')) +
              (cart.remainingDwell === null ? ' · Zone dwell forecast unavailable' : ' · ' + formatDuration(cart.remainingDwell) + ' remaining in zone')} />
            {live && <Metric name="Receiving → Storage ETA" value={cart.receivingStage
              ? formatDuration(cart.receivingStage.seconds) + ' · ' + (cart.receivingStage.samples ?? 0) + ' comparable trips'
              : 'Forecast unavailable for this cart'} />}
            <Metric name="Movement behaviour" value={cart.movementPattern ? (cart.movementPattern.unusual ? 'Unseen cart transition' : 'Seen in cart history') + ' · ' + cart.movementPattern.observed : unavailable} />
            <Metric name="Unexpected stoppage" value={cart.stoppage === null ? 'Requires an active task and fresh IMU history' : cart.stoppage ? 'Review unexpected stop' : 'No sustained stop detected'} />
            <Metric name="Movement speed / acceleration" value={(cart.speed ? cart.speed.mps.toFixed(2) + ' m/s measured segment average' + (cart.speed.unusual ? ' · Unusual segment speed' : '') : 'No measured traversal') + (cart.acceleration === null ? '' : ' · ' + cart.acceleration.toFixed(2) + ' m/s² change from gravity' + (cart.acceleration > 4.2 ? ' · Review acceleration' : ''))} />
            <Metric name="Asset availability" value={cart.availabilitySeconds === null ? unavailable : cart.availabilitySeconds === 0 ? cart.available ? 'Available' : 'At destination · confirm completion' : 'At estimated task completion · ' + formatDuration(cart.availabilitySeconds)} />
            <Metric name="Next-zone prediction" value={cart.nextZone ? cart.nextZone + ' · ' + cart.nextScope + ' (' + cart.nextSamples + ')' : unavailable} />
            <Metric name="Possible asset misuse" value={cart.misuse === null ? 'Requires an active task and a verified zone transition' : cart.misuse ? 'Review movement outside permitted task zones' : 'Within permitted task zones'} />
            <Metric name="Abnormal return" value={cart.anomalies.find(alert => /return/i.test(alert.anomaly_type))?.explanation ?? 'No open return alert'} />
            <Metric name="Task completion prediction" value={!cart.task ? 'No active task' : cart.task.target + ' · ' + (cart.taskEta === null ? unavailable : cart.taskEta === 0 ? 'At destination · confirm completion' : formatDuration(cart.taskEta))} />
            <Metric name="Asset utilization" value={cart.utilization ? cart.utilization.utilization_risk + ' · heuristic score ' + cart.utilization.current_utilization_pct : unavailable} />
          </dl>}
          {live && alert && <details className="mt-3 border-t border-slate-200 pt-2 text-sm">
            <summary className="cursor-pointer font-semibold">Anomaly evidence · {alert.anomaly_type}</summary>
            <p className="mt-2">{alert.explanation}</p>
            {alert.trigger_condition && <p className="mt-1"><b>Trigger</b> {alert.trigger_condition}</p>}
            {alert.expectedRoute.length > 0 && <p className="mt-1"><b>Expected route</b> {alert.expectedRoute.join(' → ')}</p>}
            {alert.observedRoute.length > 0 && <p className="mt-1"><b>Observed route</b> {alert.observedRoute.join(' → ')}</p>}
            {alert.abstention_reason && <p className="mt-1 text-slate-600">{alert.abstention_reason}</p>}
          </details>}
          {live && <details className="mt-3 border-t border-slate-200 pt-2 text-sm">
            <summary className="cursor-pointer font-semibold">A · Track scoring and rules comparison</summary>
            {evidence?.sequence ? <>
              <p className="my-2">{evidence.sequence.assetType} · {evidence.sequence.context} · {evidence.sequence.trackScore === null
                ? 'Track score awaits more matching history' : 'Track score ' + evidence.sequence.trackScore + '/100'} · {evidence.sequence.rulesFlags} rule flags</p>
              <ul className="space-y-1">{evidence.sequence.steps.map(step => <li key={step.at + step.from + step.to}>
                {step.from} → {step.to} · {step.probability === null ? step.samples + '/5 prior departures' : Math.round(step.probability * 100) + '% likelihood · score ' + step.score}
                {' · '}{step.repeatedReturn ? 'Repeated return' : step.rulesFlag ? 'Workflow rule flagged' : 'No workflow rule flagged'}
              </li>)}</ul>
              {evidence.sequence.trackScore !== null && <p className="mt-2">{evidence.sequence.disagreement} differences between the learned scorer and rules.</p>}
            </> : <p className="mt-2">Waiting for a qualifying Live route track.</p>}
            {data.sequenceEvaluation && <p className="mt-2">{data.sequenceEvaluation.compared
              ? data.sequenceEvaluation.compared + ' independently labeled transitions · rules caught ' + data.sequenceEvaluation.rules.caught +
              ' with ' + data.sequenceEvaluation.rules.falseAlerts + ' false alerts · combined model caught ' + data.sequenceEvaluation.model.caught +
              ' with ' + data.sequenceEvaluation.model.falseAlerts + ' false alerts.'
              : data.sequenceEvaluation.labels + ' labels in completed Live sessions · no eligible held-out comparison yet.'}</p>}
          </details>}
          {live && <details className="mt-3 border-t border-slate-200 pt-2 text-sm">
            <summary className="cursor-pointer font-semibold">B · Dispatch forecast validation</summary>
            <p className="mt-2">{evidence?.timeOfDayUsed ? 'Using history from the same UTC shift.' : 'Using pooled history or configured dwell until same-shift history is sufficient.'}
              {' '}{evidence?.empiricalInterval ? 'Interval estimated from historical trips.' : 'Baseline uncertainty interval.'}</p>
            {evidence?.earlySlaWarning && <p className="mt-1 font-semibold text-amber-800">Predicted SLA overrun before the zone dwell threshold.</p>}
            {data.evaluation && <p className="mt-2">{data.evaluation.trainRuns} training runs · {data.evaluation.heldOutRuns} later held-out runs · {data.evaluation.compared
              ? 'Model error ' + formatDuration(data.evaluation.modelMaeSeconds) + ' vs dwell baseline ' + formatDuration(data.evaluation.baselineMaeSeconds)
              : 'No comparable holdout result yet. Requires ' + data.evaluation.minimumTrainingPerWorkflow + ' earlier runs per workflow and a later test day.'}</p>}
          </details>}
          {live && evidence && <div className="mt-3 rounded-lg bg-slate-50 p-2 text-sm">
            <h3 className="font-semibold">D · Next-hour utilization and turnaround</h3>
            <p>{evidence.utilization.busyPercent === null ? 'Waiting for 3 comparable workdays of task history.' :
              evidence.utilization.outlook + ' · ' + evidence.utilization.busyPercent + '% busy' +
              (evidence.utilization.interval ? ' (' + evidence.utilization.interval.join('–') + '% historical range)' : '')}
              {' · '}{evidence.utilization.expectedTurnaround === null ? 'Turnaround needs 3 completed tasks' :
                'Typical turnaround ' + formatDuration(evidence.utilization.expectedTurnaround)}</p>
          </div>}
          {!live && alert?.abstention_reason && <p className="mt-3 text-xs text-slate-600">{alert.abstention_reason}</p>}
        </section>
        <section className={panel} aria-labelledby="cart-assignment">
          <h2 id="cart-assignment" className="mb-3 font-bold">Cart assignment and route planning</h2>
          <form className="flex flex-wrap items-end gap-2" onSubmit={plan}>
            <label className="grid gap-1 text-sm">From zone<select className={input} value={origin} onChange={e => { setOrigin(e.target.value); setRoute(null); }}>
              <option value="">Select zone</option>{data.zones.map(z => <option key={z.id} value={z.id}>{z.name}</option>)}</select></label>
            <label className="grid gap-1 text-sm">Destination<select className={input} value={target} onChange={e => { setTarget(e.target.value); setRoute(null); }}>
              <option value="">Select zone</option>{data.zones.map(z => <option key={z.id} value={z.id}>{z.name}</option>)}</select></label>
            <button className={button} disabled={busy || !routeOptions}>Find route</button>
          </form>
          {route && <p role="status" className="mt-2 text-sm">{route.recommended_reachable
            ? route.recommended_route.join(' → ') + ' · ' + formatDuration(route.recommended_estimated_sec) + (route.is_illustrative ? ' · Baseline / limited traversal history' : '')
            : 'No configured route connects these zones.'}</p>}
          {live && route && <div className="mt-2 text-sm">
            <p><b>E · Route timing evidence</b></p>
            <p>Dijkstra selects the path from segment estimates. Segments with 3 timings use measured history; others use configured times.</p>
            {route.recommended_reachable && <ul className="mt-1 space-y-1">
              {route.edges.filter(edge => route.recommended_route.some((zone, i) => zone === edge.from_name && route.recommended_route[i + 1] === edge.to_name))
                .map(edge => <li key={edge.id}>{edge.from_name} → {edge.to_name} · {formatDuration(edge.estimated_travel_sec)} · {edge.sample_count} timed traversals</li>)}
            </ul>}
            <p className="mt-1">{route.measuredComparison?.medianSavingsSeconds != null
              ? 'Median measured savings: ' + route.measuredComparison.medianSavingsSeconds + ' seconds across ' + route.measuredComparison.pairedTrials + ' paired trials.'
              : 'Realized savings require 3 paired timing trials of the same two routes.'}</p>
            {canAssign && canPairRoute && <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={event => {
              event.preventDefault();
              void write('route-trial', {
                assetId: selected, from: route.from_zone, to: route.to_zone, baselinePath: route.baseline_route,
                recommendedPath: route.recommended_route, baselineSeconds: Number(baselineMeasured), recommendedSeconds: Number(recommendedMeasured)
              },
                'Measured pair recorded. Run Find route again to see the updated comparison.');
            }}>
              <label className="grid gap-1">Baseline measured (s)<input className={input} type="number" min="1" required value={baselineMeasured} onChange={e => setBaselineMeasured(e.target.value)} /></label>
              <label className="grid gap-1">Recommended measured (s)<input className={input} type="number" min="1" required value={recommendedMeasured} onChange={e => setRecommendedMeasured(e.target.value)} /></label>
              <button className={button} disabled={busy || !selected}>Record paired trial</button>
            </form>}
          </div>}
          {target && <div className="mt-3 text-sm"><b>Recommended assignment</b>
            {live && <div className="my-2 flex flex-wrap gap-2">
              <label className="grid gap-1">Required asset type<select className={input} value={assetType} onChange={e => setAssetType(e.target.value)}>
                <option value="">Any type</option>{[...new Set(data.assets.map(asset => asset.asset_type))].sort().map(type => <option key={type}>{type}</option>)}
              </select></label>
              <label className="grid gap-1">Maximum travel (min)<input className={input} type="number" min="1" value={maxWait} onChange={e => setMaxWait(e.target.value)} /></label>
            </div>}
            <p>{recommended ? recommended.name + ' · ' + (recommended.currentZone ?? 'Unknown zone') +
              (recommended.routeSeconds === null ? ' · Travel time unavailable' : ' · ' + formatDuration(recommended.routeSeconds) + ' to destination')
              : live && (assetType || maxWait) ? 'No dispatch-ready cart meets the requested constraints.' : 'No available carts with recent location evidence.'}</p>
            {live && dispatchCandidates.length > 0 && <ol className="mt-2 list-decimal space-y-1 pl-5">
              {dispatchCandidates.map(candidate => <li key={candidate.assetId}>{candidate.name} · dispatch-ready · {formatDuration(candidate.idleSeconds)} idle
                {' · '}{candidate.routeSeconds === null ? 'Route timing unavailable' : formatDuration(candidate.routeSeconds) + ' route estimate'}
                {' · '}{candidate.predictedBusyPercent === null ? 'Utilization history limited' : candidate.predictedBusyPercent + '% forecast busy'}</li>)}
            </ol>}
            {recommended && <button className="mt-1 text-[#0D597C] underline" onClick={() => setCart(recommended.assetId)}>Select recommended cart</button>}
          </div>}
          {canAssign && <div className="mt-3 grid gap-2 text-sm">
            {cart?.task ? <button className={button} disabled={busy} onClick={() => void write('tasks/' + cart.task!.id + '/complete', {}, 'Task completion recorded.')}>Confirm selected cart’s task completed</button> :
              <>
                <fieldset className="flex flex-wrap gap-2"><legend>Permitted intermediate zones</legend>
                  {data.zones.filter(z => String(z.id) !== target).map(z => <label className="flex items-center gap-1" key={z.id}><input type="checkbox" checked={allowed.includes(String(z.id))}
                    onChange={e => setAllowed(list => e.target.checked ? [...list, String(z.id)] : list.filter(id => id !== String(z.id)))} />{z.name}</label>)}
                </fieldset>
                <button className={button} disabled={busy || !selected || !target} onClick={() => void write('tasks',
                  { assetId: selected, target: Number(target), permittedZones: allowed.map(Number) }, 'Cart task assigned.')}>Confirm assignment</button>
              </>}
          </div>}
          {(canConfigure || canAssign) && <details className="mt-4 border-t border-slate-200 pt-2 text-sm">
            <summary className="cursor-pointer font-semibold">Route configuration and measured travel</summary>
            {canConfigure && <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={e => {
              e.preventDefault(); void write('route-edge', { from: Number(origin), to: Number(target), distance: Number(distance), seconds: Number(seconds) }, 'Route segment saved.', 'PUT');
            }}>
              <label className="grid gap-1">Distance (m)<input className={input} type="number" min="0.01" step="0.01" required value={distance} onChange={e => setDistance(e.target.value)} /></label>
              <label className="grid gap-1">Baseline time (s)<input className={input} type="number" min="1" required value={seconds} onChange={e => setSeconds(e.target.value)} /></label>
              <button className={button} disabled={busy || !routeOptions}>Save segment</button>
            </form>}
            {canAssign && <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={e => {
              e.preventDefault(); void write('traversal', { assetId: selected, from: Number(origin), to: Number(target), seconds: Number(measured) }, 'Observed traversal recorded.');
            }}>
              <label className="grid gap-1">Observed travel time (s)<input className={input} type="number" min="1" required value={measured} onChange={e => setMeasured(e.target.value)} /></label>
              <button className={button} disabled={busy || !routeOptions || !selected}>Record traversal</button>
            </form>}
          </details>}
        </section>
      </div>
      <section className={panel} aria-labelledby="zone-forecasts">
        <h2 id="zone-forecasts" className="mb-2 font-bold">Congestion and workflow bottlenecks</h2>
        {live && <p className="mb-2 text-sm text-slate-600">Experimental forecasts at five and ten minutes.</p>}
        <div className="overflow-auto"><table className="w-full border-collapse text-left text-sm">
          <thead><tr>{['Zone', 'Carts now', '5 min', '10 min', 'Congestion risk', 'Bottleneck', ...(live ? ['Contributing assets'] : [])].map(label => <th scope="col" key={label} className="border-b p-2">{label}</th>)}</tr></thead>
          <tbody>{data.congestion.map(row => <tr key={row.id} className="border-b border-slate-100">
            <th scope="row" className="p-2">{row.name}</th><td className="p-2">{row.snapshot?.occupancy_count ?? '—'}</td>
            <td className="p-2">{row.snapshot?.forecast_5m_count ?? '—'}</td><td className="p-2">{row.snapshot?.forecast_10m_count ?? '—'}</td>
            <td className="p-2">{row.snapshot?.congestion_risk ?? 'No recent forecast'}</td>
            <td className="p-2">{row.bottleneck === null ? 'Insufficient evidence' : row.bottleneck ? 'Queue projected to build' : 'No buildup detected'}</td>
            {live && <td className="p-2">{row.snapshot ? row.contributingAssets.join(', ') || 'None' : '—'}</td>}
          </tr>)}</tbody></table></div>
        {live && <details className="mt-3 border-t border-slate-200 pt-2 text-sm">
          <summary className="cursor-pointer font-semibold">C · Dwell, contributing movements and physical counts</summary>
          {data.congestion.map(zone => zone.liveEvidence && <div key={zone.id} className="mt-2">
            <b>{zone.name}</b>
            <p>{zone.liveEvidence.dwellSamples
              ? zone.liveEvidence.dwellSamples + ' measured dwells · median ' + formatDuration(zone.liveEvidence.medianDwell) + ' · P90 ' + formatDuration(zone.liveEvidence.p90Dwell)
              : 'No qualifying historical dwell samples.'}</p>
            <p>{zone.liveEvidence.movements.length ? zone.liveEvidence.movements.map(move => move.asset_id + ' ' + move.from_name + ' → ' + move.to_name).join('; ')
              : 'No qualifying movements in the last 10 minutes.'}</p>
            <p>{zone.liveEvidence.lastCountCheck ? zone.liveEvidence.countChecks + ' independent checks · last physical count ' +
              zone.liveEvidence.lastCountCheck.observed_count + ' vs sensor ' + zone.liveEvidence.lastCountCheck.sensor_count : 'No independent floor count recorded.'}</p>
          </div>)}
          {canAssign && <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={e => {
            e.preventDefault(); void write('zone-count', { zoneId: Number(target), actualCount: Number(physicalCount) }, 'Independent floor count recorded.');
          }}>
            <label className="grid gap-1">Observed count in selected destination<input className={input} type="number" min="0" required value={physicalCount} onChange={e => setPhysicalCount(e.target.value)} /></label>
            <button className={button} disabled={busy || !target}>Compare physical count</button>
          </form>}
        </details>}
      </section>
    </>}
  </div>;
}

function Metric({ name, value }: { name: string; value: string }) {
  return <div className="rounded-lg bg-slate-50 p-2"><dt className="font-semibold">{name}</dt><dd className="mt-0.5 text-slate-700">{value}</dd></div>;
}
