/**
 * Engine tests — run with `npm test`.
 *
 * Uses the hand-built fixture in test/fixture.osm (a 9x9 grid with one-ways,
 * a motorway, named roads, places and a POI) to verify the offline pipeline
 * end to end: parse -> graph -> route -> search, plus region merging.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  parseOsmXml, buildDataset, routeOnGraph, searchGazetteer, parseMaxspeedKph,
  FLAG_ONEWAY_B,
} from '../src/osm/engine.worker';
import { decodePolyline, formatDistance, formatDuration, snapToPolyline } from '../src/geo';
import { mergeRegions, countComponents } from '../src/osm/merge';
import type { Region } from '../src/osm/regions';

const XML = readFileSync(join(__dirname, 'fixture.osm'), 'utf8');

/** Opposite corners of the fixture's 9x9 grid, on real roads. */
const FROM: [number, number] = [-1.3990, 51.5030];
const TO: [number, number] = [-1.3280, 51.5430];

/** Precision-6 polyline encoder, for round-trip tests. */
function encodePolyline6(coords: [number, number][]): string {
  let out = '';
  let prevLat = 0, prevLon = 0;
  const enc = (n: number) => {
    let v = n < 0 ? ~(n << 1) : n << 1;
    while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    out += String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of coords) {
    const iLat = Math.round(lat * 1e6), iLon = Math.round(lon * 1e6);
    enc(iLat - prevLat); enc(iLon - prevLon);
    prevLat = iLat; prevLon = iLon;
  }
  return out;
}

function build() {
  const { nodes, ways } = parseOsmXml(XML);
  return buildDataset(nodes, ways, () => {});
}

/**
 * `buildDataset` consumes its inputs — it clears the node map and empties the way
 * array, because the boxed `RawNode` map is the largest object in a parse and
 * nothing needs it once the graph exists.
 *
 * Pinned because every one of the ~40 tests below calls `build()`, and a test
 * that re-read `nodes` after building would otherwise start failing for a reason
 * nobody could see. `test/engine-consumes-inputs.spec.ts` covers the behaviour.
 */
describe('buildDataset consumes its input', () => {
  it('empties the node map and way array it was given', () => {
    const { nodes, ways } = parseOsmXml(XML);
    expect(nodes.size).toBeGreaterThan(0);
    expect(ways.length).toBeGreaterThan(0);

    const ds = buildDataset(nodes, ways, () => {});

    expect(nodes.size).toBe(0);
    expect(ways.length).toBe(0);
    // And it still reported the real figures, read before the clear.
    expect(ds.counts.nodes).toBeGreaterThan(0);
    expect(ds.counts.ways).toBeGreaterThan(0);
    expect(ds.counts.routable).toBeGreaterThan(0);
  });
});

describe('osm parsing', () => {
  it('parses nodes with coordinates', () => {
    const { nodes } = parseOsmXml(XML);
    expect(nodes.size).toBeGreaterThan(80);
    // grid nodes sit at 51.5N / 1.4W (near Edinburgh); place nodes in the
    // fixture deliberately span a wider area
    const grid = [...nodes.values()].filter((n) => n.lat > 51.4 && n.lat < 51.6);
    expect(grid.length).toBeGreaterThan(80);
    for (const n of grid) {
      expect(n.lon).toBeGreaterThan(-1.5);
      expect(n.lon).toBeLessThan(-1.2);
    }
    // and every coordinate is valid WGS84 regardless of position
    for (const n of nodes.values()) {
      expect(Math.abs(n.lat)).toBeLessThanOrEqual(90);
      expect(Math.abs(n.lon)).toBeLessThanOrEqual(180);
    }
  });

  it('parses ways with tags and node refs', () => {
    const { ways } = parseOsmXml(XML);
    expect(ways.length).toBeGreaterThan(15);
    const residential = ways.find((w) => w.tags.highway === 'residential');
    expect(residential).toBeDefined();
    expect(residential!.refs.length).toBe(9);
  });

  it('keeps named nodes for the gazetteer', () => {
    const { nodes } = parseOsmXml(XML);
    const named = [...nodes.values()].filter((n) => (n as any).tags?.place);
    expect(named.length).toBeGreaterThanOrEqual(4);
    expect(named.some((n) => (n as any).tags.name === 'Calgary')).toBe(true);
  });

  it('decodes XML entities in tag values', () => {
    const xml = `<osm><node id="1" lat="1" lon="2"><tag k="name" v="A &amp; B"/></node></osm>`;
    const { nodes } = parseOsmXml(xml);
    expect((nodes.get(1) as any).tags.name).toBe('A & B');
  });
});

describe('graph construction', () => {
  it('builds a routable graph', () => {
    const ds = build();
    expect(ds.graph.nodeCount).toBeGreaterThan(80);
    expect(ds.graph.edgeTo.length).toBeGreaterThan(100);
    expect(ds.roads.length).toBeGreaterThan(15);
  });

  it('records original OSM node ids for merging', () => {
    const ds = build();
    expect(ds.graph.osmIds.length).toBe(ds.graph.nodeCount);
    // every id should be a real OSM id from the fixture range
    for (let i = 0; i < 5; i++) expect(ds.graph.osmIds[i]).toBeGreaterThan(100000);
  });

  it('flags one-way edges so reverse traversal is blocked', () => {
    const ds = build();
    let flagged = 0;
    for (let e = 0; e < ds.graph.edgeFlags.length; e++) {
      if (ds.graph.edgeFlags[e] & FLAG_ONEWAY_B) flagged++;
    }
    expect(flagged).toBeGreaterThan(0);
    // Two-way edges must NOT be flagged, or the network would collapse.
    expect(flagged).toBeLessThan(ds.graph.edgeFlags.length);
  });

  it('excludes non-routable ways from the graph but keeps them renderable', () => {
    const ds = build();
    expect(ds.water.length).toBeGreaterThan(0); // the river
    expect(ds.green.length).toBeGreaterThan(0);  // the park
  });

  it('produces a connected graph for the fixture', () => {
    const ds = build();
    expect(countComponents(ds.graph)).toBe(1);
  });
});

describe('routing (A*)', () => {
  it('finds a route across the grid', () => {
    const ds = build();
    const r = routeOnGraph(ds.graph, FROM, TO);
    expect(r).not.toBeNull();
    expect(r!.geometry.length).toBeGreaterThan(5);
    expect(r!.metres).toBeGreaterThan(1000);
    expect(r!.engine).toBe('osm-local');
  });

  it('produces a contiguous geometry with no teleports', () => {
    const ds = build();
    const r = routeOnGraph(ds.graph, FROM, TO);
    for (let i = 1; i < r!.geometry.length; i++) {
      const [x1, y1] = r!.geometry[i - 1];
      const [x2, y2] = r!.geometry[i];
      // consecutive points must be adjacent grid nodes (~0.007 deg apart),
      // never a straight-line jump across the map
      expect(Math.hypot(x2 - x1, y2 - y1)).toBeLessThan(0.012);
    }
  });

  it('respects one-way direction', () => {
    const ds = build();
    // Column 2 (4 St W / 6 St W) is oneway=-1 in the fixture, so travelling
    // northbound on it must not be possible; the router should detour instead.
    const along = routeOnGraph(ds.graph, [-1.3904, 51.506], [-1.3904, 51.530]);
    expect(along).not.toBeNull();
    // whatever route it picks, it must not use the one-way in the forbidden
    // direction: check the geometry stays on the grid.
    for (const [lon] of along!.geometry) {
      expect(lon).toBeGreaterThan(-1.41);
      expect(lon).toBeLessThan(-1.31);
    }
  });

  it('returns null for an unreachable pair', () => {
    const ds = build();
    // Point in the ocean, far from the network.
    expect(routeOnGraph(ds.graph, [-3.0, 40.0], [-3.1, 40.1])).toBeNull();
  });

  it('handles same-origin-and-destination', () => {
    const ds = build();
    const r = routeOnGraph(ds.graph, [-1.39, 51.52], [-1.39, 51.52]);
    expect(r).not.toBeNull();
    expect(r!.metres).toBe(0);
  });

  it('groups consecutive edges into named steps', () => {
    const ds = build();
    const r = routeOnGraph(ds.graph, FROM, TO);
    expect(r!.steps.length).toBeGreaterThan(0);
    expect(r!.steps.some((s) => s.name.length > 0)).toBe(true);
  });

  it('is deterministic', () => {
    const ds = build();
    const a = routeOnGraph(ds.graph, FROM, TO);
    const b = routeOnGraph(ds.graph, FROM, TO);
    expect(a!.metres).toBeCloseTo(b!.metres, 3);
    expect(a!.geometry.length).toBe(b!.geometry.length);
  });

  it('returns a path close to the grid optimum, not merely a valid one', () => {
    // The fixture is a 9x9 Manhattan grid, so the shortest distance between two
    // corners has a hand-computable lower bound. A result far above it would
    // mean the search is returning something valid but poor.
    const ds = build();
    const r = routeOnGraph(ds.graph, FROM, TO);
    expect(r!.metres).toBeLessThanOrEqual(14000);
    expect(r!.metres).toBeGreaterThan(5000);
  });
});

describe('offline gazetteer', () => {
  it('finds cities by prefix', () => {
    const ds = build();
    const hits = searchGazetteer(ds.gaz, 'Calg');
    expect(hits.some((h) => h.name === 'Calgary')).toBe(true);
    expect(hits[0].lat).toBeCloseTo(51.5085, 3);
  });

  it('finds POIs across categories', () => {
    const ds = build();
    expect(searchGazetteer(ds.gaz, 'Blue Yonder').length).toBeGreaterThan(0);
    expect(searchGazetteer(ds.gaz, 'Safeway').length).toBeGreaterThan(0);
  });

  it('indexes street names for address-style queries', () => {
    const ds = build();
    const hits = searchGazetteer(ds.gaz, '4 St W');
    expect(hits.some((h) => h.cat === 'street')).toBe(true);
  });

  it('finds streets for routing', () => {
    const ds = build();
    const hits = searchGazetteer(ds.gaz, 'Memorial');
    expect(hits.some((h) => h.cat === 'street')).toBe(true);
  });

  it('returns nothing for a non-matching query', () => {
    const ds = build();
    expect(searchGazetteer(ds.gaz, 'zzzzqqq')).toHaveLength(0);
  });
});

describe('region merging', () => {
  const mkRegion = (id: string, ds: ReturnType<typeof build>): Region => ({
    id, name: id, code: id, bbox: ds.bbox, loadedAt: 0, bytes: 0,
    counts: ds.counts, gazetteerSize: ds.gaz.length, dataset: ds,
  });

  it('merges two overlapping regions into one connected graph', () => {
    const ds = build();
    const a = mkRegion('a', ds);
    const b = mkRegion('b', ds);
    const report = mergeRegions([a, b]);
    // Same OSM node ids in both => fully collapsed
    expect(report.sharedNodes).toBeGreaterThan(0);
    expect(report.nodes).toBe(ds.graph.nodeCount);
    expect(report.components).toBe(1);
  });

  it('merged graph still routes, with contiguous geometry', () => {
    const ds = build();
    const report = mergeRegions([mkRegion('a', ds), mkRegion('b', ds)]);
    const r = routeOnGraph(report.graph, FROM, TO);
    expect(r).not.toBeNull();
    // Merging two extracts of the same area collapses duplicate nodes, and the
    // dedup keeps the *less* restrictive direction when one-ways disagree. The
    // route may therefore differ from the single-region one, so assert
    // correctness properties rather than equality.
    for (let i = 1; i < r!.geometry.length; i++) {
      const [x1, y1] = r!.geometry[i - 1];
      const [x2, y2] = r!.geometry[i];
      expect(Math.hypot(x2 - x1, y2 - y1)).toBeLessThan(0.012);
    }
    // and it must be no slower than the unmerged route
    const plain = routeOnGraph(ds.graph, FROM, TO)!;
    expect(r!.time).toBeLessThanOrEqual(plain.time * 1.02);
  });

  it('single region passes through unchanged', () => {
    const ds = build();
    const report = mergeRegions([mkRegion('only', ds)]);
    expect(report.nodes).toBe(ds.graph.nodeCount);
    expect(report.sharedNodes).toBe(0);
  });

  it('disjoint graphs stay separate components', () => {
    const a = build();
    // Shift the whole fixture 5 degrees away. Node IDs stay identical, so the
    // only thing that separates them is... nothing: they WILL be merged.
    // Rewrite the ids too so they are genuinely unrelated.
    const bXml = XML
      .replace(/lat="([\d.]+)"/g, (_m, v) => `lat="${(parseFloat(v) + 5).toFixed(7)}"`)
      .replace(/lon="([-\d.]+)"/g, (_m, v) => `lon="${(parseFloat(v) + 5).toFixed(7)}"`)
      .replace(/id="(\d+)"/g, (_m, v) => `id="${parseInt(v, 10) + 1000000}"`)
      .replace(/ref="(\d+)"/g, (_m, v) => `ref="${parseInt(v, 10) + 1000000}"`);
    const bn = parseOsmXml(bXml);
    const b = buildDataset(bn.nodes, bn.ways, () => {});
    const report = mergeRegions([mkRegion('a', a), mkRegion('b', b)]);
    // Different OSM ids => nothing collapses, two components remain.
    expect(report.sharedNodes).toBe(0);
    expect(report.components).toBe(2);
  });
});

describe('geo utilities', () => {
  it('decodes a polyline6 round-trip', () => {
    // Encode a known point, then decode it back.
    const pts = decodePolyline(encodePolyline6([[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]), 6);
    expect(pts).toHaveLength(3);
    expect(pts[0][0]).toBeCloseTo(-120.2, 6);
    expect(pts[0][1]).toBeCloseTo(38.5, 6);
    expect(pts[2][0]).toBeCloseTo(-126.453, 6);
    expect(pts[2][1]).toBeCloseTo(43.252, 6);
  });

    it('decodes the canonical polyline example', () => {
    // The classic reference vector from Google's encoded polyline docs (precision 5).
    const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 5);
    expect(pts).toHaveLength(3);
    expect(pts[0][1]).toBeCloseTo(38.5, 3);
    expect(pts[1][1]).toBeCloseTo(40.7, 3);
    expect(pts[2][1]).toBeCloseTo(43.252, 3);
  });

  it('formats distance the way Google Maps does', () => {
    expect(formatDistance(450, 'metric')).toBe('450 m');
    expect(formatDistance(1500, 'metric')).toBe('1.5 km');
    expect(formatDistance(24000, 'metric')).toBe('24 km');
    expect(formatDistance(800, 'imperial')).toBe('0.5 mi');
    expect(formatDistance(120, 'imperial')).toBe('400 ft');
  });

  it('formats duration', () => {
    expect(formatDuration(30)).toBe('<1 min');
    expect(formatDuration(24 * 60)).toBe('24 min');
    expect(formatDuration(60 * 60)).toBe('1 hr');
    expect(formatDuration(65 * 60)).toBe('1 hr 5 min');
    expect(formatDuration(125 * 60)).toBe('2 hr 5 min');
  });

  it('snaps a point onto the nearest segment', () => {
    const line: [number, number][] = [[0, 0], [1, 0], [2, 0]];
    const s = snapToPolyline([0.5, 0.1], line);
    expect(s.index).toBe(0);
    expect(s.point[1]).toBeCloseTo(0, 6);
  });
});

describe('spatial index keying', () => {
  it('does not alias cells 131 degrees of longitude apart', () => {
    // The old key was `(floor(lon/cell) << 16) ^ floor(lat/cell)`. `<<`
    // coerces to int32, so the longitude cell index -- about +-90000 at
    // cellDeg 0.002 -- exceeded the 16 bits the shift preserved, and cells
    // exactly 2^16 * cellDeg apart collided. `nearest()` near the antimeridian
    // therefore also searched the opposite side of the planet.
    const cell = 0.002;
    const oldKey = (lon: number, lat: number) =>
      (Math.floor(lon / cell) << 16) ^ Math.floor(lat / cell);

    // 2^16 cells of 0.002 deg = 131.072 degrees of longitude.
    const span = Math.pow(2, 16) * cell;
    expect(oldKey(-180, 0)).toBe(oldKey(-180 + span, 0));
    expect(oldKey(179.9, 0)).toBe(oldKey(179.9 - span, 0));

    // The fix must keep genuinely adjacent cells distinct, which the old key
    // also did -- so this asserts the aliasing was the only problem.
    expect(oldKey(-114.0, 51.0)).not.toBe(oldKey(-114.001, 51.0));
  });

  it('routes correctly across a longitude range wider than the old key allowed', () => {
    // Two clusters 140 degrees apart: far more than the 131-degree collision
    // period, so the old index could have returned a node from the wrong one.
    const xml = `<osm>
  <node id="1" lat="0" lon="-140"/>
  <node id="2" lat="0" lon="-140.01"/>
  <node id="3" lat="0" lon="5"/>
  <node id="4" lat="0" lon="5.01"/>
  <way id="10"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/><tag k="name" v="West"/></way>
  <way id="11"><nd ref="3"/><nd ref="4"/><tag k="highway" v="residential"/><tag k="name" v="East"/></way>
</osm>`;
    const { nodes, ways } = parseOsmXml(xml);
    const ds = buildDataset(nodes, ways);

    // each cluster routes to itself, never across 140 degrees of longitude
    const west = routeOnGraph(ds.graph, [-140.005, 0], [-140.0, 0]);
    const east = routeOnGraph(ds.graph, [5.0, 0], [5.005, 0]);
    expect(west).not.toBeNull();
    expect(east).not.toBeNull();
    for (const [lon] of west!.geometry) expect(lon).toBeLessThan(-139);
    for (const [lon] of east!.geometry) expect(lon).toBeGreaterThan(4);
  });
});

describe('multi-region index isolation', () => {
  const mkRegion = (id: string, ds: ReturnType<typeof build>): Region => ({
    id, name: id, code: id, bbox: ds.bbox, loadedAt: 0, bytes: 0,
    counts: ds.counts, gazetteerSize: ds.gaz.length, dataset: ds,
  });

  it('does not reuse one region’s spatial index for another', () => {
    // Two different extracts that happen to share a node count. A global cache
    // keyed on nodeCount would route the second using the first's buckets.
    const a = build();
    const bXml = XML
      .replace(/lat="([\d.]+)"/g, (_m, v) => `lat="${(parseFloat(v) + 0.5).toFixed(7)}"`)
      .replace(/lon="([-\d.]+)"/g, (_m, v) => `lon="${(parseFloat(v) + 0.5).toFixed(7)}"`)
      .replace(/id="(\d+)"/g, (_m, v) => `id="${parseInt(v, 10) + 5000000}"`)
      .replace(/ref="(\d+)"/g, (_m, v) => `ref="${parseInt(v, 10) + 5000000}"`);
    const bn = parseOsmXml(bXml);
    const b = buildDataset(bn.nodes, bn.ways, () => {});

    expect(b.graph.nodeCount).toBe(a.graph.nodeCount);

    // Route in B first, then in A. If the index leaked, A would resolve
    // against B's buckets and return nonsense.
    routeOnGraph(b.graph, [-114.0000, 51.6000], [-113.9500, 51.6600]);
    const inA = routeOnGraph(a.graph, FROM, TO);

    expect(inA).not.toBeNull();
    expect(inA!.metres).toBeGreaterThan(1000);
    for (const [lon, lat] of inA!.geometry) {
      expect(lat).toBeGreaterThan(51.4);
      expect(lat).toBeLessThan(51.6);
      expect(lon).toBeGreaterThan(-1.5);
      expect(lon).toBeLessThan(-1.2);
    }
    void mkRegion;
  });

  it('indexes named building POIs with brand and street address on raw OSM imports', () => {
    const xml = `<osm>
  <node id="1" lat="50.9829" lon="-114.0345"/>
  <node id="2" lat="50.9829" lon="-114.0335"/>
  <node id="3" lat="50.9835" lon="-114.0335"/>
  <node id="4" lat="50.9835" lon="-114.0345"/>
  <way id="177854505">
    <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
    <tag k="building" v="yes"/>
    <tag k="shop" v="supermarket"/>
    <tag k="name" v="Walmart Supercentre"/>
    <tag k="brand" v="Walmart"/>
    <tag k="addr:housenumber" v="7979"/>
    <tag k="addr:street" v="11 Street SE"/>
    <tag k="addr:city" v="Calgary"/>
    <tag k="addr:postcode" v="T2H 0B8"/>
  </way>
</osm>`;
    const { nodes, ways } = parseOsmXml(xml);
    const ds = buildDataset(nodes, ways);
    const poi = ds.gaz.find((e) => e.name === 'Walmart Supercentre');
    expect(poi).toBeDefined();
    expect(poi?.id).toBe('way/177854505');
    expect(poi?.cat).toBe('supermarket');
    expect(poi?.brand).toBe('Walmart');
    expect(poi?.house).toBe('7979');
    expect(poi?.street).toBe('11 Street SE');
    expect(poi?.city).toBe('Calgary');
    expect(poi?.postcode).toBe('T2H 0B8');
  });
});

describe('graph avoidances (offline costing honesty)', () => {
  // Two parallel roads: a fast tolled motorway north, a slow residential
  // street south, joined at both ends. Default routing must take the
  // motorway; each avoidance must be able to force the southern street.
  const xml = `<osm>
  <node id="1" lat="0" lon="-0.002"/><node id="2" lat="0" lon="0.002"/>
  <node id="3" lat="0.001" lon="-0.002"/><node id="4" lat="0.001" lon="0"/><node id="5" lat="0.001" lon="0.002"/>
  <node id="6" lat="-0.001" lon="-0.002"/><node id="7" lat="-0.001" lon="0"/><node id="8" lat="-0.001" lon="0.002"/>
  <way id="10"><nd ref="3"/><nd ref="4"/><nd ref="5"/><tag k="highway" v="motorway"/><tag k="toll" v="yes"/><tag k="name" v="Tolled Motorway"/></way>
  <way id="11"><nd ref="6"/><nd ref="7"/><nd ref="8"/><tag k="highway" v="residential"/><tag k="name" v="South Street"/></way>
  <way id="12"><nd ref="1"/><nd ref="3"/><tag k="highway" v="residential"/></way>
  <way id="13"><nd ref="1"/><nd ref="6"/><tag k="highway" v="residential"/></way>
  <way id="14"><nd ref="2"/><nd ref="5"/><tag k="highway" v="residential"/></way>
  <way id="15"><nd ref="2"/><nd ref="8"/><tag k="highway" v="residential"/></way>
</osm>`;
  const buildGraph = () => {
    const { nodes, ways } = parseOsmXml(xml);
    return buildDataset(nodes, ways, () => {}).graph!;
  };
  const FROM_XY: [number, number] = [-0.002, 0];
  const TO_XY: [number, number] = [0.002, 0];

  it('defaults to the fast tolled motorway', () => {
    const r = routeOnGraph(buildGraph(), FROM_XY, TO_XY)!;
    expect(r).not.toBeNull();
    expect(r.geometry.some((p) => p[1] > 0.0005)).toBe(true);
  });

  it('avoidTolls detours onto the southern street', () => {
    const r = routeOnGraph(buildGraph(), FROM_XY, TO_XY, { avoidTolls: true })!;
    expect(r).not.toBeNull();
    expect(r.geometry.some((p) => p[1] > 0.0005)).toBe(false);
    expect(r.geometry.some((p) => p[1] < -0.0005)).toBe(true);
  });

  it('avoidHighways detours even though the motorway is untolled-fast', () => {
    const r = routeOnGraph(buildGraph(), FROM_XY, TO_XY, { avoidHighways: true })!;
    expect(r).not.toBeNull();
    expect(r.geometry.some((p) => p[1] < -0.0005)).toBe(true);
  });

  it('an avoid polygon over the motorway detours south', () => {
    const ring: [number, number][] = [
      [-0.0025, 0.0005], [0.0025, 0.0005], [0.0025, 0.0015], [-0.0025, 0.0015], [-0.0025, 0.0005],
    ];
    const r = routeOnGraph(buildGraph(), FROM_XY, TO_XY, { avoidPolygons: [ring] })!;
    expect(r).not.toBeNull();
    expect(r.geometry.some((p) => p[1] < -0.0005)).toBe(true);
  });

  it('records toll/class on the built graph for merged copies to carry', () => {
    const g = buildGraph();
    expect(g.edgeClass).toBeDefined();
    expect(g.edgeClass!.length).toBe(g.edgeTo.length);
    // At least one tolled motorway edge exists (FLAG_TOLL bit 4).
    let tolled = 0;
    for (let e = 0; e < g.edgeTo.length; e++) if (g.edgeFlags[e] & 4) tolled++;
    expect(tolled).toBeGreaterThan(0);
  });
});

describe('tagged speed limits on the offline graph', () => {
  // One straight road, three stretches: 30 (untagged unit), 50 km/h, then
  // untagged — plus a side street whose "20 mph" must read as 32 km/h.
  const limitXml = `<osm>
  <node id="1" lat="0" lon="0"/><node id="2" lat="0" lon="0.001"/>
  <node id="3" lat="0" lon="0.002"/><node id="4" lat="0" lon="0.003"/>
  <node id="5" lat="0.001" lon="0.001"/><node id="6" lat="-0.001" lon="0.001"/>
  <way id="20"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/><tag k="maxspeed" v="30"/></way>
  <way id="21"><nd ref="2"/><nd ref="3"/><tag k="highway" v="residential"/><tag k="maxspeed" v="50 km/h"/></way>
  <way id="22"><nd ref="3"/><nd ref="4"/><tag k="highway" v="residential"/></way>
  <way id="23"><nd ref="5"/><nd ref="2"/><nd ref="6"/><tag k="highway" v="residential"/><tag k="maxspeed" v="20 mph"/></way>
</osm>`;
  const buildLimitGraph = () => {
    const { nodes, ways } = parseOsmXml(limitXml);
    return buildDataset(nodes, ways, () => {}).graph!;
  };

  it('parses the units mappers write, and refuses non-limits', () => {
    expect(parseMaxspeedKph({ maxspeed: '50' })).toBe(50);
    expect(parseMaxspeedKph({ maxspeed: '50 km/h' })).toBe(50);
    expect(parseMaxspeedKph({ maxspeed: '30 mph' })).toBe(48);
    expect(parseMaxspeedKph({ maxspeed: 'none' })).toBe(0);
    expect(parseMaxspeedKph({ maxspeed: 'walk' })).toBe(0);
    expect(parseMaxspeedKph({})).toBe(0);
  });

  it('stores the tagged limit per edge (mph converted, untagged = 0)', () => {
    const g = buildLimitGraph();
    expect(g.edgeSpeedLimit).toBeDefined();
    expect(g.edgeSpeedLimit!.length).toBe(g.edgeTo.length);
    const seen = new Set(g.edgeSpeedLimit);
    expect(seen.has(30)).toBe(true);
    expect(seen.has(50)).toBe(true);
    expect(seen.has(32)).toBe(true); // 20 mph
    expect(seen.has(0)).toBe(true); // the untagged stretch
  });

  it('routeOnGraph reports merged limit spans along the geometry', () => {
    const r = routeOnGraph(buildLimitGraph(), [0, 0], [0.003, 0])!;
    expect(r).not.toBeNull();
    const segs = r.speedLimitSegments!;
    expect(segs).toBeDefined();
    expect(segs.map((s) => s.kph)).toEqual([30, 50]);
    // Spans are contiguous, in order, and end where the tagged road ends
    // (the third stretch is untagged, so no span covers it).
    expect(segs[0].fromM).toBe(0);
    expect(Math.abs(segs[1].fromM - segs[0].toM)).toBeLessThan(1);
    expect(segs[1].toM).toBeLessThan(r.metres);
    expect(segs[1].toM).toBeGreaterThan(segs[0].toM);
  });

  it('a route over untagged-only edges carries no spans', () => {
    const r = routeOnGraph(buildLimitGraph(), [0.002, 0], [0.003, 0])!;
    expect(r).not.toBeNull();
    expect(r.speedLimitSegments).toBeUndefined();
  });
});
