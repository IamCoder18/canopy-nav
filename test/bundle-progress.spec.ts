import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { unpackBundle, importBundle, type BundleProgress } from '../src/regions/bundle';
import { removeRegion } from '../src/regions/store';

const storage = vi.hoisted(() => ({
  files: new Map<string, Blob>(),
  mount: vi.fn(async () => {}),
  unmount: vi.fn(async () => {}),
}));

vi.mock('../src/regions/artifactstore', () => ({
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
}));

vi.mock('../src/nav/valhalla-local', async (original) => ({
  ...(await original<object>()),
  getLocalValhalla: () => ({ mount: storage.mount, unmount: storage.unmount }),
}));

const fixtureBlob = () => new Blob([readFileSync(new URL('./packserver/fixture.tar.gz', import.meta.url))]);

describe('bundle progress reporting', () => {
  it('unpackBundle emits monotonic progress from 0 to 100 with artifact stage names', async () => {
    const events: BundleProgress[] = [];
    const { manifest, artifacts } = await unpackBundle(fixtureBlob(), (p) => events.push({ ...p }));

    expect(manifest.format).toBe('canopy-bundle/1');
    expect(artifacts.size).toBe(3);
    expect(events.length).toBeGreaterThanOrEqual(5);
    expect(events[0]).toEqual({ stage: 'Opening bundle…', pct: 0 });
    expect(events[events.length - 1].pct).toBe(100);

    for (let i = 1; i < events.length; i++) {
      expect(events[i].pct).toBeGreaterThanOrEqual(events[i - 1].pct);
      expect(events[i].pct).toBeLessThanOrEqual(100);
      expect(events[i].stage.length).toBeGreaterThan(0);
    }

    const stages = events.map((e) => e.stage);
    expect(stages.some((s) => s === 'Verifying routing.valhalla.tar…')).toBe(true);
    expect(stages.some((s) => s === 'Verifying search.gazetteer.jsonl.gz…')).toBe(true);
    expect(stages.some((s) => s === 'Verifying map.pmtiles…')).toBe(true);
  });

  it('importBundle emits monotonic progress from 0 to 100 across all import phases', async () => {
    const events: BundleProgress[] = [];
    const region = await importBundle(fixtureBlob(), (p) => events.push({ ...p }));

    try {
      expect(events.length).toBeGreaterThanOrEqual(8);
      expect(events[0]).toEqual({ stage: 'Opening bundle…', pct: 0 });
      expect(events[events.length - 1].pct).toBe(100);

      for (let i = 1; i < events.length; i++) {
        expect(events[i].pct).toBeGreaterThanOrEqual(events[i - 1].pct);
        expect(events[i].pct).toBeLessThanOrEqual(100);
        expect(events[i].stage.length).toBeGreaterThan(0);
      }

      const stages = events.map((e) => e.stage);
      expect(stages.some((s) => s === 'Opening bundle…')).toBe(true);
      expect(stages.some((s) => s.startsWith('Verifying '))).toBe(true);
      expect(stages.some((s) => s === 'Loading search index…')).toBe(true);
      expect(stages.some((s) => s === 'Saving offline map & pack…')).toBe(true);
      expect(stages.some((s) => s === 'Mounting routing engine…')).toBe(true);

      // Verify phase percentage ranges
      const firstVerify = events.find((e) => e.stage.startsWith('Verifying '))!;
      const firstSearch = events.find((e) => e.stage === 'Loading search index…')!;
      const firstSave = events.find((e) => e.stage === 'Saving offline map & pack…')!;
      const firstMount = events.find((e) => e.stage === 'Mounting routing engine…')!;
      expect(firstVerify.pct).toBeGreaterThanOrEqual(5);
      expect(firstVerify.pct).toBeLessThanOrEqual(45);
      expect(firstSearch.pct).toBeGreaterThanOrEqual(45);
      expect(firstSearch.pct).toBeLessThanOrEqual(65);
      expect(firstSave.pct).toBeGreaterThanOrEqual(65);
      expect(firstSave.pct).toBeLessThanOrEqual(85);
      expect(firstMount.pct).toBeGreaterThanOrEqual(85);
      expect(firstMount.pct).toBeLessThanOrEqual(100);
    } finally {
      await removeRegion(region.id);
    }
  });
});
