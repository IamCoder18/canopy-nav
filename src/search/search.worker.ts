/**
 * Dedicated search Web Worker: keeps token indexing (`searchIndex`), scoring
 * (`scoreGazetteer`), category browse, reverse geocoding, and "Did you mean?"
 * off the main UI thread so typing stays lag-free on Web and raw imports.
 */

import { haversineM, type LatLng } from '../geo';
import { isPoiCategory, matchesCategory } from './categories';
import {
  COORDINATE_SCORE,
  coordinateGazEntry,
  decodePlusCode,
  parseCoordinateQuery,
  scoreGazetteer,
  searchIndex,
  suggestName,
  type GazEntry,
} from './gaz';
import { reverseGeocodeOffline, type OfflineReverseResult } from './reverse';

export interface WorkerRegionInput {
  id: string;
  name: string;
  gaz?: readonly GazEntry[];
}

export interface SearchWorkerHit {
  regionId: string;
  regionName: string;
  score: number;
  entry: GazEntry;
}

export type WorkerReq =
  | { reqId: number; op: 'sync'; regions: WorkerRegionInput[]; removeIds?: string[] }
  | { reqId: number; op: 'remove'; id: string }
  | { reqId: number; op: 'search'; q: string; near: LatLng; limit: number; regionIds?: string[] }
  | { reqId: number; op: 'browseCategory'; cat: string; near: LatLng; limit: number; regionIds?: string[] }
  | { reqId: number; op: 'reverseGeocode'; pos: LatLng; maxDistM: number; regionIds?: string[] }
  | { reqId: number; op: 'categories'; regionIds?: string[] }
  | { reqId: number; op: 'suggest'; q: string; near?: LatLng; regionIds?: string[] };

export type WorkerRes =
  | { reqId: number; ok: true; data: unknown }
  | { reqId: number; ok: false; error: string };

interface StoredRegion {
  id: string;
  name: string;
  gaz: readonly GazEntry[];
}

const regions = new Map<string, StoredRegion>();

function pickRegions(regionIds?: string[]): StoredRegion[] {
  if (!regionIds) return [...regions.values()];
  const out: StoredRegion[] = [];
  for (const id of regionIds) {
    const r = regions.get(id);
    if (r) out.push(r);
  }
  return out;
}

function handleSync(list: WorkerRegionInput[], removeIds?: string[]): number {
  if (removeIds) {
    for (const id of removeIds) regions.delete(id);
  }
  for (const r of list) {
    if (r.gaz) {
      regions.set(r.id, { id: r.id, name: r.name, gaz: r.gaz });
      // Warm the token index immediately in the worker instead of on keystroke #1.
      searchIndex(r.gaz);
    } else {
      const existing = regions.get(r.id);
      if (existing) existing.name = r.name;
    }
  }
  return regions.size;
}

function handleSearch(q: string, near: LatLng, limit: number, regionIds?: string[]): SearchWorkerHit[] {
  const coord = parseCoordinateQuery(q) ?? decodePlusCode(q, near);
  if (coord) {
    return limit > 0
      ? [{ regionId: 'coordinates', regionName: 'Coordinates', score: COORDINATE_SCORE, entry: coordinateGazEntry(coord) }]
      : [];
  }
  const hits: SearchWorkerHit[] = [];
  for (const r of pickRegions(regionIds)) {
    for (const h of scoreGazetteer(r.gaz, q, near, limit)) {
      hits.push({
        regionId: r.id,
        regionName: r.name,
        score: h.score,
        entry: h.entry,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function handleBrowseCategory(cat: string, near: LatLng, limit: number, regionIds?: string[]): SearchWorkerHit[] {
  const hits: SearchWorkerHit[] = [];
  for (const r of pickRegions(regionIds)) {
    for (const g of r.gaz) {
      if (!matchesCategory(g.cat, cat)) continue;
      const d = haversineM(near[0], near[1], g.lon, g.lat);
      hits.push({
        regionId: r.id,
        regionName: r.name,
        score: 1000 / (1 + d / 1000),
        entry: g,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function handleReverseGeocode(pos: LatLng, maxDistM: number, regionIds?: string[]): OfflineReverseResult | null {
  let best: OfflineReverseResult | null = null;
  for (const r of pickRegions(regionIds)) {
    const hit = reverseGeocodeOffline(pos, r.gaz, maxDistM);
    if (hit && (!best || hit.distM < best.distM)) {
      best = hit;
    }
  }
  return best;
}

function handleCategories(regionIds?: string[]): { cat: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of pickRegions(regionIds)) {
    for (const g of r.gaz) {
      if (!isPoiCategory(g.cat)) continue;
      counts.set(g.cat, (counts.get(g.cat) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([cat, count]) => ({ cat, count }));
}

function handleSuggest(q: string, near?: LatLng, regionIds?: string[]): string | null {
  for (const r of pickRegions(regionIds)) {
    const s = suggestName(r.gaz, q, near);
    if (s) return s;
  }
  return null;
}

export function dispatchSearchWorkerOp(msg: WorkerReq): unknown {
  switch (msg.op) {
    case 'sync':
      return handleSync(msg.regions, msg.removeIds);
    case 'remove':
      regions.delete(msg.id);
      return true;
    case 'search':
      return handleSearch(msg.q, msg.near, msg.limit, msg.regionIds);
    case 'browseCategory':
      return handleBrowseCategory(msg.cat, msg.near, msg.limit, msg.regionIds);
    case 'reverseGeocode':
      return handleReverseGeocode(msg.pos, msg.maxDistM, msg.regionIds);
    case 'categories':
      return handleCategories(msg.regionIds);
    case 'suggest':
      return handleSuggest(msg.q, msg.near, msg.regionIds);
  }
}

if (typeof self !== 'undefined' && typeof (self as unknown as { document?: unknown }).document === 'undefined' && typeof self.onmessage !== 'undefined') {
  self.onmessage = (ev: MessageEvent<WorkerReq>) => {
    const msg = ev.data;
    try {
      const data = dispatchSearchWorkerOp(msg);
      self.postMessage({ reqId: msg.reqId, ok: true, data } satisfies WorkerRes);
    } catch (e) {
      self.postMessage({
        reqId: msg.reqId,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      } satisfies WorkerRes);
    }
  };
}
