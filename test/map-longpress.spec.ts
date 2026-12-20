import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { attachLongPress, LONG_PRESS_MS, type LongPressMap } from '../src/map/longPress';
import type { LatLng } from '../src/geo';

function createStubMap(unproject?: (p: { x: number; y: number }) => { lng: number; lat: number }) {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const map: LongPressMap = {
    on(type: string, fn: (e: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    off(type: string, fn: (e: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    ...(unproject ? { unproject } : {}),
  };
  const emit = (type: string, event: unknown = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };
  const listenerCount = () =>
    [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  return { map, emit, listenerCount };
}

describe('attachLongPress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires on mouse press held for 550 ms', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    emit('mousedown', { lngLat: { lng: -114.07, lat: 51.04 }, point: { x: 100, y: 100 }, originalEvent: { button: 0 } });
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([[-114.07, 51.04]]);

    detach();
  });

  it('ignores non-primary mouse buttons', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    emit('mousedown', { lngLat: { lng: -114.07, lat: 51.04 }, point: { x: 100, y: 100 }, originalEvent: { button: 2 } });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    detach();
  });

  it('cancels mouse press on mouseup, dragstart, or movement beyond threshold', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    // mouseup before delay
    emit('mousedown', { lngLat: { lng: 1, lat: 2 }, point: { x: 10, y: 10 } });
    vi.advanceTimersByTime(300);
    emit('mouseup');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // dragstart cancels
    emit('mousedown', { lngLat: { lng: 1, lat: 2 }, point: { x: 10, y: 10 } });
    vi.advanceTimersByTime(200);
    emit('dragstart');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // small jitter within 10px does NOT cancel
    emit('mousedown', { lngLat: { lng: 3, lat: 4 }, point: { x: 10, y: 10 } });
    emit('mousemove', { point: { x: 16, y: 16 } }); // hypot(6,6) ≈ 8.49 <= 10
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([[3, 4]]);

    // movement beyond 10px DOES cancel
    emit('mousedown', { lngLat: { lng: 5, lat: 6 }, point: { x: 10, y: 10 } });
    emit('mousemove', { point: { x: 21, y: 10 } }); // 11px > 10px
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([[3, 4]]);

    detach();
  });

  it('fires on single-finger touch held for 550 ms', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    emit('touchstart', {
      lngLat: { lng: -114.0719, lat: 51.0447 },
      point: { x: 50, y: 80 },
      points: [{ x: 50, y: 80 }],
    });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([[-114.0719, 51.0447]]);

    detach();
  });

  it('cancels touch press on touchend, touchcancel, touchmove > 10px, or multi-touch', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    // touchend cancels
    emit('touchstart', { lngLat: { lng: 1, lat: 2 }, point: { x: 50, y: 50 }, points: [{ x: 50, y: 50 }] });
    vi.advanceTimersByTime(200);
    emit('touchend');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // touchcancel cancels
    emit('touchstart', { lngLat: { lng: 1, lat: 2 }, point: { x: 50, y: 50 }, points: [{ x: 50, y: 50 }] });
    emit('touchcancel');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // touchmove > 10px cancels
    emit('touchstart', { lngLat: { lng: 1, lat: 2 }, point: { x: 50, y: 50 }, points: [{ x: 50, y: 50 }] });
    emit('touchmove', { point: { x: 50, y: 65 }, points: [{ x: 50, y: 65 }] });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // multi-touch on touchstart does not arm
    emit('touchstart', {
      lngLat: { lng: 1, lat: 2 },
      point: { x: 50, y: 50 },
      points: [{ x: 50, y: 50 }, { x: 80, y: 80 }],
    });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    // second finger arriving during touchmove cancels an armed single-finger press
    emit('touchstart', { lngLat: { lng: 1, lat: 2 }, point: { x: 50, y: 50 }, points: [{ x: 50, y: 50 }] });
    emit('touchmove', {
      point: { x: 50, y: 50 },
      originalEvent: { touches: { length: 2 } },
    });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);

    detach();
  });

  it('re-projects the pointer at fire time instead of the stale pointer-down lngLat', () => {
    // Camera moved during the hold: unproject of the *last* pointer point is
    // the answer, not the lngLat captured at pointer-down.
    const { map, emit } = createStubMap((p) => ({ lng: p.x / 1000, lat: p.y / 1000 }));
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));
    emit('mousedown', { lngLat: { lng: 1, lat: 2 }, point: { x: 100, y: 100 }, originalEvent: { button: 0 } });
    emit('mousemove', { point: { x: 105, y: 103 } }); // within threshold, camera/jitter moved
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([[0.105, 0.103]]);
    detach();
  });

  it('cancels on mouseout and pointercancel', () => {
    const { map, emit } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));
    emit('mousedown', { lngLat: { lng: 1, lat: 2 }, point: { x: 10, y: 10 } });
    emit('mouseout');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);
    emit('touchstart', { lngLat: { lng: 3, lat: 4 }, point: { x: 10, y: 10 }, points: [{ x: 10, y: 10 }] });
    emit('pointercancel');
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);
    detach();
  });

  it('clears armed timers and removes all listeners on detach', () => {
    const { map, emit, listenerCount } = createStubMap();
    const fired: LatLng[] = [];
    const detach = attachLongPress(map, (p) => fired.push(p));

    expect(listenerCount()).toBeGreaterThan(0);
    emit('mousedown', { lngLat: { lng: 1, lat: 2 }, point: { x: 10, y: 10 } });
    detach();
    expect(listenerCount()).toBe(0);

    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(fired).toEqual([]);
  });
});
