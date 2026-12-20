import { describe, it, expect, vi, afterEach } from 'vitest';
import { estimateTraffic, routeWithTraffic } from '../src/nav/traffic';
import type { Route } from '../src/nav/valhalla';
import type { LatLng } from '../src/geo';

function makePoints(n: number): LatLng[] {
  return Array.from({ length: n }, (_, i) => [-114.07 + i * 0.001, 51.045]);
}

function makeRoute(
  geometry: LatLng[],
  maneuvers: Route['maneuvers'],
  units: 'km' | 'miles' = 'km',
): Route {
  return {
    geometry,
    legs: [{ geometry, maneuvers, summary: { length: 1, time: 60, min_lat: 51, min_lon: -114.1, max_lat: 51.1, max_lon: -114 } }],
    maneuvers,
    summary: { length: 1000, time: 60, min_lat: 51, min_lon: -114.1, max_lat: 51.1, max_lon: -114 },
    units,
    engine: 'valhalla',
  };
}

describe('estimateTraffic', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('classifies dense (<18 km/h), slow (<35 km/h), and free (>=35 km/h) from maneuver speed', () => {
    // 25 points -> 3 bins of 8: [0..8], [8..16], [16..24]
    const pts = makePoints(25);
    const route = makeRoute(pts, [
      // 1 km in 300s = 12 km/h -> dense
      { type: 1, instruction: 'Crawling', begin_shape_index: 0, end_shape_index: 8, length: 1, time: 300 },
      // 1 km in 144s = 25 km/h -> slow
      { type: 2, instruction: 'Moderate', begin_shape_index: 8, end_shape_index: 16, length: 1, time: 144 },
      // 1 km in 60s = 60 km/h -> free
      { type: 2, instruction: 'Clear', begin_shape_index: 16, end_shape_index: 24, length: 1, time: 60 },
    ]);

    const segs = estimateTraffic(route);
    expect(segs).toHaveLength(3);
    expect(segs.map((s) => s.level)).toEqual(['dense', 'slow', 'free']);
  });

  it('handles miles units properly when computing km/h thresholds', () => {
    const pts = makePoints(9);
    // 1 mile (1.609344 km) in 360s = 16.09 km/h -> dense
    const denseRoute = makeRoute(
      pts,
      [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 8, length: 1, time: 360 }],
      'miles',
    );
    expect(estimateTraffic(denseRoute)[0].level).toBe('dense');

    // 1 mile (1.609344 km) in 120s = 48.28 km/h -> free
    const freeRoute = makeRoute(
      pts,
      [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 8, length: 1, time: 120 }],
      'miles',
    );
    expect(estimateTraffic(freeRoute)[0].level).toBe('free');
  });

  it('falls back to unknown when maneuver timing or length is missing/zero', () => {
    const pts = makePoints(9);
    expect(estimateTraffic(makeRoute(pts, []))[0].level).toBe('unknown');
    expect(
      estimateTraffic(
        makeRoute(pts, [
          { type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 8, length: 1, time: 0 },
        ]),
      )[0].level,
    ).toBe('unknown');
    expect(
      estimateTraffic(
        makeRoute(pts, [
          { type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 8, length: 0, time: 60 },
        ]),
      )[0].level,
    ).toBe('unknown');
  });

  it('forwards mode: "now" as date_time: { type: 0 } in routeWithTraffic', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            trip: {
              units: 'km',
              summary: { length: 1, time: 120, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
              legs: [
                {
                  shape: 'oh`eBoh`eB',
                  maneuvers: [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 120 }],
                  summary: { length: 1, time: 120, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
                },
              ],
            },
          }),
        };
      }),
    );

    await routeWithTraffic([0, 0], [0.01, 0], {
      endpoint: 'https://example.test',
      offline: false,
      mode: 'now',
    });
    expect(sentBodies[0].date_time).toEqual({ type: 0 });

    await routeWithTraffic([0, 0], [0.01, 0], {
      endpoint: 'https://example.test',
      offline: false,
      mode: 'free',
    });
    expect(sentBodies[1].date_time).toBeUndefined();
  });

  it('never labels non-live timing as live, however large the saving', async () => {
    // Distinct alternates with diverging free-flow times prove the paths
    // differ, not that congestion was measured. Without mode:'now' (no
    // date_time sent) the verdict caps at 'estimated'.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({
        trip: {
          units: 'km',
          summary: { length: 1, time: 600, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
          legs: [{ maneuvers: [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 600 }], summary: { length: 1, time: 600, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 }, shape: 'oh`eBoh`eB' }],
        },
        // Real Valhalla spelling (verified live): `alternates`, each a `{trip}`.
        alternates: [{
          trip: {
            units: 'km',
            summary: { length: 1, time: 100, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
            legs: [{ maneuvers: [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 100 }], summary: { length: 1, time: 100, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 }, shape: 'oh`eBoh`fB' }],
          },
        }],
      }),
    })));
    const res = await routeWithTraffic([0, 0], [0.01, 0], {
      endpoint: 'https://example.test', offline: false,
    });
    expect(res).not.toBeNull();
    expect(res!.secondsSaved).toBeGreaterThan(60);
    expect(res!.confidence).toBe('estimated');
  });

  it('uses a non-overlapping tail bin aligned to BIN multiples (e.g. 12 points -> [0,8] + [8,11])', () => {
    const pts = makePoints(12);
    const route = makeRoute(pts, [
      // 0..8: 1 km in 300s = 12 km/h -> dense
      { type: 1, instruction: 'Slow start', begin_shape_index: 0, end_shape_index: 8, length: 1, time: 300 },
      // 8..11: 1 km in 60s = 60 km/h -> free
      { type: 2, instruction: 'Fast finish', begin_shape_index: 8, end_shape_index: 11, length: 1, time: 60 },
    ]);
    const segs = estimateTraffic(route);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toEqual({ from: pts[0], to: pts[8], level: 'dense' });
    expect(segs[1]).toEqual({ from: pts[8], to: pts[11], level: 'free' });
  });

  it('guards NaN route times so secondsSaved stays finite', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          trip: {
            units: 'km',
            summary: { length: 1, time: undefined, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
            legs: [
              {
                shape: 'oh`eBoh`eB',
                maneuvers: [{ type: 1, instruction: 'Go', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 120 }],
                summary: { length: 1, time: undefined, min_lat: 0, min_lon: 0, max_lat: 0, max_lon: 1 },
              },
            ],
          },
        }),
      })),
    );
    const res = await routeWithTraffic([0, 0], [0.01, 0], {
      endpoint: 'https://example.test',
      offline: false,
    });
    expect(res).not.toBeNull();
    expect(res!.secondsSaved).toBe(0);
    expect(Number.isFinite(res!.secondsSaved)).toBe(true);
  });
});
