import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Capacitor } from '@capacitor/core';
import {
  canonicalRegionKey,
  diskGate,
  importBundle,
  importBundleFromArtifact,
  validateManifest,
  type BundleManifest,
} from '../src/regions/bundle';
import { putArtifact } from '../src/regions/artifactstore';
import { bundleRecords, writeBundleRecord, type BundleRecord } from '../src/regions/bundlestore';
import { getNativeFreeSpace, downloadNativeFile } from '../src/regions/artifactstore';
import { listCatalog, isBuildUpdateAvailable } from '../src/regions/service';
import { regionLib } from '../src/regions/store';

const storage = vi.hoisted(() => ({
  files: new Map<string, Blob>(),
  mount: vi.fn(async () => {}),
  unmount: vi.fn(async () => {}),
  freeSpace: 1_000_000_000,
  isNative: false,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => storage.isNative,
  },
  registerPlugin: () => ({
    readRange: vi.fn(),
    getFreeSpace: vi.fn(async () => ({ bytes: storage.freeSpace })),
    downloadToFile: vi.fn(async ({ url }: { url: string }) => ({ bytes: url.length })),
  }),
}));

vi.mock('../src/regions/artifactstore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/regions/artifactstore')>();
  return {
    ...actual,
    putArtifact: vi.fn(async (id: string, name: string, b: Blob) => {
      storage.files.set(`${id}/${name}`, b);
    }),
    getArtifact: vi.fn(async (id: string, name: string) => storage.files.get(`${id}/${name}`)),
    deleteArtifacts: vi.fn(async (id: string) => {
      for (const k of storage.files.keys()) if (k.startsWith(`${id}/`)) storage.files.delete(k);
    }),
    readRange: vi.fn(async (id: string, name: string, offset: number, len: number) =>
      storage.files.get(`${id}/${name}`)!.slice(offset, offset + len).arrayBuffer(),
    ),
  };
});

vi.mock('../src/nav/valhalla-local', async (original) => ({
  ...(await original<object>()),
  getLocalValhalla: () => ({ mount: storage.mount, unmount: storage.unmount }),
}));

const fixtureGz = () => readFileSync(new URL('./packserver/fixture.tar.gz', import.meta.url));
const fixtureManifest = (): BundleManifest =>
  validateManifest(JSON.parse(readFileSync(new URL('./packserver/manifest.json', import.meta.url), 'utf8')));

/** Build a bundle Blob with a patched `manifest.json` (preserving the 3 artifacts). */
function makeBundleVariant(patchManifest: (m: BundleManifest) => BundleManifest): Blob {
  const tar = Buffer.from(gunzipSync(fixtureGz()));
  // manifest.json is the first 512-byte ustar entry in fixture.tar.gz
  const sizeStr = tar.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
  const oldSize = parseInt(sizeStr, 8);
  const oldPadded = Math.ceil(oldSize / 512) * 512;
  const oldManifest = JSON.parse(tar.subarray(512, 512 + oldSize).toString('utf8')) as BundleManifest;
  const newManifestBytes = Buffer.from(JSON.stringify(patchManifest(oldManifest), null, 2), 'utf8');
  const newPadded = Math.ceil(newManifestBytes.length / 512) * 512;

  const header = Buffer.from(tar.subarray(0, 512));
  header.fill(0, 124, 136);
  header.write(newManifestBytes.length.toString(8).padStart(11, '0'), 124, 11, 'ascii');
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

  const body = Buffer.alloc(newPadded);
  newManifestBytes.copy(body);
  const rest = tar.subarray(512 + oldPadded);
  return new Blob([gzipSync(Buffer.concat([header, body, rest]))]);
}

describe('pack versioning, atomic replacement, native storage & catalog', () => {
  beforeEach(async () => {
    storage.files.clear();
    storage.mount.mockReset();
    storage.unmount.mockReset();
    storage.isNative = false;
    storage.freeSpace = 1_000_000_000;
    for (const id of regionLib.ids) regionLib.remove(id);
    for (const rec of await bundleRecords()) await writeBundleRecord(null, rec.id);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computes canonicalRegionKey from normalized region name and sorted input filenames', () => {
    const m1 = fixtureManifest();
    const m2: BundleManifest = {
      ...m1,
      region: { ...m1.region, name: `  ${m1.region.name.toUpperCase()}  ` },
      inputs: [...m1.inputs].reverse(),
    };
    expect(canonicalRegionKey(m1)).toBe(canonicalRegionKey(m2));
  });

  it('returns null on web for native free space and native file downloads', async () => {
    expect(Capacitor.isNativePlatform()).toBe(false);
    expect(await getNativeFreeSpace()).toBeNull();
    expect(await downloadNativeFile('bld_1', 'map.pmtiles', 'https://example.org/m.pmtiles')).toBeNull();
  });

  it('gates disk space using getNativeFreeSpace on native platforms', async () => {
    storage.isNative = true;
    const m = fixtureManifest();
    storage.freeSpace = 10;
    await expect(diskGate(m)).rejects.toThrow('Not enough storage');

    storage.freeSpace = 500_000_000;
    await expect(diskGate(m)).resolves.toBeUndefined();
  });

  it('imports a bundle staged in artifact storage without a heap Blob', async () => {
    // The pack flows stage downloads with downloadToArtifact and install via
    // importBundleFromArtifact: the compressed bundle is paged out of storage
    // (readRange) instead of ever becoming a heap Blob to unpack.
    await putArtifact('dl-stage', 'bundle.tar.gz', new Blob([fixtureGz()]));
    const region = await importBundleFromArtifact('dl-stage', 'bundle.tar.gz');
    expect(region.name).toBeTruthy();
    expect(storage.mount).toHaveBeenCalledTimes(1);
    // Installed under its own generation id, artifacts written there.
    expect([...storage.files.keys()].some((k) => k.endsWith('/map.pmtiles'))).toBe(true);
    for (const id of regionLib.ids) regionLib.remove(id);
  });

  it('atomically replaces superseded bundle records after the new pack mounts', async () => {
    const v1 = await importBundle(new Blob([fixtureGz()]));
    const afterV1 = await bundleRecords();
    expect(afterV1).toHaveLength(1);
    expect(afterV1[0].regionKey).toBeTruthy();

    const events: string[] = [];
    storage.mount.mockImplementation(async (id: string) => {
      events.push(`mount:${id}`);
    });
    storage.unmount.mockImplementation(async (id: string) => {
      events.push(`unmount:${id}`);
    });

    const v2Blob = makeBundleVariant((m) => ({
      ...m,
      build: { ...m.build, id: 'bld_fixture_v2', created: '2026-12-06T00:00:00Z' },
    }));
    const v2 = await importBundle(v2Blob);

    expect(v2.id).not.toBe(v1.id);
    // New region mounts BEFORE old region is unmounted.
    expect(events).toEqual([`mount:${v2.id}`, `unmount:${v1.id}`]);
    const records = await bundleRecords();
    expect(records.map((r) => r.id)).toEqual([v2.id]);
    expect(regionLib.get(v1.id)).toBeUndefined();
    expect(regionLib.get(v2.id)).toBeDefined();
    expect([...storage.files.keys()].some((k) => k.startsWith(`${v1.id}/`))).toBe(false);
    expect(storage.files.has(`${v2.id}/map.pmtiles`)).toBe(true);
  });

  it('keeps the installed old bundle untouched if mounting the replacement fails', async () => {
    const v1 = await importBundle(new Blob([fixtureGz()]));
    storage.mount.mockRejectedValueOnce(new Error('WASM out of memory'));

    const v2Blob = makeBundleVariant((m) => ({
      ...m,
      build: { ...m.build, id: 'bld_fixture_v2_fail', created: '2026-12-06T00:00:00Z' },
    }));
    await expect(importBundle(v2Blob)).rejects.toThrow('WASM out of memory');

    const records = await bundleRecords();
    expect(records.map((r) => r.id)).toEqual([v1.id]);
    expect(regionLib.get(v1.id)).toBeDefined();
    expect(storage.files.has(`${v1.id}/map.pmtiles`)).toBe(true);
  });

  it('fetches optional JSON pack catalogs and detects newer builds', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
    expect(await listCatalog('https://packs.example.org/catalog.json')).toEqual([]);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        builds: [
          {
            id: 'bld_newer',
            region: 'Fixture',
            created: '2026-12-06T12:00:00Z',
            inputs: [{ filename: 'fixture.osm.pbf', bytes: 1024 }],
          },
        ],
      }),
    });
    const cat = await listCatalog('https://packs.example.org/catalog.json');
    expect(cat).toHaveLength(1);
    expect(cat[0].id).toBe('bld_newer');

    const installed: BundleRecord[] = [
      {
        id: 'service-bld_old-1',
        manifest: {
          ...fixtureManifest(),
          build: { ...fixtureManifest().build, id: 'bld_old', created: '2026-12-01T00:00:00Z' },
          region: { ...fixtureManifest().region, name: 'Fixture' },
          inputs: [
            {
              filename: 'fixture.osm.pbf',
              bytes: 1024,
              sha256: 'a'.repeat(64),
              sorted: true,
              resorted: false,
            },
          ],
        },
      },
    ];

    expect(isBuildUpdateAvailable({ ...cat[0], state: 'done' }, installed)).toBe(true);
    expect(
      isBuildUpdateAvailable(
        { id: 'bld_old', created: '2026-12-06T12:00:00Z', region: 'Fixture', inputs: [{ filename: 'fixture.osm.pbf' }], state: 'done' },
        installed,
      ),
    ).toBe(false);
    expect(
      isBuildUpdateAvailable(
        { id: 'bld_older', created: '2026-11-01T00:00:00Z', region: 'Fixture', inputs: [{ filename: 'fixture.osm.pbf' }], state: 'done' },
        installed,
      ),
    ).toBe(false);
    expect(
      isBuildUpdateAvailable(
        { id: 'bld_other', created: '2026-12-06T12:00:00Z', region: 'Other Region', inputs: [{ filename: 'other.osm.pbf' }], state: 'done' },
        installed,
      ),
    ).toBe(false);
  });

  it('treats bld_* region names identically in canonicalRegionKey and isBuildUpdateAvailable', async () => {
    const b1 = makeBundleVariant((m) => ({
      ...m,
      build: { ...m.build, id: 'bld_alpha_1', created: '2026-12-01T00:00:00Z' },
      region: { ...m.region, name: 'bld_alpha_1' },
    }));
    const r1 = await importBundle(b1);
    const recordsAfter1 = await bundleRecords();
    expect(recordsAfter1).toHaveLength(1);
    expect(recordsAfter1[0].regionKey).toBe('|fixture.osm.pbf');

    expect(
      isBuildUpdateAvailable(
        {
          id: 'bld_alpha_2',
          created: '2026-12-06T00:00:00Z',
          region: 'bld_alpha_2',
          inputs: [{ filename: 'fixture.osm.pbf' }],
          state: 'done',
        },
        recordsAfter1,
      ),
    ).toBe(true);

    const b2 = makeBundleVariant((m) => ({
      ...m,
      build: { ...m.build, id: 'bld_alpha_2', created: '2026-12-06T00:00:00Z' },
      region: { ...m.region, name: 'bld_alpha_2' },
    }));
    const r2 = await importBundle(b2);
    const recordsAfter2 = await bundleRecords();
    expect(recordsAfter2.map((r) => r.id)).toEqual([r2.id]);
    expect(regionLib.get(r1.id)).toBeUndefined();
    expect(regionLib.get(r2.id)).toBeDefined();
  });
});
