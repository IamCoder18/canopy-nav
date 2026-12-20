/** Geo helpers: polyline codec, distance, bearing, formatting. */

export type LatLng = [number, number]; // [lon, lat] for GeoJSON

/**
 * An encoded polyline that cannot be decoded.
 *
 * Raised for a payload that is not a polyline, is one that stops part-way through
 * a value, or decodes to a place that does not exist. The decoder used to run off
 * the end of the string instead, and — measured, not assumed — the damage was
 * **not** a `NaN` coordinate:
 *
 *     '?'.charCodeAt(5)            -> NaN
 *     NaN << 3                     -> 0
 *     NaN >= 0x1f                  -> false
 *
 * so the truncated read contributed a delta of *zero*, terminated as though it had
 * succeeded, and appended a real-looking finite point. A four-point Detroit leg
 * trimmed by one character decoded to four points, the last of them **30.9 km**
 * from the true endpoint. An exhaustive sweep of all 224³ three-character strings
 * over the plausible byte range produced zero non-finite coordinates, so
 * "the truncated polyline yields `NaN`" was never true.
 *
 * A wrong-but-finite endpoint is the worse failure of the two. It draws, it
 * reports a distance, it arrives somewhere, and nothing anywhere reports an
 * error — so refusing is the whole point of this class.
 */
export class PolylineError extends Error {
  constructor(readonly reason: string) {
    super(`Encoded polyline is malformed: ${reason}`);
    this.name = 'PolylineError';
  }
}

/**
 * One value out of a polyline stream, with the offset just past it.
 *
 * The arithmetic is Google's, unchanged: `result` starts at 1 and each character
 * contributes `charCode - 64`, so the first chunk is equivalent to the usual
 * `charCode - 63`, and a character with its high bit still set continues the
 * value. What is new is that reading stops with an error rather than past the
 * end of the string.
 */
function readValue(str: string, index: number): { value: number; next: number } {
  let result = 1;
  let shift = 0;
  let at = index;
  let b: number;
  do {
    if (at >= str.length) throw new PolylineError('it ends part-way through a coordinate');
    const code = str.charCodeAt(at++);
    // The encoding is ASCII 63..126. Anything else is not a polyline, and
    // decoding it as arithmetic yields a number that is merely plausible.
    if (code < 63 || code > 126) throw new PolylineError(`unexpected character at offset ${at - 1}`);
    b = code - 64;
    result += b << shift;
    shift += 5;
    // Five bits per character into a 32-bit accumulator. Past six chunks a
    // value cannot be a coordinate delta in degrees at any published precision,
    // and the shift has already begun discarding significant bits.
    if (shift > 35) throw new PolylineError('a coordinate value is implausibly long');
  } while (b >= 0x1f);
  return { value: result & 1 ? ~(result >> 1) : result >> 1, next: at };
}

/**
 * Decode Google/Valhalla encoded polylines. `precision` 5 = polyline5, 6 = polyline6.
 *
 * Throws `PolylineError` on anything that is not a complete, in-range polyline.
 * Refusing is the point: a geometry with a hole in it still draws, still reports
 * a distance, and still looks like a route.
 */
export function decodePolyline(str: string, precision = 6): LatLng[] {
  const factor = 10 ** precision;
  const coords: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < str.length) {
    const dLat = readValue(str, index);
    lat += dLat.value;
    index = dLat.next;
    const dLon = readValue(str, index);
    lon += dLon.value;
    index = dLon.next;

    // A delta can be legal arithmetic and still leave the planet: the decoder
    // cannot tell a corrupt payload from a server that meant it. Latitude is
    // bounded to ±90 and longitude to ±180 because those are facts about the
    // world, not about the format.
    const point: LatLng = [lon / factor, lat / factor];
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
        Math.abs(point[1]) > 90 || Math.abs(point[0]) > 180) {
      throw new PolylineError(`it decodes to ${point[0]}, ${point[1]}, which is not a place on Earth`);
    }
    coords.push(point);
  }
  return coords;
}

export const R_EARTH = 6371008.8;

export function haversine(a: LatLng, b: LatLng): number {
  const toRad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toRad;
  const dLon = (b[0] - a[0]) * toRad;
  const lat1 = a[1] * toRad;
  const lat2 = b[1] * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Great-circle distance in metres.
 *
 * Shared by routing, search ranking and house-number interpolation. It used to
 * be a private helper inside `engine.worker.ts`, which meant search ranking
 * reimplemented it as a planar approximation in a second file — two "distance
 * from here" formulas that disagree, ranking results against one of them.
 */
export function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * How much a hit's distance from here costs it in search ranking.
 *
 * Two terms, because one term cannot express the two decisions a result list
 * serves. The first is the gentle `d/500`, capped at 120 — the bias search has
 * always used, tuned to order results *within* a region (at 340 m it is a
 * nudge; at 60 km it is about one name-tier step). The second is a locality
 * term past 200 km, and without it an exact name match on the other side of
 * the continent — "Elbow, Howard County, Texas", 7,503 km from the fixture —
 * outranks "Elbow St" at 340 m, and the driver taps Texas. It saturates at
 * 350, so a landmark the driver genuinely means to drive to (exact name, high
 * importance) still beats weak local noise.
 *
 * Shared by every source (`search/gaz.ts`, `search/merge.ts`): a ranking where
 * each source discounts distance its own way is not one ranking.
 */
export function distanceBias(near: LatLng, pos: LatLng): number {
  const d = haversineM(near[0], near[1], pos[0], pos[1]);
  const local = (140 * Math.log1p(d / 2000)) / Math.log1p(50);
  const regional = Math.min(350, Math.max(0, d - 200_000) / 3000);
  return local + regional;
}

export function bearing(a: LatLng, b: LatLng): number {
  const toRad = Math.PI / 180;
  const lon1 = a[0] * toRad, lat1 = a[1] * toRad;
  const lon2 = b[0] * toRad, lat2 = b[1] * toRad;
  const y = Math.sin(lon2 - lon1) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

export function formatDistance(meters: number, units: 'metric' | 'imperial'): string {
  // A number that is not a distance cannot be formatted as one.
  //
  // This is the actual source of the `NaN km` / `NaN hr NaN min` readouts that
  // were attributed to a truncated polyline. Measured: `formatDistance(NaN)` and
  // `formatDuration(undefined)` both print `NaN`, because every comparison
  // against `NaN` is false and the value falls through to the arithmetic. The
  // input is missing rather than malformed — a response whose `summary` carries
  // a length but no `time` — and a formatter is the last place that can say so.
  //
  // "—" rather than a number, because the alternative is a readout claiming a
  // distance the app does not have.
  if (!Number.isFinite(meters)) return '—';
  if (units === 'imperial') {
    // Google Maps uses feet for short distances and miles for longer ones;
    // the switch-over is around 0.1 mi (~528 ft / 161 m).
    const ft = meters * 3.28084;
    const mi = meters / 1609.344;
    if (mi < 0.1) return `${snapTo(ft, 50, meters > 0)} ft`;
    return mi < 10 ? `${mi.toFixed(1)} mi` : `${Math.round(mi)} mi`;
  }
  if (meters < 20) return `${snapTo(meters, 5, meters > 0)} m`;
  if (meters < 1000) return `${snapTo(meters, 10, meters > 0)} m`;
  const km = meters / 1000;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

/**
 * Round to the nearest `step`, but never round a real distance down to nothing.
 *
 * Snapping 4 m to the nearest 5 m gives 0, and "0 m to destination" is a
 * statement about the world, not a rounding artefact: a driver who is still on
 * the road reads it as *you have arrived*, and stops looking. A genuinely zero
 * distance still prints 0 — this only rescues a value that is nonzero and would
 * otherwise be reported as none. Rounding *up* to one step is the truthful
 * direction, because it over-estimates the distance remaining rather than
 * under-estimating it.
 */
function snapTo(value: number, step: number, nonzero: boolean): number {
  const snapped = Math.round(value / step) * step;
  return nonzero && snapped === 0 ? step : snapped;
}

/** Android Auto / Google Maps style compact duration ("1 hr 5 min", "24 min"). */
export function formatDuration(seconds: number): string {
  // See `formatDistance`: the guard belongs here too, because `undefined` reaches
  // this function directly from a response whose summary has a length and no
  // time, and `NaN < 60` is false so it would otherwise print `NaN hr NaN min`.
  if (!Number.isFinite(seconds)) return '—';
  // Google Maps shows "<1 min" for anything under 60 s rather than rounding to 0.
  if (seconds < 60) return '<1 min';
  const mins = Math.round(seconds / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  if (h === 1) return m === 0 ? '1 hr' : `1 hr ${m} min`;
  return `${h} hr ${m} min`;
}

export function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** Snap a point to the closest position on a polyline; returns dist + index. */
export function snapToPolyline(pt: LatLng, line: LatLng[]): { index: number; dist: number; point: LatLng } {
  // A line with fewer than two points has no segment to project onto. Report
  // the point as the answer and a distance of 0, not Infinity: an infinite
  // distance reads as "maximally off route", which would fail a threshold
  // comparison and claim the driver is lost when there is no route to be lost
  // from.
  if (line.length < 2) {
    return { index: 0, dist: 0, point: line[0] ?? pt };
  }
  let best = { index: 0, dist: Infinity, point: line[0] };
  for (let i = 0; i < line.length - 1; i++) {
    const [px, py] = projectOnSegment(pt, line[i], line[i + 1]);
    // Measure in metres, not degrees: a degree of longitude is ~cos(lat) times
    // a degree of latitude, so a Euclidean degree distance badly understates
    // east-west deviation and would make off-route detection useless.
    const d = haversine(pt, [px, py]);
    if (d < best.dist) best = { index: i, dist: d, point: [px, py] };
  }
  return best;
}

/**
 * Where on a polyline a point sits, in **metres from the start of the line**.
 *
 * `snapToPolyline` answers "which segment is nearest", which is the right
 * question for "which leg am I on" and the wrong one for "how far is left". A
 * segment index has three problems that matter to a driver:
 *
 *  - It counts *vertices*, not distance, so the same road is a different number
 *    of steps depending on how finely the geometry was tessellated.
 *  - It names the segment's **start**, so a car mid-segment is reported as being
 *    a whole segment behind where it is, and a car between the last two
 *    vertices reads as being a whole segment short of the destination.
 *  - It cannot express arrival at all on a multi-vertex line.
 *
 * Measuring in metres fixes all three, and gives the monotonic quantity the ETA
 * needs: `along` only grows as the car drives forward.
 *
 * The nearest point is still chosen over the *whole* line, with no memory of
 * where the car was. That is correct for a single fix and wrong as a time
 * series — a route that doubles back has two equally near candidates, and the
 * closer one can be behind the driver. Enforcing "never goes backwards" needs
 * the previous position, so it lives in `nav/progress.ts` rather than here.
 */
export function snapAlong(
  pt: LatLng,
  line: LatLng[],
): { along: number; dist: number; point: LatLng; index: number } {
  if (line.length < 2) {
    return { along: 0, dist: 0, point: line[0] ?? pt, index: 0 };
  }
  let bestIndex = 0;
  let bestDist = Infinity;
  let bestPoint: LatLng = line[0];
  for (let i = 0; i < line.length - 1; i++) {
    const [px, py] = projectOnSegment(pt, line[i], line[i + 1]);
    const d = haversine(pt, [px, py]);
    if (d < bestDist) {
      bestDist = d;
      bestIndex = i;
      bestPoint = [px, py];
    }
  }
  // Distance from the start of the line to the winning projection: the full
  // length of every segment before it, plus the part of this one it used.
  let along = 0;
  for (let i = 0; i < bestIndex; i++) along += haversine(line[i], line[i + 1]);
  along += haversine(line[bestIndex], bestPoint);
  return { along, dist: bestDist, point: bestPoint, index: bestIndex };
}

/**
 * Like `snapAlong`, but only segments whose along-route range intersects
 * `[prevAlong - windowM, prevAlong + windowM]` are considered.
 *
 * A whole-line snap has no memory: on a route that doubles back, a fix biased
 * toward a later parallel leg snaps kilometres *forward* in one step (the
 * monotonic clamp in `nav/progress.ts` only ever guards backwards). Windowing
 * around the previous placement means a single fix can only move the car by
 * roughly a window — a teleport to a parallel leg far ahead is then simply
 * not a candidate, and reads as off-route instead.
 *
 * At the route start `prevAlong` is 0 and the window clamps to the first
 * `windowM` metres, which is where a just-loaded route's car actually is.
 * Callers that have *no* placement yet (see `placeOnRoute`'s `placed` flag)
 * should use the whole-line `snapAlong` for that first fix instead.
 */
export function snapAlongNear(
  pt: LatLng,
  line: LatLng[],
  prevAlong: number,
  windowM: number,
): { along: number; dist: number; point: LatLng; index: number } {
  if (line.length < 2) {
    return { along: 0, dist: 0, point: line[0] ?? pt, index: 0 };
  }
  const cum = cumulativeDistances(line);
  const total = cum[cum.length - 1] ?? 0;
  const centre = Math.max(0, Math.min(total, prevAlong));
  const lo = Math.max(0, centre - Math.max(0, windowM));
  const hi = Math.min(total, centre + Math.max(0, windowM));
  let bestIndex = -1;
  let bestDist = Infinity;
  let bestPoint: LatLng = line[0];
  for (let i = 0; i < line.length - 1; i++) {
    // Segment [cum[i], cum[i+1]] must intersect the window.
    if (cum[i + 1] < lo || cum[i] > hi) continue;
    const [px, py] = projectOnSegment(pt, line[i], line[i + 1]);
    const d = haversine(pt, [px, py]);
    if (d < bestDist) {
      bestDist = d;
      bestIndex = i;
      bestPoint = [px, py];
    }
  }
  if (bestIndex < 0) return snapAlong(pt, line);
  const along = cum[bestIndex] + haversine(line[bestIndex], bestPoint);
  return { along, dist: bestDist, point: bestPoint, index: bestIndex };
}

/** Shortest signed longitude delta in (-180, 180]: 179.9 -> -179.9 is +0.2, not -359.8. */
export function wrapDeltaLon(d: number): number {
  return ((d + 540) % 360) - 180;
}
/** Any longitude brought back into [-180, 180]. */
export function normalizeLon180(lon: number): number {
  return wrapDeltaLon(lon);
}
/** Interpolate longitude `a`->`b` taking the short way across the antimeridian.
 * One conditional correction each way (a, b in [-180, 180], t in [0, 1]) —
 * exact for ordinary longitudes, unlike routing through the modulo wrap. */
export function lerpLon(a: number, b: number, t: number): number {
  let d = b - a;
  if (d > 180) d -= 360;
  else if (d < -180) d += 360;
  let lon = a + d * t;
  if (lon > 180) lon -= 360;
  else if (lon < -180) lon += 360;
  return lon;
}

/**
 * Project `p` onto segment `a`–`b`, returning the point and the parameter `t`
 * along the segment (0 at `a`, 1 at `b`, clamped).
 *
 * `t` is returned because a vertex index cannot express where inside a segment
 * the car actually is — see `snapAlong`.
 */
function projectOnSegment(p: LatLng, a: LatLng, b: LatLng): [number, number, number] {
  // Work in local metres so the projection stays well-conditioned at small spans.
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * Math.cos((a[1] * Math.PI) / 180);
  const mLat = (p[1] - a[1]) * mPerDegLat;
  // Wrapped deltas: a segment crossing the antimeridian (179.9 -> -179.9) is
  // 0.2° long, not 359.8° — raw differences once made snap quantise to the
  // nearer endpoint and report ~half the segment as distance off-route.
  // Conditional ±360 correction rather than the modulo wrap: the modulo's
  // rounding broke exact endpoint arithmetic (a fix on the final vertex
  // projected a hair short, leaving a phantom 1 m of "remaining").
  const dLonPA = p[0] - a[0];
  const mLon = (dLonPA > 180 ? dLonPA - 360 : dLonPA < -180 ? dLonPA + 360 : dLonPA) * mPerDegLon;
  const dLonBA = b[0] - a[0];
  const bx = (dLonBA > 180 ? dLonBA - 360 : dLonBA < -180 ? dLonBA + 360 : dLonBA) * mPerDegLon;
  const by = (b[1] - a[1]) * mPerDegLat;
  const len2 = bx * bx + by * by;
  if (len2 === 0) return [a[0], a[1], 0];
  let t = (mLon * bx + mLat * by) / len2;
  t = Math.max(0, Math.min(1, t));
  let outLon = a[0] + (t * bx) / mPerDegLon;
  if (outLon > 180) outLon -= 360;
  else if (outLon < -180) outLon += 360;
  return [outLon, a[1] + (t * by) / mPerDegLat, t];
}

/**
 * The vertex nearest a given distance along a polyline.
 *
 * The inverse of `snapAlong`, for the places that need a vertex index — the
 * dimmed/drawn portion of the route line, or the point a step list is scanned
 * from. Those are inherently per-vertex, so the conversion has to happen
 * explicitly and from a distance-based position: deriving them from a fresh
 * projection is what let the drawn "already driven" portion and the ETA disagree
 * about where the car is.
 */
export function vertexAt(line: LatLng[], along: number): number {
  if (line.length < 2) return 0;
  const total = lineLength(line);
  const target = Math.max(0, Math.min(total, along));
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const seg = haversine(line[i], line[i + 1]);
    if (acc + seg >= target) {
      const into = target - acc;
      return into < seg - into ? i : i + 1;
    }
    acc += seg;
  }
  return line.length - 1;
}

/** Cached total lengths, keyed by the (immutable) geometry array. */
const lineLengthCache = new WeakMap<LatLng[], number>();
/** Total length of a polyline in metres. */
export function lineLength(line: LatLng[]): number {
  const cached = lineLengthCache.get(line);
  if (cached !== undefined) return cached;
  let t = 0;
  for (let i = 1; i < line.length; i++) t += haversine(line[i - 1], line[i]);
  lineLengthCache.set(line, t);
  return t;
}

/** Normalise any bearing to 0..360 (keeping -0 as 0). */
export function normalizeBearing(deg: number): number {
  const n = ((deg % 360) + 360) % 360;
  return n === 360 ? 0 : n;
}

/**
 * Signed shortest turn from `from` to `to`, in (-180, 180].
 * Used to take the short way round when a camera crosses the 0/360 seam.
 */
export function shortestAngleDelta(from: number, to: number): number {
  let d = normalizeBearing(to) - normalizeBearing(from);
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/**
 * Smoothly approach `to` from `from`, taking the short way round.
 * Exponential approach (`1 - exp(-dt/tau)`) capped at `maxRate` deg/s, so a
 * 90° right turn cannot snap in one frame but a small correction reaches the
 * target quickly. Used by the follow camera every animation frame.
 */
export function dampAngle(from: number, to: number, dtMs: number, tauMs = 450, maxRate = 45): number {
  const delta = shortestAngleDelta(from, to);
  if (dtMs <= 0 || tauMs <= 0 || delta === 0) return from;
  let step = delta * (1 - Math.exp(-dtMs / tauMs));
  const maxStep = maxRate * (dtMs / 1000);
  if (step > maxStep) step = maxStep;
  if (step < -maxStep) step = -maxStep;
  return from + step;
}

/** Smooth positional approach, exponential with the same time constant. */
export function dampPoint(from: LatLng, to: LatLng, dtMs: number, tauMs = 350): LatLng {
  if (dtMs <= 0 || tauMs <= 0) return [...from];
  const a = 1 - Math.exp(-dtMs / tauMs);
  // lerpLon, not raw: a camera centre at 179.95° chasing a target at -179.9°
  // must glide 0.15° east across the seam, not sweep the long way through 0°.
  return [lerpLon(from[0], to[0], a), from[1] + (to[1] - from[1]) * a];
}

/** Point at `along` metres into `line`, clamped to the line's extent. */
export function pointAtDistance(line: LatLng[], along: number): LatLng {
  const total = lineLength(line);
  if (total <= 0) return line[0] ?? [0, 0];
  const at = Math.max(0, Math.min(total, along));
  return pointAtFraction(line, at / total);
}

/**
 * Cumulative distance to every vertex of `line`, cached by the (immutable)
 * geometry array — the same bargain `lineLength`'s cache makes.
 *
 * This exists for the look-ahead solver, which probes the route dozens of
 * times per bisection: each probe used to walk the segments again, so a solve
 * cost `probes × vertices` haversines — tens of thousands of them per GPS fix
 * on a motorway-long route, all asking the same question about the same
 * static line. With the cumulative table a solve is one walk plus a binary
 * search per probe.
 */
const cumulativeCache = new WeakMap<LatLng[], number[]>();
/** Cumulative metres to each vertex. Exported for leg/progress maths in `nav/`. */
export function cumulativeDistances(line: LatLng[]): number[] {
  const cached = cumulativeCache.get(line);
  if (cached !== undefined) return cached;
  const cum = new Array<number>(line.length);
  let t = 0;
  for (let i = 0; i < line.length; i++) {
    if (i > 0) t += haversine(line[i - 1], line[i]);
    cum[i] = t;
  }
  cumulativeCache.set(line, cum);
  return cum;
}

/**
 * Point at `along` metres into `line` (clamped to its extent), found by
 * bisecting `cum` — O(log n) instead of `pointAtFraction`'s walk.
 *
 * Same interpolation as `pointAtDistance`, including its clamping (which
 * matters here: `along + lookAhead` overhangs the end of the route on the
 * approach to a destination, and the aim point must sit on the last vertex,
 * not extrapolate).
 */
function pointAtCum(line: LatLng[], cum: number[], along: number): LatLng {
  const total = cum[cum.length - 1] ?? 0;
  const at = Math.max(0, Math.min(total, along));
  // Last vertex at or before `at`. Zero-length segments resolve to their later
  // vertex, which is the same coordinate as the earlier one.
  let lo = 0;
  let hi = line.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= at) lo = mid;
    else hi = mid - 1;
  }
  const i = lo;
  if (i >= line.length - 1) return line[line.length - 1] ?? [0, 0];
  const seg = cum[i + 1] - cum[i];
  const t = seg <= 0 ? 0 : (at - cum[i]) / seg;
  return [
    lerpLon(line[i][0], line[i + 1][0], t),
    line[i][1] + (line[i + 1][1] - line[i][1]) * t,
  ];
}

/**
 * The direction the road runs at `along` metres into `line`, in degrees
 * clockwise from north.
 *
 * The per-vertex answer is the wrong one for a camera. At a junction the next
 * segment's bearing can jump 40° in a single fix, and a map that snaps its
 * rotation once a second is the "clunky" feeling in one line. This reads the
 * bearing across a *window* of the line — `windowM` metres behind the position
 * to `windowM` ahead of it — which is what a driver perceives as "the way the
 * road goes", and which turns gradually as the window slides through a corner
 * instead of pivoting at its vertex.
 *
 * `nav/simulator.ts` has its own `headingAlong` on a ±3 m window, which is the
 * right scale for a GPS fix pretending to be a dashboard compass and the wrong
 * one for a viewport: this is the same question asked at camera scale.
 *
 * Endpoints clamp (a window overhangs the start of the route and still reads
 * the first leg), and a degenerate line answers 0 — north, which is also what
 * a flat map says.
 */
export function headingAlong(line: LatLng[], along: number, windowM = 45): number {
  if (line.length < 2) return 0;
  const total = lineLength(line);
  if (total <= 0) return 0;
  // The position clamps first and the window is built around it, so a driver
  // before the route reads the first leg's heading and one past the end reads
  // the last — rather than both reading a degenerate zero-width window and
  // answering "north". (And the window's own ends clamp too: `pointAtFraction`
  // extrapolates for out-of-range fractions, so an unclamped window overhanging
  // the start produced a point hundreds of metres before the first vertex and a
  // heading to match — 270° where the road ran east.)
  const at = Math.max(0, Math.min(total, along));
  // Entry bias: at the very start the window can only extend forward, so a
  // 45 m forward chord averages across any turn inside those 45 m and the
  // camera starts diagonal to the road. Read the first segment itself (capped
  // at 5 m) for the first few metres so the trip opens facing forward.
  if (at <= 5) {
    const seg0 = haversine(line[0], line[1]);
    const win = Math.min(5, seg0 > 0 ? seg0 : 5, total);
    if (win > 0) {
      const a = line[0];
      const b = pointAtFraction(line, win / total);
      if (a[0] !== b[0] || a[1] !== b[1]) return normalizeBearing(bearing(a, b));
    }
  }
  if (total - at <= 5) {
    const segN = haversine(line[line.length - 2], line[line.length - 1]);
    const win = Math.min(5, segN > 0 ? segN : 5, total);
    if (win > 0) {
      const a = pointAtFraction(line, (total - win) / total);
      const b = line[line.length - 1];
      if (a[0] !== b[0] || a[1] !== b[1]) return normalizeBearing(bearing(a, b));
    }
  }
  const from = pointAtFraction(line, Math.max(0, at - windowM) / total);
  const to = pointAtFraction(line, Math.min(total, at + windowM) / total);
  if (from[0] === to[0] && from[1] === to[1]) return 0;
  // `bearing` answers −180..180; the camera and the compass both speak 0..360.
  return normalizeBearing(bearing(from, to));
}

/**
 * The point `metres` away from `pos` on a `bearingDeg` bearing.
 *
 * Equirectangular, like `nav/simulator.ts`'s `offsetPerpendicular`: at the
 * distances this is used for (a camera's look-ahead, tens to hundreds of
 * metres) the spherical correction is smaller than one map pixel at every zoom
 * the app renders, and the flat form is exact about *which direction* it went.
 */
export function destinationPoint(pos: LatLng, bearingDeg: number, metres: number): LatLng {
  const rad = (bearingDeg * Math.PI) / 180;
  const mPerDegLat = 110540;
  const mPerDegLon = 111320 * Math.cos((pos[1] * Math.PI) / 180);
  return [
    // Normalised: eastward from 179.99° is -179.99°+, not an off-map 180.01°.
    normalizeLon180(pos[0] + (metres * Math.sin(rad)) / mPerDegLon),
    pos[1] + (metres * Math.cos(rad)) / mPerDegLat,
  ];
}

/**
 * How far ahead of `subject` a pitched camera must aim for the subject to
 * settle `offsetPx` pixels below the centre of the view — the "car in the
 * lower third" arrangement.
 *
 * Solved against `project`, the renderer's own projection, rather than a
 * closed form. The closed form *was* here first — the pinhole camera with
 * MapLibre's documented `cameraToCenterDistance` and pitch — and it placed the
 * car 3× too low: measured against a live map at pitch 55°, the subject landed
 * at y=1224 on a 720px screen where the model said y=631. The fit to the real
 * curve is exact and has a camera at *half* the reported distance from the
 * view centre, which is not a model to bet a driver's view on. The renderer's
 * own `project` cannot be wrong about its own renderer, so this asks it.
 *
 * The question is "how far ahead", and the projection answers it because
 * moving the camera centre is the same as shifting the world the other way:
 * the subject's screen position under a camera centred on `aim` is its
 * position under the current camera at `subject + centre − aim`. The offset
 * that shift produces grows monotonically with the look-ahead until the
 * projection's near-field pole (the ground behind the camera's image plane),
 * so a bracket is grown to just past the target — stopping at the pole — and
 * bisected to a quarter of a metre.
 *
 * `MapView` runs this per follow tick, and then checks the result after the
 * move lands and corrects once if it is off — which is what absorbs the tilt
 * of the move itself (the mapping this solves against is the one *before* the
 * camera pitched).
 */
/** Shared bracketing solver for a monotonic offset curve. */
function solveLookAhead(offsetY: (ahead: number) => number, offsetPx: number): number {
  if (offsetY(0) >= offsetPx) return 0;
  // Grow a bracket until the target is passed — or the projection flips at
  // its pole, which is the far end of what can be aimed at.
  let lo = 0;
  let hi = 250;
  let yHi = offsetY(hi);
  while (yHi < offsetPx && hi < 100_000) {
    const next = Math.min(hi * 2, 100_000);
    const yNext = offsetY(next);
    if (yNext < yHi || next === hi) break;
    lo = hi;
    hi = next;
    yHi = yNext;
  }
  // Without a `hi` that actually reaches the target — the flip, or the cap —
  // the bisection below would "converge" on the wrong side of the pole and
  // answer confidently past the horizon. The honest answer is the furthest
  // aim the projection can still place.
  if (yHi < offsetPx) return hi;
  for (let i = 0; i < 40 && hi - lo > 0.25; i++) {
    const mid = (lo + hi) / 2;
    if (offsetY(mid) < offsetPx) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function lookAheadMetres(
  project: (p: LatLng) => { x: number; y: number },
  centre: LatLng,
  subject: LatLng,
  bearingDeg: number,
  offsetPx: number,
): number {
  return solveLookAhead((ahead) => {
    const aim = destinationPoint(subject, bearingDeg, ahead);
    // Wrapped centre-aim delta: near the antimeridian aim and centre sit on
    // opposite longitude branches and the raw subtraction invents a ~360°
    // shift (MapLibre's projection papered over the y-only solve; keep the
    // offset itself honest anyway).
    const shifted: LatLng = [subject[0] + wrapDeltaLon(centre[0] - aim[0]), subject[1] + centre[1] - aim[1]];
    return project(shifted).y - project(centre).y;
  }, offsetPx);
}

/**
 * How far along the route the camera must aim for the subject to sit `offsetPx`
 * below centre — the same lower-third solve, but the aim point is *on the
 * polyline* (`along + ahead`), not the straight-line `destinationPoint`.
 * Keeping the aim on the road means turns don't push the route off screen.
 */
export function lookAheadAlongRoute(
  project: (p: LatLng) => { x: number; y: number },
  centre: LatLng,
  subject: LatLng,
  route: LatLng[],
  along: number,
  offsetPx: number,
): number {
  const total = lineLength(route);
  if (total <= 0 || route.length < 2) return 0;
  // The cumulative table is built once and bisected per probe; `pointAtDistance`
  // would re-walk the whole polyline on every one of the solver's probes.
  const cum = cumulativeDistances(route);
  return solveLookAhead((ahead) => {
    const aim = pointAtCum(route, cum, along + ahead);
    const shifted: LatLng = [subject[0] + wrapDeltaLon(centre[0] - aim[0]), subject[1] + centre[1] - aim[1]];
    return project(shifted).y - project(centre).y;
  }, offsetPx);
}

/** Interpolate a position at `frac` (0..1) of the way along a polyline. */
export function pointAtFraction(line: LatLng[], frac: number): LatLng {
  const total = lineLength(line);
  let target = total * frac;
  for (let i = 1; i < line.length; i++) {
    const seg = haversine(line[i - 1], line[i]);
    if (target <= seg) {
      const t = seg === 0 ? 0 : target / seg;
      return [
        lerpLon(line[i - 1][0], line[i][0], t),
        line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t,
      ];
    }
    target -= seg;
  }
  return line[line.length - 1] ?? [0, 0];
}

/**
 * Bounding box [west, south, east, north] of a set of points, by the
 * smallest longitudinal span: the largest empty gap in sorted longitudes is
 * left outside the box. A set straddling the antimeridian (179.9, -179.9)
 * therefore returns west > east — the wrapped-box convention `pbf.inBox`
 * and `regions.bboxContains` speak — instead of a whole-world box.
 */
export function bboxOf(pts: LatLng[]): [number, number, number, number] {
  let s = 90, n = -90;
  const lons: number[] = [];
  for (const [x, y] of pts) {
    lons.push(x);
    if (y < s) s = y;
    if (y > n) n = y;
  }
  if (!lons.length) return [180, s, -180, n];
  lons.sort((a, b) => a - b);
  let gapAt = lons.length - 1;
  let gap = -Infinity;
  for (let i = 0; i < lons.length; i++) {
    const next = i === lons.length - 1 ? lons[0] + 360 : lons[i + 1];
    if (next - lons[i] > gap) { gap = next - lons[i]; gapAt = i; }
  }
  const w = lons[(gapAt + 1) % lons.length];
  const e = lons[gapAt];
  return [w, s, e, n];
}

/**
 * Split a polyline at the antimeridian for drawing: a segment 179.9 -> -179.9
 * handed to a map renderer as one LineString is interpolated straight across
 * the whole world. Each crossing is cut at the seam latitude and the line
 * restarts from the opposite edge, yielding parts a renderer can draw inside
 * their own world copy. Non-crossing lines return a single part.
 */
export function splitAtAntimeridian(line: LatLng[]): LatLng[][] {
  if (line.length < 2) return line.length ? [[[line[0][0], line[0][1]]]] : [];
  const parts: LatLng[][] = [];
  let cur: LatLng[] = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const d = wrapDeltaLon(b[0] - a[0]);
    if (Math.abs(b[0] - a[0]) > 180 && d !== 0) {
      const seam = d > 0 ? 180 : -180;
      const t = (seam - a[0]) / d;
      if (t > 0 && t < 1) {
        const lat = a[1] + (b[1] - a[1]) * t;
        cur.push([seam, lat]);
        parts.push(cur);
        cur = [[-seam, lat], b];
        continue;
      }
    }
    cur.push(b);
  }
  parts.push(cur);
  return parts;
}

/**
 * Downsample a polyline by stride, preserving the first and last point.
 *
 * "At most `max` points" is what this used to promise and is **one more than it
 * delivers**: the strided loop already yields up to `max`, and the final-point
 * guarantee can then append one. `simplify(10 points, 1)` returns 2, `max = 2` returns
 * 3, `max = 3` returns 4. `test/geo.spec.ts` permits it (`toBeLessThanOrEqual(101)` for
 * `max = 100`), so the code and its test agree and only the prose was stale.
 *
 * Left as it is, and the comment corrected rather than the bound tightened: the extra
 * point is the *destination*, and a caller that dropped it would draw a route that
 * stops short of where it was going. `simplify` has no callers in `src/`.
 */
export function simplify(line: LatLng[], max = 4000): LatLng[] {
  if (line.length <= max) return line;
  const stride = Math.ceil(line.length / max);
  const out: LatLng[] = [];
  for (let i = 0; i < line.length; i += stride) out.push(line[i]);
  if (out[out.length - 1] !== line[line.length - 1]) out.push(line[line.length - 1]);
  return out;
}
