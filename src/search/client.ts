/**
 * Unified async search client coordinating:
 *  - Native Android SQLite FTS4 + spatial grid (`nativeSearch.ts`) for `search.sqlite` packs
 *  - Dedicated Web Worker (`search.worker.ts`) for web packs, legacy bundles, and raw imports
 *    (falling back cleanly to in-process dispatch in Worker-less Node/test environments).
 */

import type { LatLng } from '../geo';
import type { OsmDataset } from '../osm/engine.worker';
import type { Region } from '../osm/regions';
import { categoryValuesFor, isPoiCategory } from './categories';
import {
  COORDINATE_SCORE,
  coordinateGazEntry,
  decodePlusCode,
  parseCoordinateQuery,
  parseQuery,
  scoreCandidateEntries,
  type GazEntry,
} from './gaz';
import {
  closeNativeSearchIndex,
  nativeBrowseCategory,
  nativeReverseGeocode,
  nativeSearchCandidates,
  nativeSuggestName,
  nativeTopCategories,
} from './nativeSearch';
import type { OfflineReverseResult } from './reverse';
import {
  dispatchSearchWorkerOp,
  type SearchWorkerHit,
  type WorkerRegionInput,
  type WorkerReq,
  type WorkerRes,
} from './search.worker';
import { haversineM } from '../geo';

export type { SearchWorkerHit };

export interface CategorySummary {
  key: string;
  label: string;
  count: number;
}

const CATEGORY_LABELS: Record<string, string> = {
  amenity: 'Amenities',
  shop: 'Shops',
  tourism: 'Attractions',
  leisure: 'Leisure',
  office: 'Offices',
  healthcare: 'Healthcare',
  historic: 'Historic',
  craft: 'Craft',
  restaurant: 'Restaurants',
  fast_food: 'Fast Food',
  cafe: 'Cafes',
  supermarket: 'Supermarkets',
  fuel: 'Fuel',
  parking: 'Parking',
  hotel: 'Hotels',
  hospital: 'Hospitals',
};

function formatCatLabel(cat: string): string {
  return CATEGORY_LABELS[cat] ?? (cat[0] ? cat[0].toUpperCase() + cat.slice(1).replace(/_/g, ' ') : cat);
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerReqBody = DistributiveOmit<WorkerReq, 'reqId'>;

class SearchClient {
  private worker: Worker | null = null;
  private nextReqId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private synced = new Map<string, { name: string; gazRef: readonly GazEntry[]; searchDb?: string }>();
  private catCacheKey = '';
  private catCache: CategorySummary[] | null = null;
  private readonly gazIds = new WeakMap<object, number>();
  private nextGazId = 1;

  /** Identity token for a gazetteer array (same array -> same token). */
  private gazRefId(gaz: readonly GazEntry[]): string {
    let id = this.gazIds.get(gaz);
    if (id === undefined) {
      id = this.nextGazId++;
      this.gazIds.set(gaz, id);
    }
    return `g${id}`;
  }

  /**
   * Tear the worker down and forget everything it was told, so the next call
   * recreates it and re-syncs every region from scratch. A crashed worker
   * that kept its `synced` map would otherwise never be re-sent the regions
   * it lost, and every later search would silently return nothing.
   */
  private resetWorker(err: Error): void {
    const w = this.worker;
    this.worker = null;
    try { w?.terminate(); } catch { /* already gone */ }
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.synced.clear();
    this.catCacheKey = '';
    this.catCache = null;
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') return null;
    try {
      const w = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (ev: MessageEvent<WorkerRes>) => {
        const msg = ev.data;
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        this.pending.delete(msg.reqId);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.error));
      };
      w.onerror = (ev) => {
        this.resetWorker(new Error(ev.message || 'Search worker failed'));
      };
      this.worker = w;
      return w;
    } catch {
      return null;
    }
  }

  private async callWorker<T>(req: WorkerReqBody): Promise<T> {
    const w = this.ensureWorker();
    if (!w) {
      return dispatchSearchWorkerOp({ ...req, reqId: 0 } as WorkerReq) as T;
    }
    const reqId = this.nextReqId++;
    return new Promise<T>((resolve, reject) => {
      // A wedged worker (no reply, no error) must not hang search forever:
      // reject, terminate, and drop sync state so the next call resyncs.
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('Search worker timed out'));
        this.resetWorker(new Error('Search worker timed out'));
      }, 30_000);
      this.pending.set(reqId, {
        resolve: (v) => { clearTimeout(timer); (resolve as (x: unknown) => void)(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        w.postMessage({ ...req, reqId });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(e instanceof Error ? e : new Error(String(e)));
        this.resetWorker(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private collectActive(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
  ): { id: string; name: string; dataset: OsmDataset }[] {
    if (regions.length > 0) {
      return regions.map((r) => ({ id: r.id, name: r.name, dataset: r.dataset }));
    }
    if (fallbackDataset) {
      return [{ id: '__active__', name: '', dataset: fallbackDataset }];
    }
    return [];
  }

  async syncRegions(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
  ): Promise<{ sqliteRegions: { id: string; name: string; searchDb: string }[]; workerRegionIds: string[] }> {
    const active = this.collectActive(regions, fallbackDataset);
    const activeIds = new Set(active.map((r) => r.id));
    const removeIds: string[] = [];
    for (const oldId of this.synced.keys()) {
      if (!activeIds.has(oldId)) {
        removeIds.push(oldId);
        this.synced.delete(oldId);
      }
    }

    const toSync: WorkerRegionInput[] = [];
    const sqliteRegions: { id: string; name: string; searchDb: string }[] = [];
    const workerRegionIds: string[] = [];
    let changed = removeIds.length > 0;

    for (const r of active) {
      if (r.dataset.searchDb) {
        sqliteRegions.push({ id: r.id, name: r.name, searchDb: r.dataset.searchDb });
        if (this.synced.has(r.id) && !this.synced.get(r.id)?.searchDb) {
          removeIds.push(r.id);
        }
        const prev = this.synced.get(r.id);
        if (!prev || prev.searchDb !== r.dataset.searchDb || prev.name !== r.name) {
          this.synced.set(r.id, { name: r.name, gazRef: r.dataset.gaz, searchDb: r.dataset.searchDb });
          changed = true;
        }
        continue;
      }

      workerRegionIds.push(r.id);
      const prev = this.synced.get(r.id);
      if (!prev || prev.gazRef !== r.dataset.gaz || prev.searchDb) {
        toSync.push({ id: r.id, name: r.name, gaz: r.dataset.gaz });
        this.synced.set(r.id, { name: r.name, gazRef: r.dataset.gaz });
        changed = true;
      } else if (prev.name !== r.name) {
        toSync.push({ id: r.id, name: r.name });
        prev.name = r.name;
        changed = true;
      }
    }

    if (changed) {
      this.catCacheKey = '';
      this.catCache = null;
    }

    if (toSync.length > 0 || removeIds.length > 0) {
      await this.callWorker({ op: 'sync', regions: toSync, removeIds });
    }

    return { sqliteRegions, workerRegionIds };
  }

  async search(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
    q: string,
    near: LatLng,
    limit = 20,
  ): Promise<SearchWorkerHit[]> {
    const coord = parseCoordinateQuery(q) ?? decodePlusCode(q, near);
    if (coord) {
      return limit > 0
        ? [{ regionId: 'coordinates', regionName: 'Coordinates', score: COORDINATE_SCORE, entry: coordinateGazEntry(coord) }]
        : [];
    }

    const { sqliteRegions, workerRegionIds } = await this.syncRegions(regions, fallbackDataset);
    const parsed = parseQuery(q);
    if (!parsed) return [];

    const reqTokens = parsed.toks.filter((t) => !/^\d+$/.test(t));
    const tasks: Promise<SearchWorkerHit[]>[] = [];

    for (const sr of sqliteRegions) {
      tasks.push(
        nativeSearchCandidates(sr.searchDb, parsed.toks, reqTokens, near, Math.max(limit * 2, 24))
          .then((entries) => {
            if (!entries || !entries.length) return [];
            return scoreCandidateEntries(entries, q, near, limit).map((h) => ({
              regionId: sr.id,
              regionName: sr.name,
              score: h.score,
              entry: h.entry,
            }));
          }),
      );
    }

    if (workerRegionIds.length > 0) {
      tasks.push(
        this.callWorker<SearchWorkerHit[]>({
          op: 'search',
          q,
          near,
          limit,
          regionIds: workerRegionIds,
        }),
      );
    }

    const groups = await Promise.all(tasks);
    return groups
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async browseCategory(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
    cat: string,
    near: LatLng,
    limit = 25,
  ): Promise<SearchWorkerHit[]> {
    const { sqliteRegions, workerRegionIds } = await this.syncRegions(regions, fallbackDataset);
    const cats = categoryValuesFor(cat);
    const tasks: Promise<SearchWorkerHit[]>[] = [];

    for (const sr of sqliteRegions) {
      tasks.push(
        nativeBrowseCategory(sr.searchDb, cats, near, limit).then((entries) => {
          if (!entries) return [];
          return entries.map((e) => {
            const d = haversineM(near[0], near[1], e.lon, e.lat);
            return {
              regionId: sr.id,
              regionName: sr.name,
              score: 1000 / (1 + d / 1000),
              entry: e,
            };
          });
        }),
      );
    }

    if (workerRegionIds.length > 0) {
      tasks.push(
        this.callWorker<SearchWorkerHit[]>({
          op: 'browseCategory',
          cat,
          near,
          limit,
          regionIds: workerRegionIds,
        }),
      );
    }

    const groups = await Promise.all(tasks);
    return groups
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async reverseGeocode(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
    pos: LatLng,
    maxDistM = 1500,
  ): Promise<OfflineReverseResult | null> {
    const { sqliteRegions, workerRegionIds } = await this.syncRegions(regions, fallbackDataset);
    const tasks: Promise<OfflineReverseResult | null>[] = [];

    for (const sr of sqliteRegions) {
      tasks.push(nativeReverseGeocode(sr.searchDb, pos, maxDistM));
    }
    if (workerRegionIds.length > 0) {
      tasks.push(
        this.callWorker<OfflineReverseResult | null>({
          op: 'reverseGeocode',
          pos,
          maxDistM,
          regionIds: workerRegionIds,
        }),
      );
    }

    const hits = (await Promise.all(tasks)).filter((h): h is OfflineReverseResult => h !== null);
    if (!hits.length) return null;
    hits.sort((a, b) => a.distM - b.distM);
    return hits[0];
  }

  async categories(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
  ): Promise<CategorySummary[]> {
    const active = this.collectActive(regions, fallbackDataset);
    const key = active.map((r) => `${r.id}:${r.dataset.searchDb ?? this.gazRefId(r.dataset.gaz)}`).join('|');
    if (this.catCache && this.catCacheKey === key) return this.catCache;

    const { sqliteRegions, workerRegionIds } = await this.syncRegions(regions, fallbackDataset);
    const tasks: Promise<{ cat: string; count: number }[]>[] = [];

    for (const sr of sqliteRegions) {
      tasks.push(nativeTopCategories(sr.searchDb, 16).then((list) => list ?? []));
    }
    if (workerRegionIds.length > 0) {
      tasks.push(
        this.callWorker<{ cat: string; count: number }[]>({
          op: 'categories',
          regionIds: workerRegionIds,
        }),
      );
    }

    const counts = new Map<string, number>();
    for (const group of await Promise.all(tasks)) {
      for (const { cat, count } of group) {
        if (!isPoiCategory(cat)) continue;
        counts.set(cat, (counts.get(cat) ?? 0) + count);
      }
    }

    const summary = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([cat, count]) => ({ key: cat, label: formatCatLabel(cat), count }));
    this.catCacheKey = key;
    this.catCache = summary;
    return summary;
  }

  async suggest(
    regions: readonly Region[],
    fallbackDataset: OsmDataset | null,
    q: string,
    near?: LatLng,
  ): Promise<string | null> {
    const parsed = parseQuery(q);
    if (!parsed || parsed.norm.length < 3) return null;
    const { sqliteRegions, workerRegionIds } = await this.syncRegions(regions, fallbackDataset);

    for (const sr of sqliteRegions) {
      const hit = await nativeSuggestName(sr.searchDb, parsed.toks, parsed.norm, near);
      if (hit) return hit;
    }
    if (workerRegionIds.length > 0) {
      return this.callWorker<string | null>({
        op: 'suggest',
        q,
        near,
        regionIds: workerRegionIds,
      });
    }
    return null;
  }

  removeRegion(id: string): void {
    this.synced.delete(id);
    this.catCacheKey = '';
    this.catCache = null;
    void closeNativeSearchIndex(id);
    if (this.worker) {
      void this.callWorker({ op: 'remove', id }).catch(() => {});
    }
  }
}

const singleton = new SearchClient();

export function getSearchClient(): SearchClient {
  return singleton;
}
