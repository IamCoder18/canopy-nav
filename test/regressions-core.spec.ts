/**
 * Regression probes for the core-data audit fixes:
 *  - oneway=-1 edges must route in the allowed (reverse) direction only
 *  - a corrupt DenseNode must not desync following nodes' tags
 *  - an over-inflating zlib blob must be refused at the decompression cap
 *  - XML: hex entities, single-quoted attrs, empty lat/lon, (0,0) streets,
 *    and the streaming carry cap
 *  - composite search: tokens split across name + brand/branch
 *  - cross-region plans bridge through a loaded intermediate region
 *  - mergeHits keeps same-named streets in different cities
 *  - online floor score below a real fuzzy match
 */

import { describe, it, expect } from 'vitest';
import {
  parseOsmXml, parseOsmXmlStream, buildDataset, routeOnGraph,
} from '../src/osm/engine.worker';
import { parseOsmPbf, PbfFormatError, MAX_DECOMPRESSED_BLOB_BYTES } from '../src/osm/pbf';
import { RegionLibrary, type Region } from '../src/osm/regions';
import { scoreGazetteer, type GazEntry } from '../src/search/gaz';
import { mergeHits, scoreOnlineHit, type RankedHit } from '../src/search/merge';

/* ------------------------------- oneway=-1 ------------------------------ */

const ONEWAY_XML = (oneway: string) => `<osm>
  <node id="1" lat="0" lon="0"/>
  <node id="2" lat="0" lon="0.01"/>
  <node id="3" lat="0" lon="0.02"/>
  <way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/>
    <tag k="highway" v="residential"/><tag k="name" v="Main"/><tag k="oneway" v="${oneway}"/></way>
</osm>`;

function graphFor(xml: string) {
  const { nodes, ways } = parseOsmXml(xml);
  return buildDataset(nodes, ways, () => {}).graph!;
}

describe('oneway=-1 (reverse oneway)', () => {
  it('routes east->west (the allowed direction) and not west->east', () => {
    const g = graphFor(ONEWAY_XML('-1'));
    // Way refs run W(1) -> E(3); oneway=-1 permits travel E -> W only.
    expect(routeOnGraph(g, [0.02, 0], [0, 0])).not.toBeNull();
    expect(routeOnGraph(g, [0, 0], [0.02, 0])).toBeNull();
  });

  it('oneway=yes routes only west->east (control)', () => {
    const g = graphFor(ONEWAY_XML('yes'));
    expect(routeOnGraph(g, [0, 0], [0.02, 0])).not.toBeNull();
    expect(routeOnGraph(g, [0.02, 0], [0, 0])).toBeNull();
  });
});

/* --------------------------- PBF DenseNodes ----------------------------- */

const WIRE_LEN = 2;
const UTF8 = new TextEncoder();
const zigzag = (v: number): number => (v < 0 ? -2 * v - 1 : 2 * v);
const toNd = (deg: number): number => Math.round(deg * 1e7);

class Writer {
  private out: number[] = [];
  varint(v: number): this {
    if (v < 0) throw new Error('negative');
    let x = v;
    while (x >= 0x80) { this.out.push((x % 128) + 0x80); x = Math.floor(x / 128); }
    this.out.push(x);
    return this;
  }
  tag(field: number, wire: number): this { return this.varint(field * 8 + wire); }
  raw(b: Uint8Array): this { for (const byte of b) this.out.push(byte); return this; }
  len(field: number, body: Uint8Array): this {
    this.tag(field, WIRE_LEN).varint(body.length);
    return this.raw(body);
  }
  str(field: number, s: string): this { return this.len(field, UTF8.encode(s)); }
  sint(field: number, v: number): this { return this.tag(field, 0).varint(zigzag(v)); }
  int(field: number, v: number): this { return this.tag(field, 0).varint(v); }
  bytes(): Uint8Array { return Uint8Array.from(this.out); }
}

async function deflate(src: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<BufferSource>({
    start(c) { c.enqueue(src as Uint8Array<ArrayBuffer>); c.close(); },
  });
  const reader = source.pipeThrough(new CompressionStream('deflate')).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function assembleBlob(type: string, body: Uint8Array): Uint8Array {
  const header = new Writer().str(1, type).int(3, body.length).bytes();
  const len = header.length;
  return new Writer()
    .raw(Uint8Array.of((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff))
    .raw(header)
    .raw(body)
    .bytes();
}

async function zlibBlob(payload: Uint8Array): Promise<Uint8Array> {
  const deflated = await deflate(payload);
  const body = new Writer().int(2, payload.length).len(3, deflated).bytes();
  return assembleBlob('OSMData', body);
}

interface DenseSpec { id: number; lat: number; lon: number; tags: [string, string][] }

/** PrimitiveBlock with one DenseNodes group; middle node can be made corrupt. */
function encodeDenseBlock(nodes: DenseSpec[]): Uint8Array {
  const table: string[] = [''];
  const idx = new Map<string, number>([['', 0]]);
  const of = (s: string): number => {
    let i = idx.get(s);
    if (i === undefined) { i = table.length; table.push(s); idx.set(s, i); }
    return i;
  };
  const kv = new Writer();
  for (const n of nodes) {
    for (const [k, v] of n.tags) { kv.varint(of(k)); kv.varint(of(v)); }
    kv.varint(0);
  }
  const ids = new Writer(), lats = new Writer(), lons = new Writer();
  let pId = 0, pLat = 0, pLon = 0;
  for (const n of nodes) {
    ids.varint(zigzag(n.id - pId)); pId = n.id;
    lats.varint(zigzag(toNd(n.lat) - pLat)); pLat = toNd(n.lat);
    lons.varint(zigzag(toNd(n.lon) - pLon)); pLon = toNd(n.lon);
  }
  // deltas must be relative to the *corrupt* middle value too (encoder side):
  // node3's delta is computed from node2's stored (invalid) latitude, which
  // is exactly what a real corrupt file contains.
  const dense = new Writer()
    .len(10, kv.bytes()).len(1, ids.bytes()).len(8, lats.bytes()).len(9, lons.bytes())
    .bytes();
  const group = new Writer().len(2, dense).bytes();
  const st = new Writer();
  for (const s of table) st.len(1, UTF8.encode(s));
  return new Writer().len(2, group).len(1, st.bytes()).bytes();
}

describe('PBF DenseNode desync', () => {
  it('keeps correct tags on nodes after an invalid-coordinate node', async () => {
    // Node 2 sits at lat 200 (off Earth) with its own tag pair; node 3's tags
    // must still land on node 3, not shift onto the wrong node.
    const block = encodeDenseBlock([
      { id: 1, lat: 0, lon: 0, tags: [['name', 'Alpha']] },
      { id: 2, lat: 200, lon: 0, tags: [['name', 'Bogus']] },
      { id: 3, lat: 0.01, lon: 0.01, tags: [['name', 'Gamma'], ['amenity', 'cafe']] },
    ]);
    const { nodes } = await parseOsmPbf(await zlibBlob(block));
    const tagged = (nodes.get(3) as unknown as { tags?: Record<string, string> })?.tags;
    expect(tagged?.name).toBe('Gamma');
    expect(tagged?.amenity).toBe('cafe');
    expect(nodes.has(2)).toBe(false); // off-Earth node itself is dropped
    expect((nodes.get(1) as unknown as { tags?: Record<string, string> })?.tags?.name).toBe('Alpha');
  });

  it('refuses a blob that inflates past the decompression cap', async () => {
    // ~65 MiB of zeros compresses to almost nothing but inflates unboundedly.
    const chunk = new Uint8Array(1024 * 1024);
    const parts: Uint8Array[] = [];
    const src = new ReadableStream<BufferSource>({
      start(c) {
        for (let i = 0; i < 66; i++) c.enqueue(chunk.slice());
        c.close();
      },
    });
    const r = src.pipeThrough(new CompressionStream('deflate')).getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      parts.push(value);
      total += value.length;
    }
    const deflated = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { deflated.set(p, at); at += p.length; }
    const body = new Writer().int(2, MAX_DECOMPRESSED_BLOB_BYTES + 1).len(3, deflated).bytes();
    const file = assembleBlob('OSMData', body);
    await expect(parseOsmPbf(file)).rejects.toBeInstanceOf(PbfFormatError);
    await expect(parseOsmPbf(file)).rejects.toThrow(/decompressed blob exceeds/);
  }, 60_000);
});

/* --------------------------------- XML ---------------------------------- */

describe('XML scanner hardening', () => {
  it('decodes hex numeric entities', () => {
    const xml = `<osm><node id="1" lat="0" lon="0"><tag k="name" v="Caf&#xE9;"/></node></osm>`;
    const { nodes } = parseOsmXml(xml);
    const tags = (nodes.get(1) as unknown as { tags?: Record<string, string> }).tags;
    expect(tags?.name).toBe('Café');
  });

  it('reads single-quoted attributes', () => {
    const xml = `<osm><node id='1' lat='1' lon='2'/><node id='2' lat='1' lon='2.01'/>` +
      `<way id='10'><nd ref='1'/><nd ref='2'/><tag k='highway' v='residential'/><tag k='name' v='Single'/></way></osm>`;
    const { nodes, ways } = parseOsmXml(xml);
    expect(nodes.get(1)?.lat).toBe(1);
    expect(ways[0]?.tags.name).toBe('Single');
    expect(ways[0]?.refs).toEqual([1, 2]);
  });

  it('skips nodes with empty lat/lon instead of coercing to 0', () => {
    const xml = `<osm><node id="1" lat="" lon="2"/><node id="2" lat="1" lon="2"/></osm>`;
    const { nodes } = parseOsmXml(xml);
    expect(nodes.has(1)).toBe(false);
    expect(nodes.has(2)).toBe(true);
  });

  it('does not file a street with no resolved nodes at (0,0)', () => {
    const xml = `<osm>
      <way id="10"><nd ref="901"/><nd ref="902"/><tag k="highway" v="residential"/><tag k="name" v="Ghost Road"/></way>
      <node id="1" lat="51" lon="-114"/>
    </osm>`;
    const { nodes, ways } = parseOsmXml(xml);
    const ds = buildDataset(nodes, ways, () => {});
    expect(ds.gaz.some((e) => e.cat === 'street' && e.lat === 0 && e.lon === 0)).toBe(false);
    expect(ds.gaz.some((e) => e.name === 'Ghost Road')).toBe(false);
  });

  it('caps the streaming carry and resyncs at the next element', async () => {
    const junk = `<garbage${'<x'.repeat(40)}${'y'.repeat(1024 * 1024)}`;
    async function* chunks(): AsyncGenerator<string> {
      yield `<osm><node id="1" lat="1" lon="2"/>`;
      yield junk;
      yield `<node id="2" lat="3" lon="4"/></osm>`;
    }
    const { nodes } = await parseOsmXmlStream(chunks());
    expect(nodes.has(1)).toBe(true);
    expect(nodes.has(2)).toBe(true);
  });
});

/* --------------------------- composite search --------------------------- */

describe('composite name+brand search', () => {
  const gaz: GazEntry[] = [
    {
      id: 'way/1', name: 'Supercentre', brand: 'Walmart', lat: 51, lon: -114,
      cat: 'supermarket', rank: 65,
    },
    {
      id: 'way/2', name: 'Walmart', branch: 'Supercentre', lat: 51.01, lon: -114,
      cat: 'supermarket', rank: 65,
    },
  ];

  it('matches a full query split across name and brand', () => {
    const hits = scoreGazetteer(gaz, 'walmart supercentre');
    expect(hits.map((h) => h.entry.id)).toContain('way/1');
  });

  it('matches a full query split across name and branch', () => {
    const hits = scoreGazetteer(gaz, 'walmart supercentre');
    expect(hits.map((h) => h.entry.id)).toContain('way/2');
  });
});

/* ------------------------- cross-region bridging ------------------------ */

function stubRegion(id: string, bbox: [number, number, number, number]): Region {
  const dataset = {
    graph: undefined,
    gaz: [], roads: [], water: [], green: [], bbox,
    counts: { nodes: 0, ways: 0, routable: 0 },
  } as unknown as Region['dataset'];
  return {
    id, name: id, code: id, bbox, loadedAt: 0, bytes: 0,
    counts: dataset.counts, gazetteerSize: 0, dataset,
  };
}

describe('RegionLibrary.plan intermediate bridging', () => {
  it('plans Calgary -> Toronto through a loaded Manitoba', () => {
    const lib = new RegionLibrary();
    // West box (AB), middle box (MB) touching both, east box (ON).
    lib.add(
      { id: 'ca-ab', name: 'AB', code: 'ca-ab', bbox: [-120, 49, -110, 60], loadedAt: 0, bytes: 0, counts: { nodes: 0, ways: 0, routable: 0 }, gazetteerSize: 0 },
      stubRegion('ca-ab', [-120, 49, -110, 60]).dataset,
    );
    lib.add(
      { id: 'ca-mb', name: 'MB', code: 'ca-mb', bbox: [-110, 49, -95, 60], loadedAt: 0, bytes: 0, counts: { nodes: 0, ways: 0, routable: 0 }, gazetteerSize: 0 },
      stubRegion('ca-mb', [-110, 49, -95, 60]).dataset,
    );
    lib.add(
      { id: 'ca-on', name: 'ON', code: 'ca-on', bbox: [-95, 42, -74, 57], loadedAt: 0, bytes: 0, counts: { nodes: 0, ways: 0, routable: 0 }, gazetteerSize: 0 },
      stubRegion('ca-on', [-95, 42, -74, 57]).dataset,
    );
    const plan = lib.plan([-114, 51], [-79, 43.7]);
    expect(plan.kind).toBe('cross');
    if (plan.kind === 'cross') {
      expect(plan.order).toEqual(['ca-ab', 'ca-mb', 'ca-on']);
      expect(plan.legs).toHaveLength(3);
    }
  });
});

/* --------------------- mergeHits streets / online floor ------------------ */

describe('mergeHits street dedupe', () => {
  const hit = (over: Partial<RankedHit>): RankedHit => ({
    label: 'Main St', sub: 'street', pos: [0, 51], source: 'offline',
    score: 800, typeIcon: 'street', ...over,
  });

  it('keeps same-named streets in different cities', () => {
    const calgary = hit({ pos: [-114.07, 51.04] });
    const edmonton = hit({ pos: [-113.5, 53.55], score: 790 });
    expect(mergeHits([calgary], [edmonton])).toHaveLength(2);
  });

  it('still collapses segments of one street', () => {
    const a = hit({ pos: [-114.07, 51.04], score: 800 });
    const b = hit({ pos: [-114.071, 51.041], score: 790 });
    expect(mergeHits([a], [b])).toHaveLength(1);
  });
});

describe('online floor score', () => {
  it('cannot beat a real (fuzzy) name match even at max importance', () => {
    const near: [number, number] = [0, 0];
    const floor = scoreOnlineHit('calgry', 'Unrelated Place', 1, [0, 0], near);
    const fuzzy = scoreOnlineHit('calgry', 'Calgary', 0, [0, 0], near);
    expect(floor).toBeLessThan(fuzzy);
  });
});
