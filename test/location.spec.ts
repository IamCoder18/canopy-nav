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
});
