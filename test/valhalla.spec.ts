/**
 * Valhalla /route client tests.
 *
 * `fetch` is stubbed; nothing here touches the network. The response fixture
 * mirrors Valhalla's documented shape semantics: a leg's `shape` is an encoded
 * polyline6 that *includes* the destination, and the last maneuver's
 * `end_shape_index` points at that final coordinate (size - 1).
 *
 * Run with `npx vitest run test/valhalla.spec.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildValhallaRequestBody, parseValhallaTrip, routeOnValhalla, speedLimitAt, speedLimitSegmentsFromTrace, valhallaStatus, RoutingError, VALHALLA_ENDPOINT } from '../src/nav/valhalla';
import { decodePolyline, formatDuration, type LatLng } from '../src/geo';

/** Precision-6 polyline encoder (Google's algorithm). */
function encode6(coords: LatLng[]): string {
  let out = '';
  let prevLat = 0;
  let prevLon = 0;
  const enc = (n: number) => {
    let v = n < 0 ? ~(n << 1) : n << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of coords) {
    const iLat = Math.round(lat * 1e6);
    const iLon = Math.round(lon * 1e6);
    enc(iLat - prevLat);
    enc(iLon - prevLon);
    prevLat = iLat;
    prevLon = iLon;
  }
  return out;
}

/** A realistic 7-point Detroit leg: three maneuvers, the last one "arrived". */
const LEG_SHAPE_PTS: LatLng[] = [
  [-83.0456, 42.3314],
  [-83.046, 42.3313],
  [-83.0465, 42.3312],
  [-83.047, 42.3311],
  [-83.0465, 42.331],
  [-83.0458, 42.3301],
  [-83.045, 42.3295],
];
const LEG_SHAPE = encode6(LEG_SHAPE_PTS);

const LEG_SUMMARY = {
  length: 0.42, time: 12.9,
  min_lat: 42.3295, min_lon: -83.047, max_lat: 42.3314, max_lon: -83.045,
};

const TRIP_JSON = {
  trip: {
    language: 'en-US',
    units: 'km',
    status: 0,
    status_message: 'Found route between points',
    summary: {
      length: 0.42, time: 12.9,
      min_lat: 42.3295, min_lon: -83.047, max_lat: 42.3314, max_lon: -83.045,
    },
    legs: [
      {
        maneuvers: [
          { type: 1, instruction: 'Drive southeast on Appleton.', street_names: ['Appleton'], begin_shape_index: 0, end_shape_index: 4, length: 0.21, time: 8.1 },
          { type: 2, instruction: 'Turn left onto RDivers St.', street_names: ['RDivers St'], begin_shape_index: 4, end_shape_index: 6, length: 0.21, time: 4.8 },
          { type: 4, instruction: 'You have arrived at your destination.', begin_shape_index: 6, end_shape_index: 6, length: 0, time: 0 },
        ],
        summary: LEG_SUMMARY,
        shape: LEG_SHAPE,
      },
    ],
  },
};

const FROM: LatLng = [-83.0456, 42.3314];
const TO: LatLng = [-83.045, 42.3295];

type FetchArgs = [string, RequestInit];
let fetchMock: ReturnType<typeof vi.fn>;

/** Install a fetch stub returning `body` with the given status. */
function respond(body: unknown, status = 200) {
  fetchMock.mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  return fetchMock;
}

function lastCall(): FetchArgs {
  const calls = fetchMock.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  // The route call, not the follow-up /trace_attributes enrichment (its
  // body carries a shape, not locations).
  const routeCalls = calls.filter((c) => String(c[0]).endsWith('/route'));
  return (routeCalls.length ? routeCalls[routeCalls.length - 1] : calls[calls.length - 1]) as FetchArgs;
}

function lastBody(): Record<string, any> {
  const [url, init] = lastCall();
  void url;
  return JSON.parse(String(init.body));
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('routeOnValhalla — request', () => {
  it('POSTs JSON to <endpoint>/route and identifies the client', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO });
    const [url, init] = lastCall();
    expect(url).toBe(`${VALHALLA_ENDPOINT}/route`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Client-Id']).toBe('canopy-nav');
  });

  it('strips a trailing slash from the endpoint', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO }, 'https://routing.example.com/');
    expect(lastCall()[0]).toBe('https://routing.example.com/route');
  });

  it('merges extra headers without losing the defaults', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO }, 'https://api.simplerouting.io/valhalla', {
      Authorization: 'Bearer secret-key',
    });
    const headers = lastCall()[1].headers as Record<string, string>;
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      'X-Client-Id': 'canopy-nav',
      Authorization: 'Bearer secret-key',
    });
  });

  it('sends both locations as breaks, with lat/lon swapped correctly', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO });
    expect(lastBody().locations).toEqual([
      { lat: 42.3314, lon: -83.0456, type: 'break' },
      { lat: 42.3295, lon: -83.045, type: 'break' },
    ]);
  });

  it('defaults to auto / km / en-US', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO });
    const body = lastBody();
    expect(body.costing).toBe('auto');
    expect(body.units).toBe('km');
    expect(body.language).toBe('en-US');
    expect(body.directions_options).toEqual({ units: 'km', language: 'en-US' });
  });

  it('passes costing, units and language through', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO, costing: 'bicycle', units: 'miles', language: 'fr-FR' });
    const body = lastBody();
    expect(body.costing).toBe('bicycle');
    expect(body.units).toBe('miles');
    expect(body.language).toBe('fr-FR');
    expect(body.directions_options).toEqual({ units: 'miles', language: 'fr-FR' });
  });

  it('asks for polyline6 and surface filters for auto', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO, costing: 'auto' });
    const body = lastBody();
    expect(body.shape_format).toBe('polyline6');
    // No edge.speed_limit: the /route serializer never emits it (verified
    // live); posted limits are fetched via /trace_attributes afterwards.
    expect(body.filters).toEqual({
      attributes: ['edge.surface', 'edge.access'],
      exclude_polygons: [],
    });
    expect(body.turn_lanes).toBe(true);
    expect(body.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0.5, ignore_closures: false },
    });
  });

  it('wires route avoidances into costing_options.auto and preserves defaults when omitted or false', () => {
    const base = buildValhallaRequestBody({ from: FROM, to: TO }, 'km');
    expect(base.filters).toEqual({
      attributes: ['edge.surface', 'edge.access'],
      exclude_polygons: [],
    });
    expect(base.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0.5, ignore_closures: false },
    });

    const explicitFalse = buildValhallaRequestBody(
      { from: FROM, to: TO, avoidTolls: false, avoidHighways: false, avoidFerries: false },
      'km',
    );
    expect(explicitFalse.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0.5, ignore_closures: false },
    });

    const tolls = buildValhallaRequestBody({ from: FROM, to: TO, avoidTolls: true }, 'km');
    expect(tolls.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0, ignore_closures: false },
    });

    const highways = buildValhallaRequestBody({ from: FROM, to: TO, avoidHighways: true }, 'km');
    expect(highways.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0.5, ignore_closures: false, use_highways: 0 },
    });

    const ferries = buildValhallaRequestBody({ from: FROM, to: TO, avoidFerries: true }, 'km');
    expect(ferries.costing_options).toEqual({
      auto: { use_roads: 0.95, use_tolls: 0.5, ignore_closures: false, use_ferry: 0 },
    });

    const all = buildValhallaRequestBody(
      { from: FROM, to: TO, avoidTolls: true, avoidHighways: true, avoidFerries: true },
      'km',
    );
    expect(all.costing_options).toEqual({
      auto: {
        use_roads: 0.95,
        use_tolls: 0,
        ignore_closures: false,
        use_highways: 0,
        use_ferry: 0,
      },
    });
  });

  it('omits filters / costing_options for non-auto costing while emitting shape_format polyline6', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO, costing: 'pedestrian' });
    const body = lastBody();
    expect(body.shape_format).toBe('polyline6');
    expect(body.filters).toBeUndefined();
    expect(body.costing_options).toBeUndefined();
  });

  it('encodes avoid polygons as polyline6 exclude_polygons', async () => {
    respond(TRIP_JSON);
    const avoid: LatLng[][] = [
      [[-83.046, 42.331], [-83.046, 42.3312], [-83.0458, 42.3312]],
    ];
    await routeOnValhalla({ from: FROM, to: TO, avoid });
    const polys = lastBody().exclude_polygons;
    expect(polys).toHaveLength(1);
    expect(polys[0].type).toBe('polyline');
    expect(decodePolyline(polys[0].shape, 6)).toEqual(avoid[0]);
  });

  it('omits exclude_polygons when no avoid lines are given', async () => {
    respond(TRIP_JSON);
    await routeOnValhalla({ from: FROM, to: TO, avoid: [] });
    expect(lastBody().exclude_polygons).toBeUndefined();
  });

  it('inserts waypoints between origin and destination with type break', () => {
    const wp1: LatLng = [-83.0462, 42.3311];
    const wp2: LatLng = [-83.0455, 42.3302];
    const body = buildValhallaRequestBody(
      { from: FROM, to: TO, waypoints: [wp1, wp2] },
      'km',
    );
    expect(body.locations).toEqual([
      { lat: FROM[1], lon: FROM[0], type: 'break' },
      { lat: wp1[1], lon: wp1[0], type: 'break' },
      { lat: wp2[1], lon: wp2[0], type: 'break' },
      { lat: TO[1], lon: TO[0], type: 'break' },
    ]);
  });

  it('omits costing_options.auto for pedestrian and bicycle modes', () => {
    const bike = buildValhallaRequestBody(
      { from: FROM, to: TO, costing: 'bicycle', avoidTolls: true, avoidHighways: true },
      'km',
    );
    expect(bike.costing).toBe('bicycle');
    expect(bike.costing_options).toBeUndefined();

    const walk = buildValhallaRequestBody(
      { from: FROM, to: TO, costing: 'pedestrian', avoidFerries: true },
      'km',
    );
    expect(walk.costing).toBe('pedestrian');
    expect(walk.costing_options).toBeUndefined();
  });

  it('includes alternates only when positive, finite, and without waypoints', () => {
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: 2 }, 'km').alternates).toBe(2);
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: 2.9 }, 'km').alternates).toBe(2);
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: 0.5 }, 'km').alternates).toBeUndefined();
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: 0 }, 'km').alternates).toBeUndefined();
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: Number.NaN }, 'km').alternates).toBeUndefined();
    expect(buildValhallaRequestBody({ from: FROM, to: TO, alternates: Number.POSITIVE_INFINITY }, 'km').alternates).toBeUndefined();
    expect(buildValhallaRequestBody({ from: FROM, to: TO }, 'km').alternates).toBeUndefined();
    expect(
      buildValhallaRequestBody({ from: FROM, to: TO, waypoints: [[-83.046, 42.331]], alternates: 2 }, 'km').alternates,
    ).toBeUndefined();
    expect(
      buildValhallaRequestBody({ from: FROM, to: TO, waypoints: [], alternates: 2 }, 'km').alternates,
    ).toBe(2);
  });
});

describe('routeOnValhalla — response parsing', () => {
  it('decodes the leg geometry from polyline6', async () => {
    respond(TRIP_JSON);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    const decoded = decodePolyline(LEG_SHAPE, 6);
    expect(route.geometry.slice(0, decoded.length)).toEqual(decoded);
    expect(route.geometry[0]).toEqual(LEG_SHAPE_PTS[0]);
    expect(route.geometry[decoded.length - 1]).toEqual(LEG_SHAPE_PTS[LEG_SHAPE_PTS.length - 1]);
  });

  it('returns exactly the decoded shape, with no duplicated last point', async () => {
    // Valhalla's `shape` already contains the destination, and the last
    // maneuver's end_shape_index is that coordinate's index. Appending it again
    // produced a zero-length final segment for every consumer downstream.
    respond(TRIP_JSON);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    const decoded = decodePolyline(LEG_SHAPE, 6);
    expect(route.geometry).toEqual(decoded);
    // every coordinate distinct => no zero-length segment anywhere
    expect(new Set(route.geometry.map((p) => p.join(','))).size).toBe(decoded.length);
    // the arrival maneuver's end index lands exactly on the final point
    const last = route.maneuvers[route.maneuvers.length - 1];
    expect(route.geometry[last.end_shape_index]).toEqual(LEG_SHAPE_PTS[LEG_SHAPE_PTS.length - 1]);
  });

  it('exposes maneuvers, summary, units and engine', async () => {
    respond(TRIP_JSON);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.maneuvers).toEqual(TRIP_JSON.trip.legs[0].maneuvers);
    expect(route.maneuvers).toHaveLength(3);
    // summary.length is normalised to METRES regardless of the requested units,
    // because every consumer (formatDistance, traffic, ETA) treats a length as
    // metres. Previously a km response passed 0.42 straight through and the
    // preview rendered "Distance 0 m".
    expect(route.summary).toEqual({ ...TRIP_JSON.trip.summary, length: 0.42 * 1000 });
    expect(route.units).toBe('km');
    expect(route.engine).toBe('valhalla');
    expect(route.legs).toHaveLength(1);
    expect(route.legs[0].maneuvers).toHaveLength(3);
    expect(route.legs[0].summary).toEqual(LEG_SUMMARY);
  });

  it("prefers the server's units over the requested ones", async () => {
    respond({ ...TRIP_JSON, trip: { ...TRIP_JSON.trip, units: 'miles' } });
    const route = await routeOnValhalla({ from: FROM, to: TO, units: 'km' });
    expect(route.units).toBe('miles');
  });

  it('falls back to the trip summary when the leg summary is missing', async () => {
    const json = JSON.parse(JSON.stringify(TRIP_JSON));
    delete json.trip.summary;
    respond(json);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.summary).toEqual({ ...LEG_SUMMARY, length: LEG_SUMMARY.length * 1000 });
  });

  it('falls back to the requested units when the server omits units', async () => {
    const json = JSON.parse(JSON.stringify(TRIP_JSON));
    delete json.trip.units;
    respond(json);
    const route = await routeOnValhalla({ from: FROM, to: TO, units: 'miles' });
    expect(route.units).toBe('miles');
  });

  it('leaves a leg with no maneuvers untouched', async () => {
    const json = JSON.parse(JSON.stringify(TRIP_JSON));
    json.trip.legs[0].maneuvers = [];
    respond(json);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.maneuvers).toEqual([]);
    expect(route.geometry).toHaveLength(decodePolyline(LEG_SHAPE, 6).length);
  });

  it('ignores an end_shape_index past the end of the shape', async () => {
    const json = JSON.parse(JSON.stringify(TRIP_JSON));
    json.trip.legs[0].maneuvers[2].end_shape_index = 99;
    respond(json);
    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.geometry).toHaveLength(decodePolyline(LEG_SHAPE, 6).length);
  });

  it('normalises summary.length to metres for both unit systems using resolved units', async () => {
    // A km response and a miles response must both land in metres, or the
    // distance shown to the driver depends on which provider answered.
    respond(TRIP_JSON);
    const km = await routeOnValhalla({ from: FROM, to: TO, units: 'km' });
    respond({ ...TRIP_JSON, trip: { ...TRIP_JSON.trip, units: 'miles' } });
    const mi = await routeOnValhalla({ from: FROM, to: TO, units: 'miles' });
    // Even if km was requested, a server replying in miles must be converted as miles.
    respond({ ...TRIP_JSON, trip: { ...TRIP_JSON.trip, units: 'miles' } });
    const serverMiles = await routeOnValhalla({ from: FROM, to: TO, units: 'km' });
    // the fixture's summary says 0.42; 0.42 km = 420 m, 0.42 mi = 675.9 m
    expect(km.summary.length).toBeCloseTo(420, 6);
    expect(mi.summary.length).toBeCloseTo(0.42 * 1609.344, 6);
    expect(serverMiles.summary.length).toBeCloseTo(0.42 * 1609.344, 6);
  });

  it('concatenates every leg into route.geometry', async () => {
    // `geometry: legs[0].geometry` drops every later leg, so a via-point trip
    // renders and routes on a truncated line.
    const leg2 = {
      maneuvers: [{ type: 1, instruction: 'Arrive.', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 1 }],
      summary: { ...LEG_SUMMARY, min_lon: -83.04 },
      shape: encode6([[-83.04, 42.32], [-83.03, 42.31]]),
    };
    respond({ trip: { ...TRIP_JSON.trip, legs: [TRIP_JSON.trip.legs[0], leg2] } });
    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.legs).toHaveLength(2);
    expect(route.maneuvers).toHaveLength(4);
    expect(route.maneuvers.slice(0, 3)).toEqual(route.legs[0].maneuvers);
    expect(route.maneuvers[3]).toEqual({
      ...leg2.maneuvers[0],
      begin_shape_index: 7,
      end_shape_index: 8,
    });
    // every coordinate of every leg reaches the drawn route
    expect(route.geometry.some((p) => p[0] === -83.03 || p[0] === -83.04)).toBe(true);
  });

  it('flattens maneuvers across multi-leg waypoint routes with deduplicated break offsets', async () => {
    // Leg 0 has 7 points (indices 0..6), ending at [-83.045, 42.3295].
    // Leg 1 starts at [-83.045, 42.3295] (shared break -> offset 6) and has 3 points (indices 6..8).
    // Leg 2 starts at [-83.035, 42.325] (shared break -> offset 8) and has 2 points (indices 8..9).
    const leg1Pts: LatLng[] = [
      [-83.045, 42.3295],
      [-83.04, 42.327],
      [-83.035, 42.325],
    ];
    const leg2Pts: LatLng[] = [
      [-83.035, 42.325],
      [-83.03, 42.322],
    ];
    const leg1 = {
      maneuvers: [
        { type: 1, instruction: 'Continue on Woodward Ave.', begin_shape_index: 0, end_shape_index: 1, length: 0.5, time: 30 },
        { type: 2, instruction: 'Turn right onto Jefferson Ave.', begin_shape_index: 1, end_shape_index: 2, length: 0.4, time: 25 },
      ],
      summary: LEG_SUMMARY,
      shape: encode6(leg1Pts),
    };
    const leg2 = {
      maneuvers: [
        { type: 1, instruction: 'Head east toward destination.', begin_shape_index: 0, end_shape_index: 1, length: 0.3, time: 20 },
        { type: 4, instruction: 'You have arrived at your final destination.', begin_shape_index: 1, end_shape_index: 1, length: 0, time: 0 },
      ],
      summary: LEG_SUMMARY,
      shape: encode6(leg2Pts),
    };

    respond({ trip: { ...TRIP_JSON.trip, legs: [TRIP_JSON.trip.legs[0], leg1, leg2] } });
    const route = await routeOnValhalla({
      from: FROM,
      to: [-83.03, 42.322],
      waypoints: [[-83.045, 42.3295], [-83.035, 42.325]],
    });

    // Total stitched points: 7 + (3 - 1) + (2 - 1) = 10 points (indices 0..9)
    expect(route.geometry).toHaveLength(10);
    // Total maneuvers: 3 + 2 + 2 = 7
    expect(route.maneuvers).toHaveLength(7);

    // Leg 0 maneuvers keep indices 0..6
    expect(route.maneuvers[0].begin_shape_index).toBe(0);
    expect(route.maneuvers[0].end_shape_index).toBe(4);
    expect(route.maneuvers[2].begin_shape_index).toBe(6);
    expect(route.maneuvers[2].end_shape_index).toBe(6);

    // Leg 1 maneuvers are offset by 6 (shared break point)
    expect(route.maneuvers[3].instruction).toBe('Continue on Woodward Ave.');
    expect(route.maneuvers[3].begin_shape_index).toBe(6);
    expect(route.maneuvers[3].end_shape_index).toBe(7);
    expect(route.geometry[route.maneuvers[3].begin_shape_index]).toEqual(leg1Pts[0]);
    expect(route.geometry[route.maneuvers[3].end_shape_index]).toEqual(leg1Pts[1]);

    expect(route.maneuvers[4].instruction).toBe('Turn right onto Jefferson Ave.');
    expect(route.maneuvers[4].begin_shape_index).toBe(7);
    expect(route.maneuvers[4].end_shape_index).toBe(8);
    expect(route.geometry[route.maneuvers[4].end_shape_index]).toEqual(leg1Pts[2]);

    // Leg 2 maneuvers are offset by 8 (shared break point)
    expect(route.maneuvers[5].instruction).toBe('Head east toward destination.');
    expect(route.maneuvers[5].begin_shape_index).toBe(8);
    expect(route.maneuvers[5].end_shape_index).toBe(9);
    expect(route.geometry[route.maneuvers[5].begin_shape_index]).toEqual(leg2Pts[0]);
    expect(route.geometry[route.maneuvers[5].end_shape_index]).toEqual(leg2Pts[1]);

    expect(route.maneuvers[6].instruction).toBe('You have arrived at your final destination.');
    expect(route.maneuvers[6].begin_shape_index).toBe(9);
    expect(route.maneuvers[6].end_shape_index).toBe(9);
    expect(route.geometry[route.maneuvers[6].end_shape_index]).toEqual(leg2Pts[1]);
  });

  it('joins consecutive legs without inventing or losing coordinates', async () => {
    // Real legs meet at the break coordinate, so leg 2 starts where leg 1
    // ended. This fixture deliberately makes them differ, to prove the join only
    // removes a genuine repeat: a real gap must not be papered over by silently
    // discarding a coordinate.
    const leg2 = {
      maneuvers: [{ type: 1, instruction: 'Arrive.', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 1 }],
      summary: LEG_SUMMARY,
      shape: encode6([[-83.045, 42.3295], [-83.04, 42.32]]), // starts at leg 1's end
    };
    respond({ trip: { ...TRIP_JSON.trip, legs: [TRIP_JSON.trip.legs[0], leg2] } });
    const route = await routeOnValhalla({ from: FROM, to: TO });

    // one copy of the shared break survives, and nothing else is lost
    expect(route.geometry).toEqual([
      ...route.legs[0].geometry.slice(0, -1),
      ...route.legs[1].geometry,
    ]);
  });

  it('keeps both endpoints when the legs do not actually meet', async () => {
    const leg2 = {
      maneuvers: [{ type: 1, instruction: 'Arrive.', begin_shape_index: 0, end_shape_index: 1, length: 1, time: 1 }],
      summary: LEG_SUMMARY,
      shape: encode6([[-83.04, 42.32], [-83.03, 42.31]]),
    };
    respond({ trip: { ...TRIP_JSON.trip, legs: [TRIP_JSON.trip.legs[0], leg2] } });
    const route = await routeOnValhalla({ from: FROM, to: TO });

    // leg 1 ends at [-83.045, 42.3295] and leg 2 starts at [-83.04, 42.32];
    // nothing coincides, so every coordinate must survive
    expect(route.geometry.length).toBe(
      route.legs[0].geometry.length + route.legs[1].geometry.length,
    );
    expect(route.geometry.at(-2)).toEqual([-83.04, 42.32]);
    expect(route.geometry.at(-1)).toEqual([-83.03, 42.31]);
  });
});

describe('speedLimitAt & maneuver speedLimitKph', () => {
  it('attaches speedLimitKph from maneuver speed_limit and resolves via speedLimitAt', () => {
    const json = structuredClone(TRIP_JSON) as any;
    json.trip.legs[0].maneuvers[0].speed_limit = 50;
    json.trip.legs[0].maneuvers[1].speed_limit = 80;
    const route = parseValhallaTrip(json, 'km');

    expect(route.maneuvers[0].speedLimitKph).toBe(50);
    expect(route.maneuvers[1].speedLimitKph).toBe(80);
    expect(route.maneuvers[2].speedLimitKph).toBeUndefined();

    expect(speedLimitAt(route, 0)).toBe(50);
    expect(speedLimitAt(route, 3)).toBe(50);
    expect(speedLimitAt(route, 5)).toBe(80);
    expect(speedLimitAt(route, 6)).toBe(80);
    expect(speedLimitAt(route, -1)).toBeUndefined();
    expect(speedLimitAt(route, 99)).toBeUndefined();
  });

  it('prefers leg edge speed_limit when present and converts miles to km/h', () => {
    const json = structuredClone(TRIP_JSON) as any;
    json.trip.units = 'miles';
    json.trip.legs[0].edges = [
      { begin_shape_index: 0, end_shape_index: 2, speed_limit: 30 },
      { begin_shape_index: 3, end_shape_index: 6, speed_limit: 50 },
    ];
    const route = parseValhallaTrip(json, 'miles');

    expect(speedLimitAt(route, 1)).toBe(Math.round(30 * 1.609344));
    expect(speedLimitAt(route, 4)).toBe(Math.round(50 * 1.609344));
  });

  it('parses the real `alternates: [{trip}]` wrapper (verified live)', () => {
    const json = structuredClone(TRIP_JSON) as any;
    json.alternates = [{ trip: structuredClone(TRIP_JSON.trip) }];
    const route = parseValhallaTrip(json, 'km');
    expect(route.alternates).toHaveLength(1);
    expect(route.alternates![0].geometry.length).toBe(route.geometry.length);
  });

  it('maps trace edges onto route-length spans, merging and scaling', () => {
    // Straight 1°-of-latitude geometry (~111.2 km) so spans are computable:
    // trace edges total 100 km, so boundaries scale by routeM/100000.
    const geometry: LatLng[] = [[0, 0], [0, 1]];
    const trace = {
      edges: [
        { length: 0.5, speed_limit: 48 },
        { length: 0.5, speed_limit: 48 },
        { length: 49, speed_limit: 80 },
        { length: 50, speed_limit: 255 }, // unlimited sentinel: dropped
      ],
    };
    const spans = speedLimitSegmentsFromTrace(trace, geometry);
    expect(spans).toHaveLength(2);
    expect(spans[0].kph).toBe(48);
    expect(spans[0].fromM).toBe(0);
    expect(spans[0].toM).toBeCloseTo(1000 * (111195 / 100000), 0);
    expect(spans[1].kph).toBe(80);
    expect(spans[1].fromM).toBeCloseTo(spans[0].toM, 6);

    expect(speedLimitSegmentsFromTrace(null, geometry)).toEqual([]);
    expect(speedLimitSegmentsFromTrace({ edges: [] }, geometry)).toEqual([]);
    expect(speedLimitSegmentsFromTrace(trace, [[0, 0]])).toEqual([]);
  });

  it('speedLimitAt resolves trace spans by shape index', () => {
    const route = parseValhallaTrip(TRIP_JSON, 'km');
    const total = route.geometry.length;
    route.speedLimitSegments = [
      { fromM: 0, toM: 1, kph: 30 },
      { fromM: 1, toM: Number.MAX_SAFE_INTEGER, kph: 90 },
    ];
    expect(speedLimitAt(route, 0)).toBe(30);
    expect(speedLimitAt(route, total - 1)).toBe(90);
  });

  it('routeOnValhalla enriches auto routes from /trace_attributes, best-effort', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).endsWith('/trace_attributes')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            edges: [
              { length: 0.21, speed_limit: 48 },
              { length: 0.21, speed_limit: 48 },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => structuredClone(TRIP_JSON) };
    }));
    const route = await routeOnValhalla({ from: FROM, to: TO, costing: 'auto' });
    expect(urls.some((u) => u.endsWith('/route'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/trace_attributes'))).toBe(true);
    expect(route.speedLimitSegments).toHaveLength(1);
    expect(route.speedLimitSegments![0].kph).toBe(48);
    expect(speedLimitAt(route, 0)).toBe(48);
  });

  it('routeOnValhalla does not trace for non-auto costing', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => structuredClone(TRIP_JSON) };
    }));
    await routeOnValhalla({ from: FROM, to: TO, costing: 'pedestrian' });
    expect(urls.some((u) => u.endsWith('/trace_attributes'))).toBe(false);
  });

  it('returns undefined gracefully when speed limit data is absent or zero', () => {
    const route = parseValhallaTrip(TRIP_JSON, 'km');
    expect(speedLimitAt(route, 0)).toBeUndefined();
    expect(speedLimitAt(route, 4)).toBeUndefined();

    const zeroJson = structuredClone(TRIP_JSON) as any;
    zeroJson.trip.legs[0].maneuvers[0].speed_limit = 0;
    const zeroRoute = parseValhallaTrip(zeroJson, 'km');
    expect(zeroRoute.maneuvers[0].speedLimitKph).toBeUndefined();
    expect(speedLimitAt(zeroRoute, 0)).toBeUndefined();
  });
});

describe('routeOnValhalla — errors', () => {
  /**
   * The driver-facing message and the server's own words are *different
   * strings*, deliberately.
   *
   * This test used to assert that Valhalla's error text reached the user
   * verbatim, which is how a red card reading
   *
   *   > Path distance exceeds the max distance limit: 1500000 meters.
   *
   * got shipped and verified — an upstream developer's sentence about an
   * implementation limit, naming no place and no action. `message` is now what
   * the driver reads; `detail` keeps the raw text for the engine trace.
   */
  it('translates a documented error_code and keeps the raw text as detail', async () => {
    respond({ error: 'Path distance exceeds the max distance limit: 1500000 meters.', error_code: 154 }, 400);
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.name).toBe('RoutingError');
    expect(err.status).toBe(400);
    // Actionable, and no longer an upstream sentence.
    expect(err.message).toMatch(/longer than the routing server will plan/i);
    expect(err.message).not.toMatch(/1500000/);
    expect(err.message).not.toMatch(/max distance limit/i);
    // The raw text survives, for the trace.
    expect(err.detail).toBe('Path distance exceeds the max distance limit: 1500000 meters.');
  });

  it('falls back to a phrase match when the server sends no error_code', async () => {
    respond({ error: 'No path could be found for the requested locations.' }, 400);
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err.message).toMatch(/No route found/i);
    expect(err.message).not.toMatch(/could be found for the requested locations/i);
    expect(err.detail).toBe('No path could be found for the requested locations.');
  });

  it('honours status_code when error_code is absent', async () => {
    respond({ error: 'Origin / destination point is not routable', status_code: 442 }, 400);
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err.message).toMatch(/could not find a road to snap the start or destination/i);
  });

  it('never echoes an unrecognised upstream string verbatim', async () => {
    respond({ error: 'STACK OVERFLOW in loki_worker.cc:4123' }, 500);
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err.message).toMatch(/HTTP 500/);
    expect(err.message).not.toMatch(/loki_worker/);
    expect(err.detail).toBe('STACK OVERFLOW in loki_worker.cc:4123');
  });

  it('keeps a 5xx status for retry decisions', async () => {
    respond({ error: 'internal error' }, 503);
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err.status).toBe(503);
  });

  it('says what happened when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(routeOnValhalla({ from: FROM, to: TO })).rejects.toThrow('HTTP 502');
  });

  it('says what happened when the body has no error field', async () => {
    respond({ unexpected: true }, 400);
    await expect(routeOnValhalla({ from: FROM, to: TO })).rejects.toThrow('HTTP 400');
  });

  it('reports a readable message when the network is unreachable', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toBe('Could not reach the routing server — check your connection');
    expect(err.status).toBeUndefined();
  });

  it('reports the same message when fetch rejects with a non-Error', async () => {
    fetchMock.mockRejectedValue('kaboom');
    await expect(routeOnValhalla({ from: FROM, to: TO })).rejects.toThrow(
      'Could not reach the routing server — check your connection',
    );
  });

  it('rejects when the trip has no legs', async () => {
    respond({ trip: { legs: [] } });
    await expect(routeOnValhalla({ from: FROM, to: TO })).rejects.toThrow(
      'Route not found between the selected points',
    );
  });

  it('rejects when the response has no trip at all', async () => {
    respond({ error: 'bad request' });
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toBe('Route not found between the selected points');
    expect(err.status).toBeUndefined();
  });
});

/**
 * A payload that is missing something, rather than one that is malformed.
 *
 * Every case here reached the driver as either `NaN hr NaN min` or an internal
 * message about an object being undefined. The mechanism is the same in both:
 * `undefined` in arithmetic fails *quietly*, because every comparison against it
 * is false, so the value falls through the branches and prints itself. A refusal
 * is the only thing that reports it.
 */
describe('routeOnValhalla — a response that is missing what it needs', () => {
  /** `TRIP_JSON` with `patch` applied to the trip summary. */
  function withSummary(patch: Record<string, unknown>): unknown {
    const clone = structuredClone(TRIP_JSON) as typeof TRIP_JSON;
    Object.assign(clone.trip.summary, patch);
    return clone;
  }

  it('refuses a response with no summary anywhere, naming the cause', async () => {
    const body = structuredClone(TRIP_JSON) as any;
    delete body.trip.summary;
    delete body.trip.legs[0].summary;
    respond(body);

    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toMatch(/no summary/i);
    expect(err.message).toMatch(/unknown/i);
    // The engine trace keeps the specific cause; the headline stays actionable.
    expect(err.detail).toMatch(/summary/i);
  });

  it('refuses an unreadable length rather than reporting a distance of nothing', async () => {
    respond(withSummary({ length: undefined }));

    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toMatch(/unreadable distance/i);
    expect(err.detail).toMatch(/length/);
  });

  it('refuses a negative length', async () => {
    respond(withSummary({ length: -3 }));
    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toMatch(/unreadable distance/i);
  });

  it('keeps a missing time missing, so no duration is claimed', async () => {
    // A summary with a length and no time. Before this, `summary.time` was
    // `undefined` and the ETA bar printed `NaN hr NaN min`.
    respond(withSummary({ time: undefined }));

    const route = await routeOnValhalla({ from: FROM, to: TO });
    expect(route.geometry).toHaveLength(LEG_SHAPE_PTS.length);
    // The geometry is good and the trip is worth showing; only the ETA is absent.
    expect(route.summary.time).toBeNaN();
    expect(formatDuration(route.summary.time)).toBe('—');
  });

  it('treats a missing maneuvers array as no maneuvers, not as undefined', async () => {
    const body = structuredClone(TRIP_JSON) as any;
    delete body.trip.legs[0].maneuvers;
    respond(body);

    const route = await routeOnValhalla({ from: FROM, to: TO });
    // The guidance model walks this as an array; `undefined` there is a crash.
    expect(route.maneuvers).toEqual([]);
  });

  it('refuses a truncated shape rather than drawing a route to the wrong place', async () => {
    const body = structuredClone(TRIP_JSON) as any;
    // One character short of a complete final longitude.
    body.trip.legs[0].shape = LEG_SHAPE.slice(0, -1);
    respond(body);

    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toMatch(/incomplete route/i);
    expect(err.detail).toMatch(/malformed/i);
  });

  it('reports a body that stops part-way through JSON as a cut-off reply', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    });

    const err = await routeOnValhalla({ from: FROM, to: TO }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    // Not "Unexpected end of JSON input": that is a sentence about the HTTP
    // client's internals, for a failure whose cause is a transfer that stopped.
    expect(err.message).toMatch(/cut short/i);
    expect(err.detail).toMatch(/JSON/i);
  });
});

describe('valhallaStatus', () => {
  it('reports the version from /status', async () => {
    respond({ version: '3.5.1', tileset_last_modified: 1700000000, has_tiles: true });
    expect(await valhallaStatus('https://valhalla.example.com')).toEqual({ ok: true, version: '3.5.1' });
    const [url, init] = lastCall();
    expect(url).toBe('https://valhalla.example.com/status');
    expect((init.headers as Record<string, string>)['X-Client-Id']).toBe('canopy-nav');
    expect(init.body).toBeUndefined();
  });

  it('omits version when the server does not report one', async () => {
    respond({ has_tiles: true });
    expect(await valhallaStatus()).toEqual({ ok: true, version: undefined });
  });

  it('reports ok: false for a non-2xx response', async () => {
    respond({ error: 'nope' }, 404);
    expect(await valhallaStatus()).toEqual({ ok: false, reason: 'The server answered HTTP 404' });
  });

  it('reports ok: false when the request throws', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await valhallaStatus()).toEqual({ ok: false, reason: 'The address could not be reached' });
  });

  it('reports ok: false when the body is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    });
    expect(await valhallaStatus()).toEqual({
      ok: false, reason: 'The server sent an answer this app cannot read',
    });
  });

  it('defaults to the FOSSGIS endpoint and strips a trailing slash', async () => {
    respond({ version: '3.5.1' });
    await valhallaStatus(`${VALHALLA_ENDPOINT}/`);
    expect(lastCall()[0]).toBe(`${VALHALLA_ENDPOINT}/status`);
  });
});

describe('multimodal transit & live traffic date_time', () => {
  it('supports multimodal costing without emitting costing_options.auto, omits alternates, and defaults date_time to now', () => {
    const body = buildValhallaRequestBody(
      { from: FROM, to: TO, costing: 'multimodal', alternates: 3, avoidTolls: true, avoidHighways: true },
      'km',
    );
    expect(body.costing).toBe('multimodal');
    expect(body.shape_format).toBe('polyline6');
    expect(body.costing_options).toBeUndefined();
    expect(body.filters).toBeUndefined();
    expect(body.alternates).toBeUndefined();
    expect(body.date_time).toEqual({ type: 0 });

    const freeMultimodal = buildValhallaRequestBody(
      { from: FROM, to: TO, costing: 'multimodal', trafficMode: 'free' },
      'km',
    );
    expect(freeMultimodal.date_time).toBeUndefined();
  });

  it('emits date_time: { type: 0 } only when trafficMode === "now"', () => {
    const nowBody = buildValhallaRequestBody({ from: FROM, to: TO, trafficMode: 'now' }, 'km');
    expect(nowBody.date_time).toEqual({ type: 0 });

    const freeBody = buildValhallaRequestBody({ from: FROM, to: TO, trafficMode: 'free' }, 'km');
    expect(freeBody.date_time).toBeUndefined();

    const defaultBody = buildValhallaRequestBody({ from: FROM, to: TO }, 'km');
    expect(defaultBody.date_time).toBeUndefined();
  });
});