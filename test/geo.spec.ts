/**
 * Pure geo helper tests — decodePolyline, distance, bearing, formatting,
 * polyline maths. Everything here is exact-value assertions: each case has a
 * closed form (R * Δφ, a canonical polyline vector, a unit conversion) rather
 * than a re-implementation of the same formula.
 *
 * Run with `npx vitest run test/geo.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  decodePolyline,
  PolylineError,
  dampAngle,
  dampPoint,
  haversine,
  bearing,
  formatDistance,
  formatDuration,
  formatClock,
  lineLength,
  pointAtFraction,
  pointAtDistance,
  snapToPolyline,
  bboxOf,
  simplify,
  headingAlong,
  lookAheadMetres,
  lookAheadAlongRoute,
  destinationPoint,
  normalizeBearing,
  shortestAngleDelta,
  snapAlong,
  splitAtAntimeridian,
  lerpLon,
  wrapDeltaLon,
  R_EARTH,
  type LatLng,
} from '../src/geo';

import { bboxContains } from '../src/osm/regions';

/** One degree of latitude along a meridian: R * π/180. */
const DEG_LAT = R_EARTH * (Math.PI / 180);
const FT_PER_M = 3.28084;
const M_PER_MI = 1609.344;
const M_PER_FT = 0.3048;

/** Reference polyline5 encoder (Google's algorithm) for round-trip tests. */
function encodePolyline(coords: LatLng[], precision: number): string {
  let out = '';
  let prevLat = 0;
  let prevLon = 0;
  const factor = 10 ** precision;
  const enc = (n: number) => {
    let v = n < 0 ? ~(n << 1) : n << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of coords) {
    const iLat = Math.round(lat * factor);
    const iLon = Math.round(lon * factor);
    enc(iLat - prevLat);
    enc(iLon - prevLon);
    prevLat = iLat;
    prevLon = iLon;
  }
  return out;
}

describe('decodePolyline', () => {
  it('decodes the canonical polyline5 vector from the Google docs', () => {
    const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 5);
    expect(pts).toHaveLength(3);
    expect(pts[0][0]).toBeCloseTo(-120.2, 5);
    expect(pts[0][1]).toBeCloseTo(38.5, 5);
    expect(pts[1][0]).toBeCloseTo(-120.95, 5);
    expect(pts[1][1]).toBeCloseTo(40.7, 5);
    expect(pts[2][0]).toBeCloseTo(-126.453, 5);
    expect(pts[2][1]).toBeCloseTo(43.252, 5);
  });

  it('returns [lon, lat] pairs, not [lat, lon]', () => {
    const pts = decodePolyline(encodePolyline([[13.3978, 52.5172]], 6), 6);
    // If the order were swapped this would be lon 52.5, which is not a valid
    // longitude for Berlin.
    expect(pts).toEqual([[13.3978, 52.5172]]);
  });

  it('round-trips at precision 6 to the micro-degree', () => {
    const input: LatLng[] = [
      [-114.0719, 51.0447],
      [-113.4938, 53.5461],
      [-123.1207, 49.2827],
      [0, 0],
      [-179.999999, 89.999999],
    ];
    const out = decodePolyline(encodePolyline(input, 6), 6);
    expect(out).toHaveLength(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(out[i][0]).toBeCloseTo(input[i][0], 6);
      expect(out[i][1]).toBeCloseTo(input[i][1], 6);
    }
  });

  it('round-trips at precision 5 to 1e-5 degrees', () => {
    const input: LatLng[] = [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]];
    expect(decodePolyline(encodePolyline(input, 5), 5)).toEqual(input);
  });

  it('decodes negative deltas (westbound / southbound)', () => {
    // Second point is west and south of the first: deltas are negative.
    const out = decodePolyline(encodePolyline([[10, 10], [9, 9]], 6), 6);
    expect(out).toEqual([[10, 10], [9, 9]]);
  });

  it('defaults to precision 6 and returns [] for empty input', () => {
    expect(decodePolyline('')).toEqual([]);
    expect(decodePolyline(encodePolyline([[1, 2]], 6))).toEqual([[1, 2]]);
  });

  it('handles deltas that need multiple 5-bit chunks', () => {
    // ~1 degree at precision 6 is 1e6, which needs 4 varint chunks.
    const out = decodePolyline(encodePolyline([[0, 0], [1, -1]], 6), 6);
    expect(out).toEqual([[0, 0], [1, -1]]);
  });
});

/**
 * The refusal cases, which used to be silent.
 *
 * The decoder read past the end of a truncated string rather than noticing it.
 * What that produced was measured rather than assumed, and it is not the obvious
 * thing: `charCodeAt` past the end is `NaN`, but `NaN << shift` is `0` and
 * `NaN >= 0x1f` is `false`, so the truncated read contributed a delta of *zero*,
 * stopped as if it had succeeded, and appended a **finite** point — 30.9 km from
 * the true endpoint in the fixture below. An exhaustive sweep of all 224³
 * three-character strings produced zero non-finite coordinates.
 *
 * So these assertions are not about `NaN`. They are about the harder case: a
 * geometry that is wrong, plausible and silent. It draws, it reports a distance,
 * and it arrives somewhere.
 */
describe('decodePolyline refuses a payload it cannot fully decode', () => {
  const FULL = encodePolyline(
    [[-114.0719, 51.0447], [-113.4938, 53.5461], [-114.05, 51.05], [-114.06, 51.06]],
    6,
  );

  it('rejects a string cut between a latitude and its longitude', () => {
    // Trim one character: every value before it is whole, the last is not.
    const cut = FULL.slice(0, -1);
    expect(() => decodePolyline(cut, 6)).toThrow(PolylineError);
    expect(() => decodePolyline(cut, 6)).toThrow(/part-way through a coordinate/i);
  });

  it('rejects a string cut mid-varint, not only at a value boundary', () => {
    expect(() => decodePolyline(FULL.slice(0, -3), 6)).toThrow(PolylineError);
    expect(() => decodePolyline(FULL.slice(0, 1), 6)).toThrow(PolylineError);
  });

  it('never hands back a non-finite coordinate, whatever it is given', () => {
    const payloads = [FULL.slice(0, -1), FULL.slice(0, -3), FULL.slice(0, 1), '@', '?_', '?? ??'];
    for (const p of payloads) {
      let out: LatLng[] | null = null;
      try {
        out = decodePolyline(p, 6);
      } catch {
        out = null;
      }
      // Either refused, or every point finite. The old decoder satisfied neither
      // branch for a truncated string.
      if (out) {
        for (const [lon, lat] of out) {
          expect(Number.isFinite(lon)).toBe(true);
          expect(Number.isFinite(lat)).toBe(true);
        }
      }
    }
  });

  it('refuses the payload that used to decode to a plausible wrong answer', () => {
    // This particular leg, trimmed by one character, is the case measured for
    // the fix: the old decoder returned four finite points whose last was 30.9 km
    // from the true endpoint. Kept as its own test so the shape of the bug is on
    // the record — a corrupt payload has to be refused, not shortened.
    const leg: LatLng[] = [[-114.0719, 51.0447], [-113.9, 51.9], [-113.4938, 53.5461], [-113.0, 54.2]];
    const truncated = encodePolyline(leg, 6).slice(0, -1);

    expect(() => decodePolyline(truncated, 6)).toThrow(PolylineError);
    // ...and the untrimmed encoding of the same leg still decodes exactly, so the
    // refusal above is about the truncation and not about the route.
    expect(decodePolyline(encodePolyline(leg, 6), 6)).toHaveLength(leg.length);
  });

  it('rejects characters outside the encoding alphabet', () => {
    // The alphabet is ASCII 63..126. A space in a `shape` is a payload that is
    // not a polyline, and decoding it as arithmetic is how a nonsense geometry
    // gets drawn.
    expect(() => decodePolyline('? ??', 6)).toThrow(/unexpected character/i);
  });

  it('rejects a shape that decodes to a place that does not exist', () => {
    // Well-formed varints, every character legal, and the arithmetic is exact —
    // it just lands at latitude 200. Drawn, that is a line to nowhere, and it
    // still reports a distance to it.
    const offWorld = encodePolyline([[0, 0], [0, 200], [0, 89]], 6);
    expect(() => decodePolyline(offWorld, 6)).toThrow(/not a place on Earth/i);
  });

  it('rejects a shape that decodes past the antimeridian', () => {
    // Longitude has the same bound and the same reason. A route that leaves the
    // ±180 window is a decode failure, not a trip around the world.
    expect(() => decodePolyline(encodePolyline([[0, 0], [400, 0]], 6), 6))
      .toThrow(/not a place on Earth/i);
  });

  it('accepts the extremes of the world', () => {
    // The bound is ±180 / ±90, not "somewhere sensible": an antimeridian
    // crossing and a pole-adjacent coordinate are real routes and must decode.
    const edge = encodePolyline([[-180, -90], [180, 90], [179.999999, 89.999999]], 6);
    expect(decodePolyline(edge, 6)).toHaveLength(3);
  });

  it('names the cause, for the engine trace to carry', () => {
    try {
      decodePolyline(FULL.slice(0, -1), 6);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(PolylineError);
      expect((e as PolylineError).reason).toMatch(/part-way through/i);
      expect((e as Error).message).toMatch(/malformed/i);
    }
  });
});

describe('haversine', () => {
  it('is zero for identical points', () => {
    expect(haversine([13.4, 52.5], [13.4, 52.5])).toBe(0);
  });

  it('measures one degree of latitude as R*π/180 exactly', () => {
    expect(DEG_LAT).toBeCloseTo(111195.0802335329, 6);
    expect(haversine([0, 0], [0, 1])).toBeCloseTo(DEG_LAT, 6);
  });

  it('is exact for short spans (the regime routing works in)', () => {
    expect(haversine([0, 0], [0, 0.001])).toBeCloseTo(0.001 * DEG_LAT, 9);
    expect(haversine([-114.0719, 51.0447], [-114.0719, 51.0448])).toBeCloseTo(
      0.0001 * DEG_LAT, 6,
    );
  });

  it('measures one degree of longitude as R*π/180 at the equator', () => {
    expect(haversine([0, 0], [1, 0])).toBeCloseTo(DEG_LAT, 6);
  });

  it('shrinks a degree of longitude by cos(lat) away from the equator', () => {
    // A degree of *parallel* length is R*Δλ*cos(φ) = 55 597.54 m, but the
    // shortest great circle between two points at 60°N bulges poleward and is
    // ~0.5 m shorter, so compare with a 2e-5 relative tolerance.
    const at60 = haversine([0, 60], [1, 60]);
    const parallel = DEG_LAT * Math.cos((60 * Math.PI) / 180);
    expect(at60).toBeLessThan(DEG_LAT);
    expect(Math.abs(at60 - parallel) / parallel).toBeLessThan(2e-5);
    expect(at60).toBeCloseTo(55597.01, 1);
  });

  it('handles antipodal-in-quarter points on the 60° great circle', () => {
    // 45N45E -> 45S45W is 120° of arc on the great circle, not 180°.
    expect(haversine([45, 45], [-45, -45])).toBeCloseTo(((2 * Math.PI) / 3) * R_EARTH, 3);
  });

  it('matches an independent spherical law-of-cosines reference', () => {
    const pairs: LatLng[][] = [
      [[-114.0719, 51.0447], [-113.4938, 53.5461]], // Calgary -> Edmonton
      [[-122.4194, 37.7749], [-74.006, 40.7128]], // SF -> NYC
      [[2.3522, 48.8566], [139.6917, 35.6895]], // Paris -> Tokyo
    ];
    for (const [a, b] of pairs) {
      const toRad = Math.PI / 180;
      const ref =
        R_EARTH *
        Math.acos(
          Math.sin(a[1] * toRad) * Math.sin(b[1] * toRad) +
            Math.cos(a[1] * toRad) * Math.cos(b[1] * toRad) *
              Math.cos((b[0] - a[0]) * toRad),
        );
      expect(haversine(a, b)).toBeCloseTo(ref, 6);
    }
    // spot-check the Calgary -> Edmonton straight line (~281 km, vs ~300 km by road)
    const ab = haversine(pairs[0][0], pairs[0][1]);
    expect(ab).toBeGreaterThan(278_000);
    expect(ab).toBeLessThan(283_000);
  });

  it('is symmetric', () => {
    expect(haversine([-120.2, 38.5], [-126.453, 43.252])).toBe(
      haversine([-126.453, 43.252], [-120.2, 38.5]),
    );
  });

  it('never exceeds half the circumference', () => {
    expect(haversine([-180, 0], [180, 0])).toBeCloseTo(0, 6);
    expect(haversine([0, -90], [0, 90])).toBeCloseTo(Math.PI * R_EARTH, 3);
  });
});

describe('bearing', () => {
  it('reports 90° due east and 0° due north at the equator', () => {
    expect(bearing([0, 0], [1, 0])).toBeCloseTo(90, 6);
    expect(bearing([0, 0], [0, 1])).toBeCloseTo(0, 6);
  });

  it('reports -90° due west and 180° due south', () => {
    expect(bearing([0, 0], [-1, 0])).toBeCloseTo(-90, 6);
    expect(bearing([0, 0], [0, -1])).toBeCloseTo(180, 6);
  });

  it('reports the quadrant of travel, not of displacement', () => {
    // NE from the equator. The *initial* great-circle bearing is not the grid
    // angle: it is 44.9956° because the meridian converges along the leg.
    expect(bearing([0, 0], [1, 1])).toBeCloseTo(45, 2);
    // Due east at 60°N is *not* 90°: meridians converge, so the initial
    // great-circle bearing bends slightly north of the parallel (89.567°).
    expect(bearing([0, 60], [1, 60])).toBeLessThan(90);
    expect(bearing([0, 60], [1, 60])).toBeCloseTo(90, 0);
  });

  it('is 0 for the same point', () => {
    expect(bearing([13.4, 52.5], [13.4, 52.5])).toBe(0);
  });

  it('stays in (-180, 180]', () => {
    for (const b of [[-179, 0], [179, 0], [0, -89], [0, 89], [-0.0001, -0.0001]]) {
      const x = bearing([0, 0], b as LatLng);
      expect(x).toBeGreaterThan(-180.000001);
      expect(x).toBeLessThanOrEqual(180.000001);
    }
  });
});

describe('formatDistance', () => {
  it('metric: <20 m snaps to 5 m', () => {
    expect(formatDistance(0, 'metric')).toBe('0 m');
    expect(formatDistance(12.4, 'metric')).toBe('10 m');
    expect(formatDistance(19, 'metric')).toBe('20 m');
  });

  it('metric: 20..999 m snaps to 10 m', () => {
    expect(formatDistance(20, 'metric')).toBe('20 m');
    expect(formatDistance(994, 'metric')).toBe('990 m');
    expect(formatDistance(999, 'metric')).toBe('1000 m');
  });

  it('metric: switches to km at 1 km, one decimal until 10 km', () => {
    expect(formatDistance(1000, 'metric')).toBe('1.0 km');
    expect(formatDistance(1500, 'metric')).toBe('1.5 km');
    expect(formatDistance(9949, 'metric')).toBe('9.9 km');
    expect(formatDistance(10000, 'metric')).toBe('10 km');
    expect(formatDistance(12345, 'metric')).toBe('12 km');
    expect(formatDistance(123_456, 'metric')).toBe('123 km');
  });

  it('imperial: feet below 0.1 mi, snapped to 50 ft', () => {
    expect(formatDistance(0, 'imperial')).toBe('0 ft');
    expect(formatDistance(30.48, 'imperial')).toBe('100 ft'); // exactly 100 ft
    expect(formatDistance(10, 'imperial')).toBe(`${Math.round((10 * FT_PER_M) / 50) * 50} ft`);
  });

  it('imperial: switches from feet to miles at exactly 0.1 mi', () => {
    // 528 ft = 0.1 mi exactly; below that it is still feet.
    expect(M_PER_MI / 10 * FT_PER_M).toBeCloseTo(528, 2);
    expect(M_PER_FT).toBeCloseTo(1 / FT_PER_M, 5);
    expect(formatDistance(M_PER_MI / 10, 'imperial')).toBe('0.1 mi');
    // One metre short of 0.1 mi is still feet: 159.93 m -> 524.9 ft -> 500 ft.
    expect(formatDistance(M_PER_MI / 10 - 1, 'imperial')).toBe('500 ft');
    expect(formatDistance(160, 'imperial')).toBe('500 ft');
  });

  it('imperial: one decimal up to 10 mi, then whole miles', () => {
    expect(formatDistance(800, 'imperial')).toBe('0.5 mi');
    expect(formatDistance(M_PER_MI, 'imperial')).toBe('1.0 mi');
    expect(formatDistance(9 * M_PER_MI, 'imperial')).toBe('9.0 mi');
    expect(formatDistance(10 * M_PER_MI, 'imperial')).toBe('10 mi');
    expect(formatDistance(123.4 * M_PER_MI, 'imperial')).toBe('123 mi');
  });

  /**
   * A number that is not a distance cannot be formatted as one.
   *
   * `NaN km` reached the ETA bar and `NaN hr NaN min` the preview, from a
   * response whose `summary` carried a length and no `time` — a *missing* value,
   * not a corrupt one. Every comparison against `NaN` is false, so the value fell
   * through to the arithmetic and printed itself. The guard was previously
   * attributed to a truncated polyline, which was measured and is not the cause:
   * a truncated polyline decodes to a finite, wrong point (see the
   * `decodePolyline` refusal block above).
   */
  it('refuses a value that is not a distance, in either unit system', () => {
    for (const bad of [NaN, Infinity, -Infinity, undefined as unknown as number]) {
      expect(formatDistance(bad, 'metric')).toBe('—');
      expect(formatDistance(bad, 'imperial')).toBe('—');
    }
  });

  it('does not confuse a genuine zero with a missing value', () => {
    expect(formatDistance(0, 'metric')).toBe('0 m');
    expect(formatDistance(0, 'imperial')).toBe('0 ft');
  });
});

describe('formatDuration', () => {
  it('is "<1 min" for anything under 60 s', () => {
    expect(formatDuration(0)).toBe('<1 min');
    expect(formatDuration(1)).toBe('<1 min');
    expect(formatDuration(59)).toBe('<1 min');
    expect(formatDuration(59.999)).toBe('<1 min');
  });

  it('switches to whole minutes at exactly 60 s', () => {
    expect(formatDuration(60)).toBe('1 min');
    expect(formatDuration(89)).toBe('1 min');
    expect(formatDuration(90)).toBe('2 min');
    expect(formatDuration(24 * 60)).toBe('24 min');
  });

  it('rolls over to hours at exactly 60 min', () => {
    expect(formatDuration(3599)).toBe('1 hr'); // rounds to 60 min first
    expect(formatDuration(3600)).toBe('1 hr');
    expect(formatDuration(3600 + 60)).toBe('1 hr 1 min');
    expect(formatDuration(65 * 60)).toBe('1 hr 5 min');
    expect(formatDuration(125 * 60)).toBe('2 hr 5 min');
    expect(formatDuration(24 * 3600)).toBe('24 hr 0 min');
  });

  it('refuses a duration that is not one, rather than printing NaN', () => {
    // `NaN < 60` is false, so without the guard every branch falls through to the
    // arithmetic and the readout becomes literally "NaN hr NaN min" — the exact
    // string that was reported as a symptom of a truncated polyline.
    for (const bad of [NaN, Infinity, -Infinity, undefined as unknown as number]) {
      expect(formatDuration(bad)).toBe('—');
    }
  });

  it('does not confuse a genuine zero with a missing value', () => {
    expect(formatDuration(0)).toBe('<1 min');
  });
});

describe('formatClock', () => {
  it('formats a wall-clock time', () => {
    const s = formatClock(new Date(2024, 0, 2, 15, 4));
    expect(s).toContain('3');
    expect(s).toContain('04');
  });
});

describe('lineLength / pointAtFraction', () => {
  it('sums segment lengths in metres', () => {
    expect(lineLength([])).toBe(0);
    expect(lineLength([[0, 0]])).toBe(0);
    expect(lineLength([[0, 0], [0, 1]])).toBeCloseTo(DEG_LAT, 6);
    expect(lineLength([[0, 0], [0, 1], [0, 2]])).toBeCloseTo(2 * DEG_LAT, 6);
  });

  it('interpolates along a meridian at the requested fraction', () => {
    const line: LatLng[] = [[0, 0], [0, 2]];
    expect(pointAtFraction(line, 0)).toEqual([0, 0]);
    expect(pointAtFraction(line, 0.25)[1]).toBeCloseTo(0.5, 6);
    expect(pointAtFraction(line, 0.5)[1]).toBeCloseTo(1, 6);
    expect(pointAtFraction(line, 1)[1]).toBeCloseTo(2, 6);
  });

  it('clamps beyond the ends instead of extrapolating', () => {
    const line: LatLng[] = [[0, 0], [0, 2]];
    expect(pointAtFraction(line, 1.5)).toEqual([0, 2]);
    expect(pointAtFraction(line, 99)).toEqual([0, 2]);
  });

  it('returns [0, 0] for an empty line', () => {
    expect(pointAtFraction([], 0.5)).toEqual([0, 0]);
  });

  it('skips zero-length segments without dividing by zero', () => {
    // Without the `seg === 0` guard this is 0/0 = NaN.
    const line: LatLng[] = [[0, 0], [0, 0], [0, 1]];
    expect(pointAtFraction(line, 0.5)[1]).toBeCloseTo(0.5, 6);
  });
});

describe('snapToPolyline', () => {
  const line: LatLng[] = [[0, 0], [1, 0], [2, 0]];

  it('snaps a perpendicular offset onto the right segment', () => {
    const s = snapToPolyline([1.5, 0.1], line);
    expect(s.index).toBe(1);
    expect(s.point[0]).toBeCloseTo(1.5, 9);
    expect(s.point[1]).toBeCloseTo(0, 9);
    // 0.1° of latitude is ~11.1 km, measured in metres not degrees.
    expect(s.dist).toBeCloseTo(0.1 * DEG_LAT, 3);
  });

  it('reports zero distance for a point already on the line', () => {
    const s = snapToPolyline([1, 0], line);
    expect(s.index).toBe(0);
    expect(s.dist).toBe(0);
  });

  it('measures an east-west offset with the cos(lat) metres-per-degree factor', () => {
    // A naive Euclidean-in-degrees implementation would report 1e-2 "degrees".
    const s = snapToPolyline([0.5, 60.001], [
      [0, 60],
      [1, 60],
    ]);
    expect(s.dist).toBeCloseTo(0.001 * DEG_LAT, 3);
  });

  it('clamps to the endpoint for a point beyond the end of the line', () => {
    const s = snapToPolyline([2, 0.5], line);
    expect(s.index).toBe(1); // last segment
    expect(s.point).toEqual([2, 0]);
    expect(s.dist).toBeCloseTo(0.5 * DEG_LAT, 3);
  });

  it('clamps to the start for a point before the start of the line', () => {
    const s = snapToPolyline([-1, 0], line);
    expect(s.index).toBe(0);
    expect(s.point).toEqual([0, 0]);
    expect(s.dist).toBeCloseTo(DEG_LAT, 1);
  });

  it('clamps to the start even when the offset is mostly longitudinal', () => {
    // A degree-based Euclidean metric would report ~1.03 degrees here; the
    // answer must be the great-circle distance to the clamped endpoint
    // (~114.7 km), which is what the law-of-cosines reference gives.
    const s = snapToPolyline([-1, 0.25], line);
    expect(s.point).toEqual([0, 0]);
    const toRad = Math.PI / 180;
    const ref =
      R_EARTH *
      Math.acos(
        Math.sin(-1 * 0 * toRad + 0.25 * toRad) * Math.sin(0) +
          Math.cos(0.25 * toRad) * 1 * Math.cos(-1 * toRad),
      );
    expect(s.dist).toBeCloseTo(ref, 6);
    expect(s.dist).toBeGreaterThan(114_000);
    expect(s.dist).toBeLessThan(115_000);
  });

  it('projects onto a slanted segment exactly', () => {
    // Line from (0,0) to (1,1) in degrees; the perpendicular foot of
    // (1,0) is the midpoint of that segment.
    const s = snapToPolyline([1, 0], [
      [0, 0],
      [1, 1],
    ]);
    expect(s.index).toBe(0);
    expect(s.point[0]).toBeCloseTo(0.5, 6);
    expect(s.point[1]).toBeCloseTo(0.5, 6);
  });

  it('ignores a degenerate zero-length segment', () => {
    const s = snapToPolyline([0.5, 0], [
      [0, 0],
      [0, 0],
      [1, 0],
    ]);
    expect(Number.isFinite(s.point[0])).toBe(true);
    expect(s.dist).toBe(0);
  });

  it('reports distance 0, not Infinity, for a degenerate line', () => {
    // With fewer than 2 points there is no segment to project onto. Returning
    // Infinity would read as "maximally off route" to any threshold comparison,
    // claiming the driver is lost when there is no route to be lost from.
    const one = snapToPolyline([1, 1], [[0, 0]]);
    expect(one.index).toBe(0);
    expect(one.dist).toBe(0);
    expect(one.point).toEqual([0, 0]);

    const none = snapToPolyline([1, 1], []);
    expect(none.dist).toBe(0);
    expect(none.point).toEqual([1, 1]);
  });
});

describe('bboxOf', () => {
  it('returns [west, south, east, north]', () => {
    expect(bboxOf([[13.0, 52.0], [10.0, 50.0], [12.0, 53.0]])).toEqual([10, 50, 13, 53]);
  });

  it('degenerates for a single point', () => {
    expect(bboxOf([[5, 6]])).toEqual([5, 6, 5, 6]);
  });

  it('returns an inverted sentinel for an empty set', () => {
    // [180, 90, -180, -90] — west > east and south > north.
    expect(bboxOf([])).toEqual([180, 90, -180, -90]);
  });
});

describe('simplify', () => {
  const line = (n: number): LatLng[] => Array.from({ length: n }, (_, i) => [i * 0.001, 0]);

  it('returns the input untouched when it already fits', () => {
    const l = line(10);
    expect(simplify(l, 10)).toEqual(l);
    expect(simplify(l, 4000)).toEqual(l);
  });

  it('strides down to roughly the requested budget', () => {
    const out = simplify(line(1000), 100);
    expect(out.length).toBeGreaterThanOrEqual(100);
    expect(out.length).toBeLessThanOrEqual(101);
    // stride sampling, not Douglas-Peucker: every kept index is a multiple of 10
    for (let i = 1; i < out.length - 1; i++) expect(out[i][0]).toBe(i * 0.01);
  });

  it('always keeps the final point', () => {
    const out = simplify(line(1000), 100);
    expect(out[out.length - 1]).toEqual(line(1000)[999]);
    const l = line(11);
    const out2 = simplify(l, 10);
    expect(out2[0]).toEqual(l[0]);
    expect(out2[out2.length - 1]).toEqual(l[l.length - 1]);
  });

  it('does not duplicate the final point when the stride lands on it', () => {
    const l = line(11); // stride 2 => indices 0,2,4,6,8,10 — 10 is the last index
    const out = simplify(l, 10);
    expect(out).toHaveLength(6);
  });

  it('can exceed the budget by one to keep the last point', () => {
    // 100 points, stride 10 => indices 0..90 (10 points), then 99 is appended.
    expect(simplify(line(100), 10)).toHaveLength(11);
  });

  it('returns the same array instance when nothing needs removing', () => {
    const l = line(5);
    expect(simplify(l, 5)).toBe(l);
  });
});

describe('headingAlong — camera heading along a route', () => {
  // One thousandth of a degree is 111.19 m at the equator (`DEG_LAT * 0.001`),
  // so every segment here has a closed-form length and the 45 m windows map
  // onto the lines exactly.
  const SEG = DEG_LAT * 0.001;
  /** Due east for two segments. */
  const east: LatLng[] = [[0, 0], [0.001, 0], [0.002, 0]];
  /** East, then north: a right-angle junction at exactly `SEG` metres in. */
  const corner: LatLng[] = [[0, 0], [0.001, 0], [0.001, 0.001]];

  it('reads the direction of a straight line', () => {
    expect(headingAlong(east, SEG)).toBeCloseTo(90, 5);
  });

  it('clamps the window at both ends instead of failing', () => {
    expect(headingAlong(east, -500)).toBeCloseTo(90, 5);
    expect(headingAlong(east, 10000)).toBeCloseTo(90, 5);
  });

  it('averages across a junction: at the vertex the window sees both legs', () => {
    // 45 m behind and 45 m ahead of the corner describe a square, so the
    // honest answer is north-east — 45° exactly, neither leg's heading.
    expect(headingAlong(corner, SEG)).toBeCloseTo(45, 6);
  });

  it('turns gradually through the junction instead of snapping at its vertex', () => {
    // The defect this exists for: per-vertex bearings jump 90° in one fix at
    // the corner and a camera that follows them jerks. Ten metres of driving
    // either side of the junction, the windowed heading has moved a fraction
    // of the turn — and it does make the turn: east before, north after.
    const at = headingAlong(corner, SEG);
    expect(Math.abs(at - headingAlong(corner, SEG - 5))).toBeLessThan(15);
    expect(Math.abs(headingAlong(corner, SEG + 5) - at)).toBeLessThan(15);
    expect(headingAlong(corner, SEG - 90)).toBeCloseTo(90, 0);
    expect(headingAlong(corner, SEG + 90)).toBeCloseTo(0, 0);
  });

  it('answers 0 for lines with nothing to measure', () => {
    expect(headingAlong([], 10)).toBe(0);
    expect(headingAlong([[0, 0]], 10)).toBe(0);
    // Two identical points: a line of zero length, not a line of heading 90.
    expect(headingAlong([[0, 0], [0, 0]], 10)).toBe(0);
  });
});

describe('destinationPoint', () => {
  it('moves by the documented metres-per-degree convention', () => {
    // 110540 m/° latitude and 111320 m/° longitude at the equator — the same
    // equirectangular convention `nav/simulator.ts` offsets with.
    expect(destinationPoint([0, 0], 0, 110540)).toEqual([0, 1]);
    expect(destinationPoint([0, 0], 180, 110540)[1]).toBeCloseTo(-1, 12);
    expect(destinationPoint([0, 0], 90, 111320)[0]).toBeCloseTo(1, 12);
  });
});

describe('lookAheadMetres — where a pitched camera aims', () => {
  /**
   * A flat projection: one screen pixel per 1/200 degree of latitude, north
   * up, screen y growing downward. Solvable by hand, so the solver can be
   * checked against arithmetic rather than against itself.
   */
  const flat = (p: LatLng) => ({ x: p[0] * 200, y: -p[1] * 200 });

  it('solves a flat projection exactly', () => {
    // Aiming `d` metres due north from the centre puts the subject at
    // y = 200·d/110540; asking for 20 px gives d = 20·110540/200. The solver
    // bisects to a quarter of a metre, and the answer is within it.
    const d = lookAheadMetres(flat, [0, 0], [0, 0], 0, 20);
    expect(Math.abs(d - (20 * 110540) / 200)).toBeLessThan(0.25);
  });

  /**
   * A hyperbolic projection with a pole — the shape a pitched MapLibre map
   * actually has (measured at pitch 55°: the offset grows without bound at a
   * finite look-ahead and flips beyond it). Scaled so the arithmetic is
   * checkable by hand.
   */
  const pitched = (p: LatLng) => {
    const u = -p[1]; // degrees "behind" the aim
    return { x: 0, y: (100 * u) / (0.1 - u) };
  };

  it('solves a hyperbolic projection exactly', () => {
    // 20 = 100u/(0.1−u) ⇒ u = 2/120 degrees, and the bearing-0 shift is
    // exactly `d/110540` degrees, so d = (2/120)·110540 — within the same
    // quarter-metre bisection.
    const d = lookAheadMetres(pitched, [0, 0], [0, 0], 0, 20);
    expect(Math.abs(d - (2 / 120) * 110540)).toBeLessThan(0.25);
  });

  it('returns 0 when no offset is asked for', () => {
    expect(lookAheadMetres(flat, [0, 0], [0, 0], 0, 0)).toBe(0);
  });

  it('stops short of the projection pole rather than aiming past it', () => {
    // A target near the asymptote is reachable only just below the pole; a
    // target past it is not reachable at all. Either way the answer must be a
    // finite point the map can still place — not `Infinity`, and not the
    // wrong side of the flip where the bisection would "converge" if the
    // bracket were trusted blindly.
    const d = lookAheadMetres(pitched, [0, 0], [0, 0], 0, 1e6);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeGreaterThan(0);
    expect(d).toBeLessThan(0.1 * 110540);
  });

  it('gives up honestly on a bounded projection that never reaches the target', () => {
    // Cap at 50 px no matter how far the aim goes: the bracket hits its
    // 100 km ceiling and the answer is that ceiling, not a loop and not NaN.
    const bounded = (p: LatLng) => {
      const u = -p[1];
      return { x: 0, y: (50 * u) / (0.1 + u) };
    };
    const d = lookAheadMetres(bounded, [0, 0], [0, 0], 0, 100);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeGreaterThan(0);
    expect(d).toBeLessThanOrEqual(100_000);
  });
});

describe('headingAlong entry bias', () => {
  const SEG = DEG_LAT * 0.001;
  /** East for 20 m, then north — the turn sits inside the 45 m forward chord. */
  const shortFirst: LatLng[] = [
    [0, 0],
    [20 / DEG_LAT, 0],
    [20 / DEG_LAT, 0.001],
  ];

  it('faces forward on the first leg at the start, not across the first turn', () => {
    // At along=0 the old 45 m chord averaged towards the north leg (~66°).
    // The entry window reads the first segment itself: due east.
    expect(headingAlong(shortFirst, 0)).toBeCloseTo(90, 0);
    // 5 m in (SEG is ~111 m, so this is still the first leg) it is east too.
    expect(headingAlong(shortFirst, 5)).toBeCloseTo(90, 0);
    // And it is no longer the bisector.
    expect(headingAlong(shortFirst, 0)).toBeGreaterThan(85);
  });

  it('still averages across a corner once past the entry window', () => {
    const corner: LatLng[] = [[0, 0], [0.001, 0], [0.001, 0.001]];
    expect(headingAlong(corner, SEG)).toBeCloseTo(45, 6);
  });
});

describe('bearing helpers', () => {
  it('normalises to 0..360', () => {
    expect(normalizeBearing(-10)).toBeCloseTo(350, 9);
    expect(normalizeBearing(360)).toBe(0);
    expect(normalizeBearing(370)).toBeCloseTo(10, 9);
  });

  it('takes the short way across the 0/360 seam', () => {
    expect(shortestAngleDelta(350, 10)).toBeCloseTo(20, 9);
    expect(shortestAngleDelta(10, 350)).toBeCloseTo(-20, 9);
    expect(shortestAngleDelta(0, 180)).toBeCloseTo(180, 9);
    expect(shortestAngleDelta(0, 90)).toBeCloseTo(90, 9);
  });

  it('dampAngle turns a right turn smoothly, never snapping 90° in one frame', () => {
    // North -> east (right turn): one 16ms frame moves a few degrees.
    const step16 = dampAngle(0, 90, 16, 500, 50);
    expect(Math.abs(step16)).toBeGreaterThan(0);
    expect(Math.abs(step16)).toBeLessThan(5);
    // And it does arrive, monotonically, across the seam.
    let b = 350;
    for (let i = 0; i < 200; i++) b = dampAngle(b, 10, 16, 500, 50);
    expect(shortestAngleDelta(10, b)).toBeCloseTo(0, 0);
    // Rate cap: even with tau->0 the step is bounded by maxRate.
    expect(Math.abs(dampAngle(0, 90, 16, 1, 50))).toBeLessThanOrEqual(50 * 0.016 + 1e-9);
  });

  it('dampPoint approaches exponentially', () => {
    const p = dampPoint([0, 0], [1, 1], 350, 350);
    expect(p[0]).toBeCloseTo(0.632, 3);
    expect(p[1]).toBeCloseTo(0.632, 3);
  });
});

describe('pointAtDistance / lookAheadAlongRoute', () => {
  const east: LatLng[] = [[0, 0], [0.001, 0], [0.002, 0]];
  const SEG = DEG_LAT * 0.001;

  it('places by distance along the line', () => {
    const mid = pointAtDistance(east, SEG);
    expect(mid[0]).toBeCloseTo(0.001, 9);
    expect(mid[1]).toBeCloseTo(0, 9);
    expect(pointAtDistance(east, -10)).toEqual([0, 0]);
    expect(pointAtDistance(east, 1e9)).toEqual([0.002, 0]);
  });

  it('solves the lower-third along the route, matching the flat solve', () => {
    const flat = (p: LatLng) => ({ x: p[0] * 200, y: -p[1] * 200 });
    // Long due-north route; pointAtDistance's haversine scale (111195 m/°)
    // is what the aim uses, so the closed form is offset * 111195 / 200.
    const north: LatLng[] = Array.from({ length: 20 }, (_, i) => [0, i * 0.01] as LatLng);
    const d = lookAheadAlongRoute(flat, [0, 0], [0, 0], north, 0, 20);
    expect(Math.abs(d - (20 * (6371008.8 * Math.PI / 180)) / 200)).toBeLessThan(0.25);
  });

  it('aims along the polyline, not the straight bearing, at a corner', () => {
    const corner: LatLng[] = [[0, 0], [0.001, 0], [0.001, 0.001]];
    // Place the car mid-east-leg; the aim must follow north after the corner,
    // so the centre is the on-road point past the corner, not a diagonal.
    const along = SEG * 0.5;
    const car = pointAtDistance(corner, along);
    const aim = pointAtDistance(corner, along + 100);
    expect(aim[0]).toBeCloseTo(0.001, 9);
    expect(aim[1]).toBeGreaterThan(0);
    expect(car[0]).toBeLessThan(0.001);
    // The route solver returns a finite, usable look-ahead here.
    const flat = (p: LatLng) => ({ x: p[0] * 200, y: -p[1] * 200 });
    expect(Number.isFinite(lookAheadAlongRoute(flat, car, car, corner, along, 20))).toBe(true);
  });

  it('solves the same on a many-vertex route as on its two-vertex form', () => {
    // The solver probes the polyline dozens of times per bisection; the
    // probes bisect a cached cumulative table instead of re-walking the
    // segments, and the answer must not move for it. 201 vertices is the
    // motorway-long case where the old walk was real work per fix.
    const flat = (p: LatLng) => ({ x: p[0] * 200, y: -p[1] * 200 });
    const long: LatLng[] = Array.from({ length: 201 }, (_, i) => [0, i * 0.001] as LatLng);
    const d = lookAheadAlongRoute(flat, [0, 0], [0, 0], long, 0, 20);
    expect(Math.abs(d - (20 * (6371008.8 * Math.PI / 180)) / 200)).toBeLessThan(0.25);
  });

  it('clamps the aim at the end of the route instead of extrapolating', () => {
    // Near the destination `along + lookAhead` overhangs the line; the aim
    // must sit on the last vertex, never past it. (The old probe path clamped
    // through `pointAtDistance`; the cumulative-table path must clamp the
    // same way.)
    const short: LatLng[] = [[0, 0], [0, 0.001]];
    const along = SEG * 0.99;
    const car = pointAtDistance(short, along);
    const flat = (p: LatLng) => ({ x: p[0] * 200, y: -p[1] * 200 });
    const d = lookAheadAlongRoute(flat, car, car, short, along, 20);
    expect(Number.isFinite(d)).toBe(true);
    expect(pointAtDistance(short, along + d)).toEqual([0, 0.001]);
  });
});

describe('antimeridian', () => {
  const seam: LatLng[] = [[179.9, 10], [-179.9, 10]];

  it('wrapDeltaLon takes the short way across the seam', () => {
    expect(wrapDeltaLon(-179.9 - 179.9)).toBeCloseTo(0.2, 9);
    expect(wrapDeltaLon(179.9 - -179.9)).toBeCloseTo(-0.2, 9);
    expect(Math.abs(lerpLon(179.9, -179.9, 0.5))).toBeCloseTo(180, 9);
  });

  it('pointAtFraction/pointAtDistance mid-seam-segment sit on the seam, not lon 0', () => {
    const mid = pointAtFraction(seam, 0.5);
    expect(Math.abs(mid[0])).toBeCloseTo(180, 6);
    expect(Math.abs(pointAtDistance(seam, lineLength(seam) / 2)[0])).toBeCloseTo(180, 6);
  });

  it('dampPoint glides across the seam instead of sweeping through 0°', () => {
    const p = dampPoint([179.95, 10], [-179.9, 10], 350);
    expect(Math.abs(p[0])).toBeGreaterThan(179);
  });

  it('snapAlong measures a fix on the seam segment by its true distance', () => {
    // ~11 m north of the segment's midpoint (the seam itself).
    const s = snapAlong([180, 10.0001], seam);
    expect(s.dist).toBeLessThan(25);
    // Midpoint along ≈ half the (short, 0.2°) segment — not lon 0 territory.
    expect(s.along).toBeGreaterThan(lineLength(seam) * 0.25);
    expect(s.along).toBeLessThan(lineLength(seam) * 0.75);
  });

  it('headingAlong across the seam still reads east', () => {
    const h = headingAlong(seam, lineLength(seam) / 2);
    expect(h).toBeGreaterThan(80);
    expect(h).toBeLessThan(100);
  });

  it('destinationPoint wraps longitude into [-180, 180]', () => {
    const p = destinationPoint([179.999, 0], 90, 5000);
    expect(p[0]).toBeLessThanOrEqual(180);
    expect(p[0]).toBeGreaterThan(-180);
    expect(p[0]).toBeLessThan(-179.9);
  });

  it('splitAtAntimeridian cuts a crossing line at the seam latitude', () => {
    const parts = splitAtAntimeridian([[179.9, 0], [-179.9, 10]]);
    expect(parts).toHaveLength(2);
    expect(parts[0][parts[0].length - 1]).toEqual([180, 5]);
    expect(parts[1][0]).toEqual([-180, 5]);
    // Non-crossing lines stay whole.
    expect(splitAtAntimeridian([[0, 0], [1, 1]])).toEqual([[[0, 0], [1, 1]]]);
  });

  it('bboxOf returns the wrapped (west > east) box for a seam set', () => {
    const b = bboxOf(seam);
    expect(b[0]).toBeGreaterThan(b[2]);
    expect(b[0]).toBeCloseTo(179.9, 9);
    expect(b[2]).toBeCloseTo(-179.9, 9);
    expect(bboxContains(b, [179.95, 10])).toBe(true);
    expect(bboxContains(b, [-179.95, 10])).toBe(true);
    expect(bboxContains(b, [0, 10])).toBe(false);
    // Ordinary sets are unaffected.
    expect(bboxOf([[0, 0], [1, 2], [-1, 5]])).toEqual([-1, 0, 1, 5]);
  });
});