import { describe, it, expect, vi, afterEach } from 'vitest';
import { watchDevice, type Fix } from '../src/nav/location';

describe('watchDevice native location bridge', () => {
  const g = globalThis as { window?: EventTarget; navigator?: { geolocation?: unknown } };
  const prevWindow = g.window;
  const prevGeolocation = g.navigator?.geolocation;

  afterEach(() => {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (g.navigator) {
      if (prevGeolocation === undefined) delete g.navigator.geolocation;
      else g.navigator.geolocation = prevGeolocation;
    }
  });

  it('delivers canopy:location fixes alongside watchPosition and removes listener on teardown', () => {
    const target = new EventTarget();
    g.window = target;
    const clearWatch = vi.fn();
    const watchPosition = vi.fn(() => 42);
    if (!g.navigator) g.navigator = {};
    g.navigator.geolocation = { watchPosition, clearWatch };

    const fixes: Fix[] = [];
    const errors: string[] = [];
    const stop = watchDevice((f) => fixes.push(f), (e) => errors.push(e));

    target.dispatchEvent(
      new CustomEvent('canopy:location', {
        detail: { lat: 51.05, lon: -114.07, heading: 90, speed: 12.5, accuracy: 4, ts: 123456 },
      }),
    );

    expect(fixes).toEqual([
      { pos: [-114.07, 51.05], heading: 90, speed: 12.5, accuracy: 4, ts: 123456 },
    ]);
    expect(errors).toEqual([]);
    expect(watchPosition).toHaveBeenCalledTimes(1);

    stop();
    expect(clearWatch).toHaveBeenCalledWith(42);

    target.dispatchEvent(
      new CustomEvent('canopy:location', {
        detail: { lat: 52.0, lon: -115.0 },
      }),
    );
    expect(fixes).toHaveLength(1);
  });

  it('preserves a missing heading as null instead of inventing north', () => {
    const target = new EventTarget();
    g.window = target;
    const clearWatch = vi.fn();
    const watchPosition = vi.fn(() => 7);
    if (!g.navigator) g.navigator = {};
    g.navigator.geolocation = { watchPosition, clearWatch };

    const fixes: Fix[] = [];
    const stop = watchDevice((f) => fixes.push(f), () => {});
    target.dispatchEvent(
      new CustomEvent('canopy:location', { detail: { lat: 51.05, lon: -114.07, speed: 3, ts: 1000 } }),
    );
    expect(fixes[0].heading).toBeNull();
    stop();
  });

  it('derives speed from positions when the receiver reports none', () => {
    const target = new EventTarget();
    g.window = target;
    if (!g.navigator) g.navigator = {};
    let success: ((p: unknown) => void) | null = null;
    const watchPosition = vi.fn((ok: (p: unknown) => void) => { success = ok; return 9; });
    const clearWatch = vi.fn();
    g.navigator.geolocation = { watchPosition, clearWatch };

    const fixes: Fix[] = [];
    const stop = watchDevice((f) => fixes.push(f), () => {});
    const at = (lon: number, ts: number) => success!({
      coords: { longitude: lon, latitude: 51.05, speed: null, heading: null, accuracy: 5 },
      timestamp: ts,
    });
    at(-114.07, 1000);
    at(-114.069, 2000); // ~70 m in 1 s
    at(-114.068, 3000);
    expect(fixes).toHaveLength(3);
    expect(fixes[0].speed).toBe(0);
    expect(fixes[2].speed).toBeGreaterThan(30);
    expect(fixes[2].heading).toBeNull();
    stop();
  });

  it('ignores a browser fix moments after a native one (dual-source dedupe)', () => {
    const target = new EventTarget();
    g.window = target;
    if (!g.navigator) g.navigator = {};
    let success: ((p: unknown) => void) | null = null;
    const watchPosition = vi.fn((ok: (p: unknown) => void) => { success = ok; return 11; });
    const clearWatch = vi.fn();
    g.navigator.geolocation = { watchPosition, clearWatch };

    const fixes: Fix[] = [];
    const stop = watchDevice((f) => fixes.push(f), () => {});
    target.dispatchEvent(
      new CustomEvent('canopy:location', { detail: { lat: 51.05, lon: -114.07, heading: 90, speed: 12.5, ts: 5000 } }),
    );
    success!({
      coords: { longitude: -114.07, latitude: 51.05, speed: null, heading: null, accuracy: 5 },
      timestamp: 5100,
    });
    // Only the native fix landed.
    expect(fixes).toHaveLength(1);
    expect(fixes[0].heading).toBe(90);
    stop();
  });
});
