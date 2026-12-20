/**
 * Off-route detection and in-app rerouting.
 *
 * The hard part of "losing the route" is not deciding you are off it, it is
 * not re-routing the driver on every bad GPS reading. A car in a city street
 * canyon will read 30-50 m off the line constantly. So:
 *
 *   - off-route is confirmed only when the deviation exceeds a distance that
 *     scales with speed (at motorway speed you can be 40 m off and perfectly
 *     on course, because GPS error and road width both scale with speed)
 *   - confirmation is sticky for several seconds, so a single bad fix cannot
 *     trigger a reroute
 *   - during rerouting the app keeps the *existing* route and guidance active;
 *     the driver is never left without directions
 */

import {
  bearing, cumulativeDistances, haversine, pointAtDistance, shortestAngleDelta,
  snapToPolyline, type LatLng,
} from '../geo';

/**
 * Deviation (metres) beyond which we consider the driver off route.
 *
 * `accuracyM` (the fix's own horizontal accuracy radius) is added on top of
 * the speed term: a fix that only claims ±80 m cannot convict a driver of
 * being 60 m off the line. Capped at 200 m in total so a hopeless fix does
 * not widen the band without limit.
 */
export function offRouteThreshold(speed: number, accuracyM = 0): number {
  // 25 m when stationary, +2 m per m/s, capped at 90 m.
  //
  // The cap is reached at **32.5 m/s (117 km/h)**, not at 30 m/s: at 108 km/h this
  // returns 85 m. The old comment paired "30 m/s (108 km/h)" with "~90 m" and the "~"
  // hid a 5 m gap in a number a reader would use to reason about motorway tolerance —
  // a fix 87 m off the line at 108 km/h trips `suspect` while the prose called that
  // comfortably on course.
  const acc = Number.isFinite(accuracyM) && accuracyM > 0 ? accuracyM : 0;
  return Math.min(200, 25 + Math.min(65, speed * 2) + acc);
}

/** Consecutive in-tolerance fixes required to clear a suspicion (hysteresis). */
export const CLEAR_CONSECUTIVE_FIXES = 2;

/**
 * How long a deviation must persist before we act.
 *
 * Exported because the confirmation window is part of the contract between the
 * detector and whatever acts on it: a caller that wants to reason about when a
 * reroute will be *allowed* has to be able to read the window rather than
 * rediscover it as a magic number.
 */
export const CONFIRM_WINDOW_MS = 6000;

export type OffRouteState = 'on-route' | 'suspect' | 'off-route';

export interface OffRouteTracker {
  state: OffRouteState;
  /** Metres from the route line. */
  distance: number;
  /** Index of the closest point on the route. */
  snappedIndex: number;
  /** Suggested new start point: the projected position, not the raw fix. */
  correction: LatLng;
  since: number | null;
  /**
   * Consecutive in-tolerance fixes seen while suspect/off-route.
   *
   * Hysteresis: one good fix between bad ones used to clear `since` instantly,
   * so a car oscillating across the threshold boundary never confirmed, and a
   * single good fix could also erase a genuinely confirmed deviation. The
   * suspicion now decays — it takes `CLEAR_CONSECUTIVE_FIXES` good fixes in a
   * row, and the state stays `suspect` (with `since` kept) meanwhile.
   * Optional so trackers built before this field existed still typecheck.
   */
  inside?: number;
}

export function createTracker(): OffRouteTracker {
  return { state: 'on-route', distance: 0, snappedIndex: 0, correction: [0, 0], since: null, inside: 0 };
}

/**
 * Advance the tracker with a new fix.
 *
 * @param route current route geometry; an empty route disables detection
 */
export function updateTracker(
  t: OffRouteTracker,
  route: LatLng[],
  fix: LatLng,
  speed: number,
  now: number,
  /** The fix's horizontal accuracy radius in metres (widens the band). */
  accuracyM = 0,
  /**
   * The fix's heading in degrees, when the receiver has one. `null`/absent
   * means unknown and never counts against the driver. When present *and*
   * the car is actually moving, a heading more than 135° off the snapped
   * segment's bearing is treated like an out-of-tolerance deviation: the
   * classic wrong-carriageway / wrong-way-on-a-one-way case, where the fix
   * sits obediently on the line but the car is travelling against it.
   */
  heading?: number | null,
): OffRouteTracker {
  if (route.length < 2) return { ...t, state: 'on-route', distance: 0, since: null, inside: 0 };

  const snap = snapToPolyline(fix, route);
  const threshold = offRouteThreshold(speed, accuracyM);

  const segBearing = route[snap.index + 1] !== undefined
    ? bearing(route[snap.index], route[snap.index + 1])
    : null;
  const wrongWay = heading !== null && heading !== undefined
    && Number.isFinite(heading)
    && segBearing !== null
    && speed >= 1
    && Math.abs(shortestAngleDelta(segBearing, heading)) > 135;

  if (snap.dist > threshold || wrongWay) {
    if (t.state === 'on-route') {
      return { ...t, state: 'suspect', distance: snap.dist, snappedIndex: snap.index, correction: snap.point, since: now, inside: 0 };
    }
    const since = t.since !== null ? t.since : now;
    const held = now - since >= CONFIRM_WINDOW_MS;
    return {
      ...t,
      state: held ? 'off-route' : 'suspect',
      distance: snap.dist,
      snappedIndex: snap.index,
      correction: snap.point,
      since,
      inside: 0,
    };
  }

  // Back within tolerance. From a clean state that is just on-route; from a
  // suspicion it only *decays*: `CLEAR_CONSECUTIVE_FIXES` good fixes in a row
  // are required, the state stays suspect meanwhile, and `since` is kept so a
  // relapse resumes the confirmation window instead of restarting it.
  if (t.state === 'on-route') {
    return { ...t, state: 'on-route', distance: snap.dist, snappedIndex: snap.index, correction: snap.point, since: null, inside: 0 };
  }
  const inside = (t.inside ?? 0) + 1;
  if (inside >= CLEAR_CONSECUTIVE_FIXES) {
    return { ...t, state: 'on-route', distance: snap.dist, snappedIndex: snap.index, correction: snap.point, since: null, inside: 0 };
  }
  return {
    ...t,
    state: 'suspect',
    distance: snap.dist,
    snappedIndex: snap.index,
    correction: snap.point,
    since: t.since,
    inside,
  };
}

/**
 * Progress along the route, 0..1, in **metres** to the snapped vertex.
 *
 * Was a vertex-*index* fraction, which made progress depend on how finely the
 * geometry was tessellated. The metres fraction for a known along-distance
 * lives in `nav/progress.ts` (`fractionAlong`); this keeps the snapped-index
 * call shape for existing callers/tests, measured the same way.
 */
export function progressAlong(route: LatLng[], snappedIndex: number): number {
  if (route.length < 2) return 0;
  const total = cumulativeDistances(route);
  const idx = Math.max(0, Math.min(route.length - 1, Math.floor(snappedIndex)));
  const whole = total[total.length - 1] ?? 0;
  if (whole <= 0) return 0;
  return Math.max(0, Math.min(1, (total[idx] ?? 0) / whole));
}

/**
 * Reroute from a point near the route rather than the raw fix.
 *
 * Using the snapped projection avoids snapping the new start to the far side of
 * an overpass, which is the classic cause of "rerouted me backwards".
 */
export function rerouteOrigin(track: OffRouteTracker, route: LatLng[]): LatLng {
  if (route.length < 2) return track.correction ?? route[0] ?? [0, 0];
  // A fixed 40 m ahead of the projected position, measured in metres along
  // the line. The old "+3 vertices" was 3 m on dense geometry and 300 m on
  // sparse geometry — the same code meaning two different things.
  const cum = cumulativeDistances(route);
  const idx = Math.max(0, Math.min(route.length - 2, track.snappedIndex));
  const alongCorrection = (cum[idx] ?? 0) + haversine(route[idx], track.correction ?? route[idx]);
  return pointAtDistance(route, alongCorrection + 40);
}

/** Distance from the route ahead of the driver, for "rejoin in X m" messaging. */
export function distanceToRouteAhead(route: LatLng[], index: number): number {
  let d = 0;
  for (let i = index; i < route.length - 1; i++) {
    d += haversine(route[i], route[i + 1]);
    if (d > 500) break;
  }
  return d;
}
