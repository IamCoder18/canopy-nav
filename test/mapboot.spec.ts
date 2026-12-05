/**
 * The map's style boot: adopting a style, and giving up on the network.
 *
 * The map "sometimes just doesn't render" had two causes, both in the boot and
 * both permanent when they occurred:
 *
 * 1. `adoptStyle`'s question — when is the adopted style actually live — was
 *    answered by `styledata`/`idle` listeners registered *after* `setStyle`.
 *    Measured against MapLibre 5: a `setStyle` with a style identical to the
 *    one already adopted diffs to nothing and fires **zero events, ever**,
 *    while `isStyleLoaded()` stays true. The realistic trigger is ordinary
 *    use: the boot is keyed on `[useTiles, dataset.basemap]`, so the imported
 *    map finishing its load (or a region switch) re-boots the same tile style
 *    and the map went permanently without route, destination and puck.
 *
 * 2. `buildStyle()` fetched the remote tile style with **no deadline**. Until
 *    that request settled the map held its empty placeholder style — a bare
 *    background, no map at all — and a hung request (captive portal, WiFi with
 *    no internet behind it) held it there forever, because a hang is not a
 *    failure and the offline substitute was only reached on failure.
 *
 * Both fixes are tested here against stubs — an event-driven fake map for the
 * first, an abort-aware fake fetch for the second — with no DOM, no MapLibre
 * and no network. `test/styletiles.spec.ts` mirrors `buildStyle`'s remap
 * shape; this file reaches the real function precisely because its failures
 * were about what it does *when things go wrong*.
 */

import { describe, it, expect } from 'vitest';
import { adoptStyle, type StyleTarget } from '../src/map/adoptStyle';
import { buildStyle, STYLE_TIMEOUT_MS, TILES } from '../src/map/style';
import type { StyleSpecification } from 'maplibre-gl';

const EMPTY_STYLE = { version: 8, sources: {}, layers: [] } as unknown as StyleSpecification;

/**
 * A map-shaped event target with MapLibre's `once` semantics: firing an event
 * consumes the listener, `off` detaches what is left. `onSetStyle` runs inside
 * `setStyle`, which is where MapLibre's diff path fires `style.load`.
 */
function stubTarget(opts: { loaded?: boolean; onSetStyle?: (fire: (type: string) => void) => void; throwOnSetStyle?: Error } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const offs: string[] = [];
  const sets: StyleSpecification[] = [];
  let loaded = opts.loaded ?? false;

  const fire = (type: string) => {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      set.delete(fn);
      fn();
    }
  };

  const target: StyleTarget = {
    setStyle(style) {
      sets.push(style);
      if (opts.throwOnSetStyle) throw opts.throwOnSetStyle;
      opts.onSetStyle?.(fire);
    },
    once(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    off(type, fn) {
      offs.push(type);
      listeners.get(type)?.delete(fn);
    },
    isStyleLoaded: () => loaded,
  };

  return {
    target,
    sets,
    offs,
    fire,
    setLoaded: (v: boolean) => { loaded = v; },
    pending: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

describe('adoptStyle: a style is ready when the map says so, and when it says nothing', () => {
  it('declares ready when the adopted style is already live — the zero-event diff', () => {
    // The measured failure: `setStyle` with an identical style fires no
    // `style.load`, no `styledata` and no `idle`, ever. The old code waited on
    // exactly those events and waited forever.
    const s = stubTarget({ loaded: true });
    const seen: string[] = [];
    adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'));
    expect(seen).toEqual(['ready']);
  });

  it('arms its handlers before setStyle, because style.load can fire inside it', () => {
    // MapLibre's diff path announces through `style.load` *synchronously*, from
    // inside `setStyle`. Registered after the call, that announcement is gone —
    // so the stub fires it from within its own `setStyle`.
    const s = stubTarget({
      loaded: false,
      onSetStyle: (fire) => fire('style.load'),
    });
    const seen: string[] = [];
    adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'));
    expect(seen).toEqual(['ready']);
  });

  it('does not declare a still-loading style ready early', () => {
    // The converse of the first case: while the new style is in flight the
    // news must arrive by event, or the overlays write into a half-built style.
    const s = stubTarget({ loaded: false });
    const seen: string[] = [];
    adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'));
    expect(seen).toEqual([]);
    // And the events do then carry it: `styledata`, then `idle`.
    s.fire('styledata');
    s.fire('idle');
    expect(seen).toEqual(['ready', 'ready']);
  });

  it('lets every announcement re-run the caller', () => {
    // `styledata` can arrive before the sources exist (an overlay pass no-ops
    // then) and `idle` arrives with everything in place. First-event-wins
    // trades one stuck map for another, so each announcement calls again and
    // the caller makes its own state change idempotent.
    const s = stubTarget({ loaded: true });
    let calls = 0;
    adoptStyle(s.target, EMPTY_STYLE, () => { calls += 1; });
    s.fire('styledata');
    s.fire('idle');
    expect(calls).toBe(3);
  });

  it('listens for all three announcements', () => {
    const s = stubTarget({ loaded: false });
    const seen: string[] = [];
    adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'));
    for (const type of ['style.load', 'styledata', 'idle']) {
      s.fire(type);
    }
    expect(seen).toHaveLength(3);
  });

  it('detaches every pending handler on dispose', () => {
    // The boot effect's cleanup must take the handlers with it: an abandoned
    // boot left free to announce would report readiness for a style the map
    // has since been talked out of.
    const s = stubTarget({ loaded: false });
    const seen: string[] = [];
    const dispose = adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'));
    dispose();
    expect(s.pending('style.load')).toBe(0);
    expect(s.pending('styledata')).toBe(0);
    expect(s.pending('idle')).toBe(0);
    for (const type of ['style.load', 'styledata', 'idle']) s.fire(type);
    expect(seen).toEqual([]);
  });

  it('leaves no handler behind when the style cannot be handed over at all', () => {
    const boom = new Error('Style is not done loading.');
    const s = stubTarget({ loaded: true, throwOnSetStyle: boom });
    const seen: string[] = [];
    expect(() => adoptStyle(s.target, EMPTY_STYLE, () => seen.push('ready'))).toThrow(boom);
    expect(s.offs).toEqual(['style.load', 'styledata', 'idle']);
    expect(seen).toEqual([]);
  });

  it('hands the style to the map exactly as given', () => {
    const s = stubTarget({ loaded: true });
    adoptStyle(s.target, EMPTY_STYLE, () => {});
    expect(s.sets).toEqual([EMPTY_STYLE]);
  });
});

/* ------------------------------------------------------------------ */

/**
 * A `fetch` that never settles but honours its abort signal — which is what
 * the real `fetch` does, and what makes the timeout below observable. A plain
 * never-resolving promise would not be aborted by anything.
 */
const hangingFetch: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')));
  });

/** Headers answered, body stalled: the deadline must cover the read too. */
const stallingBody: typeof fetch = (_url, init) =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: () =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')));
      }),
  } as unknown as Response);

/** A minimal upstream `liberty`-shaped document. */
const upstream = {
  version: 8,
  sources: { maplibre: { type: 'vector', url: 'https://tiles.example/tiles.json' } },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } },
    { id: 'water', type: 'fill', source: 'maplibre', 'source-layer': 'water', paint: { 'fill-color': '#0000ff' } },
  ],
  glyphs: 'https://tiles.example/fonts/{fontstack}/{range}.pbf',
};

const okFetch = (body: unknown): typeof fetch =>
  (async () => ({ ok: true, status: 200, json: async () => structuredClone(body) }) as unknown as Response);

describe('buildStyle: the network is a request that can end', () => {
  it('is fetched from the declared tile host, with a signal it can be aborted by', async () => {
    let requested: string | null = null;
    let signal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (url, init) => {
      requested = String(url);
      signal = init?.signal ?? undefined;
      return okFetch(upstream)(url, init);
    };
    await buildStyle({ fetcher });
    expect(requested).toBe(TILES);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('transforms the fetched style as before', async () => {
    const style = await buildStyle({ fetcher: okFetch(upstream) });
    // The night palette is applied...
    expect((style.layers as { id: string }[])[0]).toMatchObject({ id: 'background' });
    // ...the overlay sources are merged in so the overlay layers always resolve...
    expect(style.sources['canopy-route']).toBeDefined();
    // ...and the overlay layers ride along at the end.
    const ids = (style.layers as { id: string }[]).map((l) => l.id);
    expect(ids).toContain('canopy-route');
    expect(style.glyphs).toContain('{fontstack}');
  });

  it('throws on an HTTP error, so the offline style is substituted', async () => {
    const fetcher: typeof fetch = async () => ({ ok: false, status: 503 }) as unknown as Response;
    await expect(buildStyle({ fetcher })).rejects.toThrow(/HTTP 503/);
  });

  it('propagates a refused connection', async () => {
    const fetcher: typeof fetch = async () => { throw new TypeError('Failed to fetch'); };
    await expect(buildStyle({ fetcher })).rejects.toThrow(/Failed to fetch/);
  });

  it('gives up on a request that hangs, instead of rendering nothing forever', async () => {
    // The bug: no deadline meant the map held its empty placeholder style —
    // background only, no map — for as long as the network misbehaved.
    await expect(buildStyle({ fetcher: hangingFetch, timeoutMs: 20 })).rejects.toThrow(/Timed out/);
  });

  it('gives up on a body that stalls after its headers', async () => {
    await expect(buildStyle({ fetcher: stallingBody, timeoutMs: 20 })).rejects.toThrow(/Timed out/);
  });

  it('defaults to a real deadline, in the order of the app’s other ones', () => {
    // Not `Infinity`, and not so short a slow phone loses the better
    // cartography on a connection that would have answered.
    expect(STYLE_TIMEOUT_MS).toBeGreaterThanOrEqual(3_000);
    expect(STYLE_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});
