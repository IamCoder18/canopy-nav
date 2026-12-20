import { Capacitor } from '@capacitor/core';
import type { OsmDataset } from '../osm/engine.worker';
import type { GazEntry } from '../search/gaz';
import { openNativeSearchIndex, closeNativeSearchIndex } from '../search/nativeSearch';
import type { Region, RegionMeta } from '../osm/regions';
import { parseTarIndex, getLocalValhalla } from '../nav/valhalla-local';
import { savePack, deletePack } from './packstore';
import * as artifactStore from './artifactstore';
import { bundleRecords, writeBundleRecord } from './bundlestore';

export interface BundleProgress {
  stage: string;
  pct: number;
}
const yieldFrame = () => new Promise<void>((r) => setTimeout(r, 0));

export interface BundleArtifact {
  name: string; role: 'routing' | 'search' | 'search-index' | 'basemap'; format: string; bytes: number; sha256: string;
  'content-type': string; tiles?: number; entries?: number; minzoom?: number; maxzoom?: number;
}
export interface BundleManifest {
  format: 'canopy-bundle/1';
  build: { id: string; created: string; packserver: string; valhalla: string };
  region: { name: string; bbox: [number, number, number, number]; counts: OsmDataset['counts'] };
  inputs: { filename: string; bytes: number; sha256: string; sorted: boolean; resorted: boolean }[];
  artifacts: BundleArtifact[];
}
const FORMATS = {
  'routing.valhalla.tar': ['routing', 'valhalla-gph-tar/1'],
  'search.gazetteer.jsonl.gz': ['search', 'canopy-gazetteer/1'],
  'search.sqlite': ['search-index', 'sqlite-fts4/1'],
  'map.pmtiles': ['basemap', 'pmtiles/3'],
} as const;
const REQUIRED_ARTIFACTS = ['routing.valhalla.tar', 'search.gazetteer.jsonl.gz', 'map.pmtiles'] as const;
export function validateManifest(value: unknown): BundleManifest {
  if (!value || typeof value !== 'object') throw new Error('Invalid bundle manifest');
  const m = value as BundleManifest;
  if (m.format !== 'canopy-bundle/1' || !m.build || typeof m.build.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(m.build.id) || !m.region || typeof m.region.name !== 'string' || !Array.isArray(m.region.bbox) || m.region.bbox.length !== 4 || !m.region.bbox.every(Number.isFinite)) throw new Error('Unsupported or invalid bundle manifest');
  const [w,s,e,n] = m.region.bbox;
  if (w < -180 || e > 180 || s < -90 || n > 90 || w > e || s > n || !m.region.counts || !['nodes','ways','routable'].every((k) => Number.isSafeInteger(m.region.counts[k as keyof OsmDataset['counts']]) && m.region.counts[k as keyof OsmDataset['counts']] >= 0)) throw new Error('Invalid bundle region');
  if (!Number.isFinite(Date.parse(m.build.created)) || typeof m.build.valhalla !== 'string' || typeof m.build.packserver !== 'string') throw new Error('Invalid bundle build provenance');
  if (!Array.isArray(m.inputs) || !m.inputs.length || m.inputs.some((i) => !i || !/^[a-f0-9]{64}$/.test(i.sha256) || typeof i.filename !== 'string' || !i.filename.trim() || !Number.isSafeInteger(i.bytes) || i.bytes < 0 || typeof i.sorted !== 'boolean' || typeof i.resorted !== 'boolean')) throw new Error('Invalid bundle input provenance');
  if (!Array.isArray(m.artifacts) || m.artifacts.length < 3 || m.artifacts.length > 4) throw new Error('Bundle must contain routing, search and map artifacts');
  const seen = new Set<string>();
  for (const a of m.artifacts) {
    if (!a || typeof a.name !== 'string' || !Object.prototype.hasOwnProperty.call(FORMATS,a.name)) throw new Error('Invalid bundle artifact');
    const f = FORMATS[a.name as keyof typeof FORMATS];
    if (!f || seen.has(a.name) || f[0] !== a.role || f[1] !== a.format || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || !/^[a-f0-9]{64}$/.test(a.sha256)) throw new Error('Invalid bundle artifact');
    seen.add(a.name);
  }
  if (!REQUIRED_ARTIFACTS.every((name) => seen.has(name))) throw new Error('Bundle must contain routing, search and map artifacts');
  if (!Number.isSafeInteger(m.artifacts.reduce((n,a) => n+a.bytes,0))) throw new Error('Invalid bundle size');
  return m;
}
/** Canonical key for matching replacement builds to an installed region. */
export function canonicalRegionKey(
  m: Pick<BundleManifest, 'region' | 'inputs'> & { build?: BundleManifest['build'] },
): string {
  const rawName = m.region.name.trim().toLowerCase().replace(/\s+/g, ' ');
  const name = /^bld_/i.test(rawName) ? '' : rawName;
  const inputs = m.inputs.map((i) => i.filename.trim().toLowerCase()).filter(Boolean).sort();
  // Both components empty would make every such bundle collide on "|".
  // Fall back to the build id so the key is unique to this build and never
  // replaces (or is replaced by) a different bundle.
  if (!name && inputs.length === 0) return `unique|${m.build?.id ?? crypto.randomUUID()}`;
  return `${name}|${inputs.join(',')}`;
}

export async function diskGate(manifestOrBytes: Pick<BundleManifest, 'artifacts'> | number): Promise<void> {
  const needed = typeof manifestOrBytes === 'number'
    ? manifestOrBytes
    : manifestOrBytes.artifacts.reduce((n, a) => n + a.bytes, 0);
  if (!Number.isFinite(needed) || needed <= 0) return;
  const nativeFree = Object.prototype.hasOwnProperty.call(artifactStore, 'getNativeFreeSpace')
    ? await artifactStore.getNativeFreeSpace()
    : null;
  if (nativeFree !== null) {
    if (nativeFree < needed) {
      throw new Error(`Not enough storage for this bundle (${Math.ceil(needed / 1048576)} MB needed). Remove a region first.`);
    }
    return;
  }
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
  const { quota, usage } = await navigator.storage.estimate();
  // Artifacts are unpacked once; no retained compressed transport archive.
  if (quota != null && quota - (usage ?? 0) < needed) throw new Error(`Not enough storage for this bundle (${Math.ceil(needed / 1048576)} MB needed). Remove a region first.`);
}
export async function loadGazetteer(blob: Blob, onProgress?: (loaded: number) => void): Promise<GazEntry[]> {
  const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream()).getReader();
  const entries: GazEntry[] = []; let pending = ''; const ids = new Set<string>();
  let linesSinceReport = 0;
  let linesSinceYield = 0;
  const line = (s: string) => {
    if (!s.trim()) return;
    const e = JSON.parse(s) as GazEntry & { type: string; id: string };
    if (!e || ['city','state','country','street'].some((k) => e[k as keyof GazEntry] != null && typeof e[k as keyof GazEntry] !== 'string')) throw new Error('Invalid gazetteer context');
    if (!/^(node|way|relation)\/-?\d+$/.test(e.id) || typeof e.name !== 'string' || !Number.isFinite(e.lat) || !Number.isFinite(e.lon) || Math.abs(e.lat) > 90 || Math.abs(e.lon) > 180 || typeof e.type !== 'string' || typeof e.osm !== 'string' || typeof e.importance !== 'number' || e.importance < 0 || e.importance > 1 || !Array.isArray(e.alt) || e.alt.some((a) => typeof a !== 'string') || (e.house != null && typeof e.house !== 'string')) throw new Error('Invalid gazetteer entry');
    if (!ids.has(e.id)) {
      ids.add(e.id);
      entries.push({ ...e, cat: e.type === 'poi' ? e.osm.split('/')[1] : e.type === 'house' ? 'address' : e.type, rank: e.importance * 100 });
      linesSinceReport++;
      linesSinceYield++;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let at;
      while ((at = pending.indexOf('\n')) >= 0) {
        line(pending.slice(0, at));
        pending = pending.slice(at + 1);
        if (onProgress && linesSinceReport >= 500) {
          linesSinceReport = 0;
          onProgress(entries.length);
        }
        if (linesSinceYield >= 4000) {
          linesSinceYield = 0;
          await yieldFrame();
        }
      }
      if (pending.length > 1024 * 1024) throw new Error('Gazetteer line is too large');
      if (onProgress && linesSinceReport > 0) {
        linesSinceReport = 0;
        onProgress(entries.length);
      }
    }
    line(pending);
    onProgress?.(entries.length);
  }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return entries;
}
/** Strict streaming ustar reader: checksum, bounds, paths and duplicate checks.
 * At most one artifact is buffered for WebCrypto; no whole-bundle inflate. */
export async function unpackBundle(blob: Blob, onProgress?: (p: BundleProgress) => void): Promise<{ manifest: BundleManifest; artifacts: Map<string, Blob> }> {
  return unpackBundleStream(blob.stream(), onProgress);
}
/** `unpackBundle` over an arbitrary compressed source stream — the file-backed
 * path pages an artifact out of storage instead of holding a heap Blob. */
export async function unpackBundleStream(source: ReadableStream<Uint8Array>, onProgress?: (p: BundleProgress) => void): Promise<{ manifest: BundleManifest; artifacts: Map<string, Blob> }> {
  let lastPct = -1;
  let lastStage = '';
  const emit = (stage: string, pct: number) => {
    if (!onProgress) return;
    const clamped = Math.max(lastPct, Math.min(100, Math.round(pct)));
    if (clamped === lastPct && stage === lastStage) return;
    lastPct = clamped;
    lastStage = stage;
    onProgress({ stage, pct: clamped });
  };
  emit('Opening bundle…', 0);
  await yieldFrame();
  const reader = (source as ReadableStream<BufferSource>).pipeThrough(new DecompressionStream('gzip')).getReader();
  let chunk = new Uint8Array(0), offset = 0;
  async function take(n: number): Promise<Uint8Array> {
    const result = new Uint8Array(n); let got = 0;
    while (got < n) {
      if (offset === chunk.length) { const r = await reader.read(); if (r.done) throw new Error('Truncated bundle'); chunk = r.value; offset = 0; }
      const len = Math.min(n - got, chunk.length - offset); result.set(chunk.subarray(offset, offset + len), got); got += len; offset += len;
    } return result;
  }
  const artifacts = new Map<string, Blob>(); let manifest: BundleManifest | null = null;
  let totalBytes = 1;
  let doneBytes = 0;
  const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0.*$/s, '');
  try {
    for (;;) {
      const h = await take(512); if (h.every((n) => n === 0)) break;
      const sum = h.reduce((n,v,i) => n + (i >= 148 && i < 156 ? 32 : v), 0);
      if (sum !== parseInt(text(h.subarray(148,156)).trim(),8) || text(h.subarray(257,263)) !== 'ustar') throw new Error('Invalid bundle tar header');
      const name = text(h.subarray(0,100)); const size = parseInt(text(h.subarray(124,136)).trim(),8);
      if (text(h.subarray(345,500)) || (h[156] !== 48 && h[156] !== 0) || !Number.isSafeInteger(size) || size < 0 || artifacts.has(name)) throw new Error('Unsafe bundle entry');
      if (name === 'manifest.json') {
        if (manifest || artifacts.size || size > 1024 * 1024) throw new Error('Manifest must be the first bundle entry');
        manifest = validateManifest(JSON.parse(new TextDecoder().decode(await take(size)))); await diskGate(manifest);
        totalBytes = Math.max(1, manifest.artifacts.reduce((n, a) => n + a.bytes, 0));
      } else {
        const a = manifest?.artifacts.find((a) => a.name === name);
        if (!a || a.bytes !== size) throw new Error('Unexpected artifact or size mismatch');
        const stage = `Verifying ${name}…`;
        const artifactStart = doneBytes;
        emit(stage, 11 + (artifactStart / totalBytes) * 89);
        await yieldFrame();
        const parts: ArrayBuffer[] = []; let left = size; let readInArtifact = 0;
        while (left) {
          const b = await take(Math.min(left, 1024 * 1024));
          parts.push(b.buffer as ArrayBuffer);
          left -= b.length;
          readInArtifact += b.length;
          emit(stage, 11 + ((artifactStart + readInArtifact * 0.85) / totalBytes) * 89);
        }
        const file = new Blob(parts);
        parts.length = 0;
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2,'0')).join('');
        if (hash !== a.sha256) throw new Error(`Checksum mismatch for ${name}`);
        doneBytes += size;
        emit(stage, 11 + (doneBytes / totalBytes) * 89);
        artifacts.set(name,file);
      }
      if (size % 512) await take(512 - size % 512);
    }
    // Drain gzip to validate its CRC/trailer too. Only zero tar padding allowed.
    if (chunk.subarray(offset).some((b) => b !== 0)) throw new Error('Trailing data in bundle');
    for (;;) { const r = await reader.read(); if (r.done) break; if (r.value.some((b) => b !== 0)) throw new Error('Trailing data in bundle'); }
    if (!manifest || artifacts.size !== manifest.artifacts.length) throw new Error('Incomplete bundle');
    emit(lastStage || 'Verifying bundle…', 100);
    return { manifest, artifacts };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function metadata(
  m: BundleManifest,
  id: string,
  gaz: GazEntry[],
  opts?: { searchDb?: string; gazCount?: number },
): { meta: RegionMeta; dataset: OsmDataset } {
  const count = opts?.gazCount ?? gaz.length;
  return {
    meta: {
      id,
      name: m.region.name,
      code: 'service',
      bbox: m.region.bbox,
      counts: m.region.counts,
      bytes: m.artifacts.reduce((n, a) => n + a.bytes, 0),
      loadedAt: Date.parse(m.build.created),
      gazetteerSize: count,
      buildId: m.build.id,
      inputHashes: m.inputs.map((i) => i.sha256),
    },
    dataset: {
      gaz,
      ...(opts?.searchDb ? { searchDb: opts.searchDb, gazCount: count } : {}),
      bbox: m.region.bbox,
      counts: m.region.counts,
      roads: [],
      water: [],
      green: [],
      basemap: id,
      buildId: m.build.id,
    },
  };
}
export async function importBundle(blob: Blob, onProgress?: (p: BundleProgress) => void): Promise<Region> {
  return importBundleStream(blob.stream(), onProgress);
}
/** Page an artifact out of storage 1 MiB at a time (web OPFS slice / native
 * range read) — the staged bundle is never a heap Blob on either platform. */
function artifactSourceStream(id: string, name: string): ReadableStream<Uint8Array> {
  const CHUNK = 1024 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buf = await artifactStore.readRange(id, name, offset, CHUNK);
        if (buf.byteLength === 0) { controller.close(); return; }
        controller.enqueue(new Uint8Array(buf));
        offset += buf.byteLength;
        if (buf.byteLength < CHUNK) controller.close();
      } catch (e) { controller.error(e); }
    },
  });
}
/**
 * File-backed import for downloaded bundles: `PackService.downloadToArtifact`
 * stages the compressed bundle in artifact storage, and this pages it back
 * through the same streaming unpack. The one heap copy that remains is the
 * routing tar's ArrayBuffer — `parseTarIndex`/`savePack` need random access
 * and the engine worker takes ownership of that exact buffer at mount.
 */
export async function importBundleFromArtifact(destId: string, name: string, onProgress?: (p: BundleProgress) => void): Promise<Region> {
  return importBundleStream(artifactSourceStream(destId, name), onProgress);
}
async function importBundleStream(source: ReadableStream<Uint8Array>, onProgress?: (p: BundleProgress) => void): Promise<Region> {
  let lastPct = -1;
  let lastStage = '';
  const emit = (stage: string, pct: number) => {
    if (!onProgress) return;
    const clamped = Math.max(lastPct, Math.min(100, Math.round(pct)));
    if (clamped === lastPct && stage === lastStage) return;
    lastPct = clamped;
    lastStage = stage;
    onProgress({ stage, pct: clamped });
  };
  const { manifest: m, artifacts } = await unpackBundleStream(
    source,
    onProgress ? (p) => emit(p.stage, p.pct * 0.45) : undefined,
  );
  const { regionLib } = await import('./store');
  // Unique generation key: failed replacements cannot corrupt installed files.
  const id = `service-${m.build.id}-${crypto.randomUUID()}`;
  let sqliteBlob = artifacts.get('search.sqlite') ?? null;
  const expectedEntries =
    m.artifacts.find((a) => a.name === 'search.sqlite')?.entries ??
    m.artifacts.find((a) => a.name === 'search.gazetteer.jsonl.gz')?.entries;
  const canTryNativeSqlite = !!sqliteBlob && Capacitor.isNativePlatform();

  emit('Loading search index…', 45);
  await yieldFrame();
  let gaz: GazEntry[] = [];
  let searchDb: string | undefined;
  let gazCount: number | undefined;
  if (!canTryNativeSqlite) {
    gaz = await loadGazetteer(
      artifacts.get('search.gazetteer.jsonl.gz')!,
      onProgress
        ? (loaded) => {
            const frac = typeof expectedEntries === 'number' && Number.isFinite(expectedEntries) && expectedEntries > 0
              ? Math.min(1, loaded / expectedEntries)
              : loaded / (loaded + 5000);
            emit('Loading search index…', 45 + frac * 20);
          }
        : undefined,
    );
  }
  const data = await artifacts.get('routing.valhalla.tar')!.arrayBuffer();
  // Consumed as Blobs from here on: release each artifact as its copy lands
  // in storage so the whole set is never held alongside the routing buffer.
  artifacts.delete('routing.valhalla.tar');
  const bytes = new Uint8Array(data);
  const tiles = parseTarIndex((into, at) => { const b = bytes.subarray(at,at+into.length); into.set(b); return b.length; },bytes.length).filter((e) => /^\d+\/(?:\d+\/)*\d+\.gph$/.test(e.name)).length;
  if (!tiles) throw new Error('Bundle contains no Valhalla routing tiles');
  const map = new Uint8Array(await artifacts.get('map.pmtiles')!.slice(0,127).arrayBuffer());
  if (new TextDecoder().decode(map.subarray(0,7)) !== 'PMTiles' || map[7] !== 3 || map[99] !== 1) throw new Error('Unsupported map archive');
  const info = { bytes: data.byteLength, tiles, buildId: m.build.id, inputHashes: m.inputs.map((i) => i.sha256) };
  const regionKey = canonicalRegionKey(m);
  const newCreated = Date.parse(m.build.created);
  const superseded = (await bundleRecords()).filter((r) => {
    if (r.id === id || (r.regionKey ?? canonicalRegionKey(r.manifest)) !== regionKey) return false;
    // Never downgrade: an older-or-equal build does not replace a newer
    // installed one for the same region/inputs; both stay installed.
    const oldCreated = Date.parse(r.manifest.build.created);
    if (Number.isFinite(oldCreated) && Number.isFinite(newCreated) && oldCreated >= newCreated) return false;
    return true;
  });
  emit('Saving offline map & pack…', 65);
  await yieldFrame();
  let region: Region;
  try {
    await artifactStore.putArtifact(id,'search.gazetteer.jsonl.gz',artifacts.get('search.gazetteer.jsonl.gz')!);
    if (canTryNativeSqlite && sqliteBlob) {
      await artifactStore.putArtifact(id, 'search.sqlite', sqliteBlob);
      artifacts.delete('search.sqlite'); sqliteBlob = null;
      const opened = await openNativeSearchIndex(id);
      if (opened?.ok) {
        searchDb = id;
        gazCount = expectedEntries ?? opened.entries;
      } else {
        gaz = await loadGazetteer(artifacts.get('search.gazetteer.jsonl.gz')!);
      }
    }
    artifacts.delete('search.gazetteer.jsonl.gz');
    emit('Saving offline map & pack…', 70);
    await artifactStore.putArtifact(id,'map.pmtiles',artifacts.get('map.pmtiles')!);
    artifacts.delete('map.pmtiles');
    emit('Saving offline map & pack…', 77);
    await savePack(id,data,info);
    emit('Mounting routing engine…', 85);
    await yieldFrame();
    await getLocalValhalla().mount(id,data);
    emit('Mounting routing engine…', 95);
    await writeBundleRecord({ id, manifest: m, regionKey }, id);
    const { meta, dataset } = metadata(m, id, gaz, searchDb ? { searchDb, gazCount } : undefined);
    region = regionLib.add(meta,dataset); regionLib.setPack(id,info);
  } catch (e) {
    await Promise.allSettled([
      closeNativeSearchIndex(id),
      getLocalValhalla().unmount(id),
      artifactStore.deleteArtifacts(id),
      deletePack(id),
      writeBundleRecord(null,id),
    ]);
    throw e;
  }
  for (const old of superseded) {
    regionLib.remove(old.id);
    const cleanupSteps = ['closeSearch', 'unmount', 'deleteArtifacts', 'deletePack', 'writeBundleRecord'] as const;
    await closeNativeSearchIndex(old.id);
    try { (await import('../search/client')).getSearchClient().removeRegion(old.id); } catch { /* headless / test */ }
    const results = await Promise.allSettled([
      Promise.resolve(),
      getLocalValhalla().unmount(old.id),
      artifactStore.deleteArtifacts(old.id),
      deletePack(old.id),
      writeBundleRecord(null, old.id),
    ]);
    results.forEach((res, idx) => {
      if (res.status === 'rejected') {
        console.warn(`Cleanup step ${cleanupSteps[idx]} failed for superseded bundle`, old.id, res.reason);
      }
    });
    try { (await import('../map/pmtiles')).detachStoredMap(old.id); } catch { /* headless / test */ }
    if (results[4].status === 'rejected') {
      throw results[4].reason;
    }
  }
  emit('Mounting routing engine…', 100);
  return region;
}
export async function restoreBundles(): Promise<Region[]> {
  const { regionLib } = await import('./store'); const out: Region[] = [];
  for (const { id, manifest } of await bundleRecords()) {
    try {
      const m = validateManifest(manifest);
      const hasSqlite =
        Capacitor.isNativePlatform() &&
        typeof artifactStore.hasArtifact === 'function' &&
        (await artifactStore.hasArtifact(id, 'search.sqlite'));
      if (hasSqlite) {
        const opened = await openNativeSearchIndex(id);
        if (opened?.ok) {
          const expectedEntries =
            m.artifacts.find((a) => a.name === 'search.sqlite')?.entries ?? opened.entries;
          const { meta, dataset } = metadata(m, id, [], { searchDb: id, gazCount: expectedEntries });
          out.push(regionLib.add(meta, dataset));
          continue;
        }
      }
      const gaz = await loadGazetteer(await artifactStore.getArtifact(id,'search.gazetteer.jsonl.gz'));
      const { meta,dataset } = metadata(m,id,gaz);
      out.push(regionLib.add(meta,dataset));
    }
    catch (e) { console.warn('Could not restore service region', id, e); }
  } return out;
}
