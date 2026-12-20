/**
 * `applyOverlays`'s change detection — the smoothness guarantee.
 *
 * The map re-fills its sources on every GPS fix (1 Hz, even at a standstill),
 * every zoom end and every style boot. Before the skip, each of those rebuilt
 * every FeatureCollection and handed it to `setData`, which serialises the
 * geometry into the render worker — for a provincial route, megabytes per
 * second, while the driver is dragging the map. The stutter was that.
 *
 * So the contract asserted here is narrow and important: **identical data is
 * never re-sent**, fresh-but-equal arrays included (the "already driven" line
 * is rebuilt from the same vertices every fix while a car waits at a light),
 * while anything that really changed goes to its own source and nothing else.
 * A style swap must re-fill the new sources even when the data is unchanged —
 * "nothing changed" must never leave a fresh style blank.
 *
 * Run with `npx vitest run test/mapoverlays.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  applyOverlays,
  accuracyCircleRing,
  alternateRoutesToGeoJSON,
  headingConeLengthM,
  locationToGeoJSON,
  pinToGeoJSON,
  savedPinsToGeoJSON,
  type OverlayInputs,
} from '../src/map/overlays';
import type { Map as MLMap } from 'maplibre-gl';
import { bearing, haversineM, type LatLng } from '../src/geo';

const OVERLAY_IDS = [
  'canopy-route',
  'canopy-route-alts',
  'canopy-route-travelled',
  'canopy-route-traffic',
  'canopy-maneuvers',
  'canopy-reports',
  'canopy-origin',
  'canopy-destination',
  'canopy-pin',
  'canopy-saved',
  'canopy-location',
];

/** A stub map: sources that count `setData` calls, and nothing else. */
function stubMap() {
  const calls = new Map<string, number>();
  const sources = new Map<string, { setData: (d: unknown) => void }>();
  const install = () => {
    calls.clear();
    sources.clear();
    for (const id of OVERLAY_IDS) {
      calls.set(id, 0);
      sources.set(id, { setData: () => calls.set(id, (calls.get(id) ?? 0) + 1) });
    }
  };
  install();
  const map = {
    getSource: (id: string) => sources.get(id),
    getZoom: () => 14,
  } as unknown as MLMap;
  return {
    map,
    calls,
    /** Replace every source with a fresh one — what `setStyle` does. */
    swap: install,
  };
}

function props(over: Partial<OverlayInputs> = {}): OverlayInputs {
  return {
    dataset: null,
    route: null,
    travelled: null,
    origin: null,
    destination: null,
    location: null,
    maneuverPoints: [],
    ...over,
  };
}

/** 60° north, one degree wide in longitude — a realistic driving scale. */
const A: LatLng = [12.5, 60.0];
const B: LatLng = [12.5005, 60.0004];
const C: LatLng = [12.5012, 60.0009];
const route = [A, B, C];

describe('applyOverlays skips unchanged data', () => {
  it('fills every source once on first sight', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, location: A, destination: C, origin: A }));
    for (const id of OVERLAY_IDS) expect(calls.get(id), id).toBe(1);
  });

  it('does not touch a source that already holds the same data', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, travelled: [A, B], location: A }));
    // Fresh arrays holding the same tuples: what a stationary car produces
    // every fix, since `travelled` is re-sliced from the route geometry.
    applyOverlays(map, props({ route: route.slice(), travelled: [A, B].slice(), location: A }));
    for (const id of OVERLAY_IDS) expect(calls.get(id), id).toBe(1);
  });

  it('treats freshly-allocated but equal coordinates as unchanged', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ origin: [12.5, 60.0], destination: [12.5012, 60.0009] }));
    applyOverlays(map, props({ origin: [12.5, 60.0], destination: [12.5012, 60.0009] }));
    expect(calls.get('canopy-origin')).toBe(1);
    expect(calls.get('canopy-destination')).toBe(1);
  });

  it('treats freshly-allocated but equal traffic spans as unchanged', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, traffic: [{ level: 'slow', path: [A, B] }] }));
    applyOverlays(map, props({ route, traffic: [{ level: 'slow', path: [A, B] }] }));
    expect(calls.get('canopy-route-traffic')).toBe(1);
    // A different level is a different claim and must be re-sent.
    applyOverlays(map, props({ route, traffic: [{ level: 'dense', path: [A, B] }] }));
    expect(calls.get('canopy-route-traffic')).toBe(2);
  });

  it('a new GPS fix updates the puck and only the puck', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, location: A }));
    applyOverlays(map, props({ route, location: B }));
    expect(calls.get('canopy-location')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
    // The absent destination is sent once on the first fill and then not
    // re-sent: "no destination" is data, and unchanged data is not re-sent.
    expect(calls.get('canopy-destination')).toBe(1);
  });

  it('a reroute re-sends the route without disturbing anything else', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, travelled: [A], location: A, destination: C }));
    applyOverlays(map, props({ route: [A, C], travelled: [A], location: A, destination: C }));
    expect(calls.get('canopy-route')).toBe(2);
    expect(calls.get('canopy-route-travelled')).toBe(1);
    expect(calls.get('canopy-destination')).toBe(1);
    expect(calls.get('canopy-location')).toBe(1);
  });

  it('a growing travelled line updates the travelled source', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, travelled: [A] }));
    applyOverlays(map, props({ route, travelled: [A, B] }));
    expect(calls.get('canopy-route-travelled')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
  });

  it('re-fills the new sources after a style swap, even with identical data', () => {
    const { map, calls, swap } = stubMap();
    applyOverlays(map, props({ route, location: A, destination: C }));
    swap();
    applyOverlays(map, props({ route, location: A, destination: C }));
    for (const id of OVERLAY_IDS) expect(calls.get(id), id).toBe(1);
  });

  it('is a no-op before the style has loaded', () => {
    // No sources yet: `getSource` answers undefined and the fill must not
    // throw or attempt any writes.
    const bare = {
      getSource: () => undefined,
      getZoom: () => 14,
    } as unknown as MLMap;
    expect(() => applyOverlays(bare, props({ route }))).not.toThrow();
  });

  it('re-sends canopy-location when locationAccuracy changes and skips when unchanged', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ location: A, locationAccuracy: 25 }));
    applyOverlays(map, props({ location: A, locationAccuracy: 25 }));
    expect(calls.get('canopy-location')).toBe(1);
    applyOverlays(map, props({ location: A, locationAccuracy: 60 }));
    expect(calls.get('canopy-location')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
  });

  it('skips unchanged alternateRoutes and re-sends only canopy-route-alts on change', () => {
    const { map, calls } = stubMap();
    const alts: LatLng[][] = [[A, C], [A, B, C]];
    applyOverlays(map, props({ route, alternateRoutes: alts }));
    // Freshly allocated arrays with identical coordinates must not re-send.
    applyOverlays(map, props({ route, alternateRoutes: [[[...A], [...C]], [[...A], [...B], [...C]]] }));
    expect(calls.get('canopy-route-alts')).toBe(1);
    expect(calls.get('canopy-route')).toBe(1);
    // Changing an alternate route re-sends only canopy-route-alts.
    applyOverlays(map, props({ route, alternateRoutes: [[B, C]] }));
    expect(calls.get('canopy-route-alts')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
    // Clearing alternates re-sends once, then skips repeated clears.
    applyOverlays(map, props({ route, alternateRoutes: null }));
    applyOverlays(map, props({ route, alternateRoutes: [] }));
    expect(calls.get('canopy-route-alts')).toBe(3);
  });

  it('skips unchanged selectedPin and re-sends only canopy-pin on change', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, selectedPin: [12.5, 60.0] }));
    applyOverlays(map, props({ route, selectedPin: [12.5, 60.0] }));
    expect(calls.get('canopy-pin')).toBe(1);
    expect(calls.get('canopy-route')).toBe(1);
    applyOverlays(map, props({ route, selectedPin: [12.5012, 60.0009] }));
    expect(calls.get('canopy-pin')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
    applyOverlays(map, props({ route, selectedPin: null }));
    applyOverlays(map, props({ route, selectedPin: null }));
    expect(calls.get('canopy-pin')).toBe(3);
  });

  it('skips unchanged savedPins and re-sends only canopy-saved on change', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ route, savedPins: [{ pos: A, label: 'Home', listId: 'fav' }] }));
    applyOverlays(map, props({ route, savedPins: [{ pos: [...A], label: 'Home', listId: 'fav' }] }));
    expect(calls.get('canopy-saved')).toBe(1);
    expect(calls.get('canopy-route')).toBe(1);
    applyOverlays(map, props({ route, savedPins: [{ pos: B, label: 'Work' }] }));
    expect(calls.get('canopy-saved')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
  });

  it('re-sends canopy-location when locationHeading changes and skips when unchanged', () => {
    const { map, calls } = stubMap();
    applyOverlays(map, props({ location: A, locationHeading: 90 }));
    applyOverlays(map, props({ location: A, locationHeading: 90 }));
    expect(calls.get('canopy-location')).toBe(1);
    applyOverlays(map, props({ location: A, locationHeading: 180 }));
    expect(calls.get('canopy-location')).toBe(2);
    expect(calls.get('canopy-route')).toBe(1);
  });
});

describe('alternateRoutesToGeoJSON', () => {
  it('returns an empty FeatureCollection for null, undefined, or empty input', () => {
    expect(alternateRoutesToGeoJSON(null)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(alternateRoutesToGeoJSON(undefined)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(alternateRoutesToGeoJSON([])).toEqual({ type: 'FeatureCollection', features: [] });
  });

  it('emits one LineString feature per route with its array index in properties', () => {
    const fc = alternateRoutesToGeoJSON([[A, B], [A, C]]);
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0]).toEqual({
      type: 'Feature',
      properties: { index: 0 },
      geometry: { type: 'LineString', coordinates: [A, B] },
    });
    expect(fc.features[1]).toEqual({
      type: 'Feature',
      properties: { index: 1 },
      geometry: { type: 'LineString', coordinates: [A, C] },
    });
  });

  it('skips degenerate routes with fewer than 2 points while preserving original indices', () => {
    const fc = alternateRoutesToGeoJSON([[A], [B, C]]);
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].properties).toEqual({ index: 1 });
  });
});

describe('pinToGeoJSON', () => {
  it('returns an empty FeatureCollection when no pin is selected', () => {
    expect(pinToGeoJSON(null)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(pinToGeoJSON(undefined)).toEqual({ type: 'FeatureCollection', features: [] });
  });

  it('emits a single Point feature for the selected pin', () => {
    const fc = pinToGeoJSON(B);
    expect(fc).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: B },
        },
      ],
    });
  });
});

describe('locationToGeoJSON — metre-scaled accuracy ring', () => {
  it('emits only a Point without accuracy property when accuracy is omitted', () => {
    const fc = locationToGeoJSON(A);
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].geometry.type).toBe('Point');
    expect(fc.features[0].properties).toEqual({});
  });

  it('emits a Point with accuracy and a true metre-scaled Polygon when accuracy is provided', () => {
    const radiusM = 50;
    const fc = locationToGeoJSON(A, radiusM);
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0].geometry.type).toBe('Point');
    expect(fc.features[0].properties).toEqual({ accuracy: radiusM });
    const poly = fc.features[1];
    expect(poly.geometry.type).toBe('Polygon');
    const ring = (poly.geometry as GeoJSON.Polygon).coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    for (const pt of ring) {
      const d = haversineM(A[0], A[1], pt[0], pt[1]);
      expect(d).toBeGreaterThan(radiusM * 0.98);
      expect(d).toBeLessThan(radiusM * 1.02);
    }
  });

  it('supports a Fix-shaped { pos, accuracy } location object', () => {
    const fc = locationToGeoJSON({ pos: A, accuracy: 20 });
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0].properties).toEqual({ accuracy: 20 });
  });

  it('falls back gracefully for non-positive or non-finite accuracy', () => {
    expect(locationToGeoJSON(A, 0).features).toHaveLength(1);
    expect(locationToGeoJSON(A, -10).features).toHaveLength(1);
    expect(locationToGeoJSON(A, Number.NaN).features).toHaveLength(1);
    expect(accuracyCircleRing(A, 30, 16)).toHaveLength(17);
  });
});

describe('locationToGeoJSON — directional heading cone', () => {
  it('emits a Polygon with role=heading pointing along heading when finite', () => {
    const fc = locationToGeoJSON(A, 25, 90);
    expect(fc.features).toHaveLength(3);
    expect(fc.features[0].properties).toEqual({ accuracy: 25 });
    const headingFeat = fc.features.find((f) => f.properties?.role === 'heading');
    expect(headingFeat).toBeDefined();
    expect(headingFeat?.geometry.type).toBe('Polygon');
    const ring = (headingFeat?.geometry as GeoJSON.Polygon).coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    // Tip point (index 2) is east of center when heading is 90°
    const tipBearing = bearing(A, ring[2]);
    expect(tipBearing).toBeCloseTo(90, 0);
  });

  it('omits the heading cone when heading is null, undefined, or non-finite', () => {
    expect(locationToGeoJSON(A, null, null).features).toHaveLength(1);
    expect(locationToGeoJSON(A, null, Number.NaN).features).toHaveLength(1);
    expect(locationToGeoJSON(A, null, Number.POSITIVE_INFINITY).features).toHaveLength(1);
  });

  it('scales the cone with zoom instead of a fixed 30 m', () => {
    // At lat 60, zoom 16: ~1.2 m/px × 40 px ≈ 48 m. Zoomed out it grows,
    // zoomed in it shrinks toward the 30 m floor — never a fixed length.
    const z16 = headingConeLengthM(60, 16, null);
    const z12 = headingConeLengthM(60, 12, null);
    const z18 = headingConeLengthM(60, 18, null);
    expect(z16).toBeGreaterThan(30);
    expect(z12).toBeGreaterThan(z16);
    expect(z18).toBeLessThan(z16);
    expect(z18).toBeGreaterThanOrEqual(30);
    // A poor fix (large accuracy) raises the floor.
    expect(headingConeLengthM(60, 18, 80)).toBeGreaterThanOrEqual(80);
    // No zoom: the old fallback, floored at accuracy.
    expect(headingConeLengthM(60, undefined, null)).toBe(30);
    expect(headingConeLengthM(60, undefined, 45)).toBe(45);
    // And it reaches the geometry: the tip sits ~1.15× the cone length out.
    const fc = locationToGeoJSON(A, null, 90, 16);
    const ring = (fc.features.find((f) => f.properties?.role === 'heading')?.geometry as GeoJSON.Polygon).coordinates[0];
    expect(haversineM(A[0], A[1], ring[2][0], ring[2][1])).toBeGreaterThan(headingConeLengthM(60, 16, null));
  });

  it('does not cache a source whose setData threw — the next pass retries it', () => {
    const calls = new Map<string, number>();
    let failRoute = true;
    const sources = new Map<string, { setData: (d: unknown) => void }>();
    for (const id of OVERLAY_IDS) {
      sources.set(id, {
        setData: () => {
          calls.set(id, (calls.get(id) ?? 0) + 1);
          if (id === 'canopy-route' && failRoute) throw new Error('style mid-swap');
        },
      });
    }
    const m = { getSource: (id: string) => sources.get(id), getZoom: () => 14 } as unknown as MLMap;
    applyOverlays(m, props({ route }));
    expect(calls.get('canopy-route')).toBe(1);
    // Still failing inputs cached? No: same inputs must be attempted again.
    applyOverlays(m, props({ route: route.slice() }));
    expect(calls.get('canopy-route')).toBe(2);
    failRoute = false;
    applyOverlays(m, props({ route }));
    expect(calls.get('canopy-route')).toBe(3);
    // Now it landed, so unchanged inputs skip again.
    applyOverlays(m, props({ route: route.slice() }));
    expect(calls.get('canopy-route')).toBe(3);
  });
});

describe('savedPinsToGeoJSON', () => {
  it('returns an empty FeatureCollection for null, undefined, or empty input', () => {
    expect(savedPinsToGeoJSON(null)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(savedPinsToGeoJSON(undefined)).toEqual({ type: 'FeatureCollection', features: [] });
    expect(savedPinsToGeoJSON([])).toEqual({ type: 'FeatureCollection', features: [] });
  });

  it('emits Point features with label and optional listId', () => {
    const fc = savedPinsToGeoJSON([
      { pos: A, label: 'Home', listId: 'fav' },
      { pos: B, label: 'Work' },
    ]);
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0]).toEqual({
      type: 'Feature',
      properties: { label: 'Home', listId: 'fav' },
      geometry: { type: 'Point', coordinates: A },
    });
    expect(fc.features[1]).toEqual({
      type: 'Feature',
      properties: { label: 'Work' },
      geometry: { type: 'Point', coordinates: B },
    });
  });
});
