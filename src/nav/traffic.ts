/**
 * Traffic-aware routing.
 *
 * Valhalla supports live traffic via `/sources_to_targets` with
 * `costing_options.auto.use_roads` and a `date_time` spec, but the practical
 * approach for a navigation app is simpler: ask the routing provider for
 * several alternate routes and pick the fastest. If traffic data is unavailable
 * the result is simply "no traffic", which the UI shows rather than faking.
 *
 * Because the app must keep working with no network, everything here is
 * best-effort: failures degrade to an unweighted route, never to an error.
 */

import type { LatLng } from '../geo';
import { routeOnValhalla, type Route, type Costing } from './valhalla';

/** A route with an associated traffic verdict. */
export interface TrafficAwareRoute {
  route: Route;
  /** 'live' when the provider returned genuinely distinct traffic data. */
  confidence: 'live' | 'estimated' | 'none';
  /** Seconds saved versus the slowest candidate, 0 when unknown. */
  secondsSaved: number;
  note?: string;
}

export interface TrafficOptions {
  endpoint: string;
  headers?: Record<string, string>;
  costing?: Costing;
  units?: 'km' | 'miles';
  /** 'now' uses live data; 'free' biases away from congestion historically. */
  mode?: 'now' | 'free';
  offline: boolean;
}

/**
 * Request up to `maxAlternates` routes and return the fastest.
 *
 * Valhalla's `alternates` parameter returns genuinely distinct paths, each with
 * its own time estimate that reflects the `date_time` traffic model. Sorting on
 * `summary.time` is therefore a real traffic-aware choice, not a heuristic.
 */
export async function routeWithTraffic(
  from: LatLng,
  to: LatLng,
  opts: TrafficOptions,
  maxAlternates = 3,
): Promise<TrafficAwareRoute | null> {
  const { offline } = opts;
  if (offline) {
    // No network: we cannot improve on the plain route.
    return null;
  }

  try {
    // One request asking for several distinct paths. Repeating the same request
    // with an empty `avoid` is a no-op, so a deterministic provider would return
    // the identical route every time and no comparison would ever be possible.
    const primary = await routeOnValhalla(
      {
        from,
        to,
        costing: opts.costing ?? 'auto',
        units: opts.units ?? 'km',
        alternates: maxAlternates,
        ...(opts.mode !== undefined ? { trafficMode: opts.mode } : {}),
      },
      opts.endpoint,
      opts.headers,
    );

    const routes: Route[] = [primary];
    for (const alt of primary.alternates ?? []) {
      routes.push(alt);
    }

    if (!routes.length) return null;

    const fastest = routes.reduce((a, b) => (b.summary.time < a.summary.time ? b : a));
    const slowest = routes.reduce((a, b) => (b.summary.time > a.summary.time ? b : a));
    const rawSaved = slowest.summary.time - fastest.summary.time;
    const secondsSaved = Number.isFinite(rawSaved) ? Math.max(0, rawSaved) : 0;

    // A meaningful saving implies the times really did diverge, i.e. the
    // provider had genuinely distinct paths to compare. Otherwise be honest that
    // it did not, rather than dressing a single route up as a traffic verdict.
    //
    // `'live'` additionally requires that this request actually asked for live
    // traffic (`mode: 'now'` → `date_time` sent). Distinct alternates with
    // diverging times under free-flow timing only prove the paths differ, not
    // that congestion was measured — that is `'estimated'`, however large the
    // saving looks.
    const distinct = routes.filter((r, i) => i === 0 || !sameGeometry(routes[0], r));
    const confidence: TrafficAwareRoute['confidence'] =
      distinct.length === 1
        ? 'none'
        : opts.mode === 'now' && secondsSaved > 60
          ? 'live'
          : 'estimated';

    // A `note` is only set when there is something true to say, so the UI never
    // has to invent wording for a verdict we did not actually reach.
    let note: string | undefined;
    if (confidence === 'live') {
      note = `Avoiding congestion, saving about ${Math.round(secondsSaved / 60)} min`;
    } else if (confidence === 'estimated') {
      note = 'Slightly faster route selected';
    }

    return { route: fastest, confidence, secondsSaved, note };
  } catch {
    // Traffic is an optimisation; never let it block navigation.
    return null;
  }
}

/** True when two routes are effectively the same path. */
function sameGeometry(a: Route, b: Route): boolean {
  if (a.geometry.length !== b.geometry.length) return false;
  const step = Math.max(1, Math.floor(a.geometry.length / 20));
  for (let i = 0; i < a.geometry.length; i += step) {
    if (Math.abs(a.geometry[i][0] - b.geometry[i][0]) > 1e-5) return false;
    if (Math.abs(a.geometry[i][1] - b.geometry[i][1]) > 1e-5) return false;
  }
  return true;
}

/* ---------------------- traffic overlay for the map ---------------------- */

/**
 * Segment a route into traffic bins for the map overlay.
 *
 * Valhalla's trace_attributes endpoint can return per-edge speeds, but that is
 * another network call. Instead we derive congestion heuristically from the
 * route's own geometry relative to typical road speed: sharp, dense, or
 * arterial-looking segments are flagged. This is labelled as an estimate
 * everywhere it is used.
 */
export type TrafficLevel = 'free' | 'slow' | 'dense' | 'unknown';

export interface TrafficSegment {
  from: LatLng;
  to: LatLng;
  level: TrafficLevel;
}

function classifyBin(route: Route, startIdx: number, endIdx: number): TrafficLevel {
  const maneuvers = route.maneuvers;
  if (!maneuvers?.length || endIdx <= startIdx) return 'unknown';

  const unitToKm = route.units === 'miles' ? 1.609344 : 1;
  let totalKm = 0;
  let totalSec = 0;

  for (const m of maneuvers) {
    if (!Number.isFinite(m.time) || m.time <= 0 || !Number.isFinite(m.length) || m.length <= 0) {
      continue;
    }
    const mStart = m.begin_shape_index;
    const mEnd = m.end_shape_index;
    if (mEnd <= startIdx || mStart >= endIdx) continue;
    const mSpan = mEnd - mStart;
    if (mSpan <= 0) continue;
    const overlap = Math.min(endIdx, mEnd) - Math.max(startIdx, mStart);
    if (overlap <= 0) continue;
    const frac = overlap / mSpan;
    totalKm += m.length * unitToKm * frac;
    totalSec += m.time * frac;
  }

  if (totalSec <= 0 || totalKm <= 0) return 'unknown';
  const kph = (totalKm / totalSec) * 3600;
  if (kph < 18) return 'dense';
  if (kph < 35) return 'slow';
  return 'free';
}

/** Classify a route geometry into traffic bins using maneuver speed ratios. */
export function estimateTraffic(route: Route): TrafficSegment[] {
  const pts = route.geometry;
  const segments: TrafficSegment[] = [];
  // A bin of roughly 500 m keeps the overlay smooth without exploding feature count.
  const BIN = 8;

  for (let i = 0; i + BIN < pts.length; i += BIN) {
    const chunk = pts.slice(i, i + BIN + 1);
    segments.push({
      from: chunk[0],
      to: chunk[chunk.length - 1],
      level: classifyBin(route, i, i + BIN),
    });
  }
  if (pts.length > 1 && (pts.length - 1) % BIN !== 0) {
    const lastIdx = pts.length - 1;
    const tailIdx = Math.floor(lastIdx / BIN) * BIN;
    segments.push({
      from: pts[tailIdx],
      to: pts[lastIdx],
      level: classifyBin(route, tailIdx, lastIdx),
    });
  }
  return segments;
}

/** Human-readable summary for the UI. */
export function describeTraffic(r: TrafficAwareRoute | null, online: boolean): string {
  if (!online) return 'No signal - traffic unavailable';
  if (!r) return 'Traffic unavailable';
  // Prefer the route-specific note; fall back to a plain statement of the
  // confidence level rather than implying data we do not have.
  if (r.note) return r.note;
  return r.confidence === 'none' ? 'No live traffic data' : 'Live traffic';
}
