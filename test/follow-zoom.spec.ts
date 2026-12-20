/**
 * The follow camera's zoom policy: the headway rule, its asymmetric speed
 * smoothing, and the driver's manual zoom kept as a decaying bias.
 *
 * `test/follow-glide.spec.ts` covers how the camera *moves* to a zoom; this
 * covers where the zoom *comes from*. That question is the one the feature
 * turns on — "different for a city block and a highway, but not hardcoded" —
 * so it is worth stating what is being pinned:
 *
 *  - one rule (the aim point sits N seconds of driving ahead) produces both
 *    answers from the measured speed alone, and the source contains no road
 *    class to zoom level mapping to drift out of date;
 *  - the answer is *solved* from a pixel measurement, not assigned, so it is
 *    the same zoom whether the measurement was taken zoomed in or out;
 *  - a red light does not pump the zoom, and a motorway merge pulls back
 *    promptly;
 *  - the driver's pinch is obeyed (kept as a bias) and given back (decayed),
 *    and — the subtle one — the bias does not feed back into the solve, or
 *    every fix would drift the camera one bias further out.
 *
 * Everything is arithmetic over a hand-cranked clock: no map, no projection.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAutoZoom } from '../src/map/followZoom';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(here, '..', 'src', rel), 'utf8');

/**
 * Source with comments and strings blanked — the same helper as
 * `audit-regressions.spec.ts`, for the same reason: these assertions are about
 * *code*, and the prose that explains the design names the very road classes
 * the code must not key off. Matching raw source would fail on a file that is
 * entirely correct.
 */
const code = (rel: string) =>
  src(rel)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");

/** A policy on a hand-cranked clock, so smoothing and decay are exact. */
function setup() {
  const clock = { t: 1_000 };
  const az = createAutoZoom({ now: () => clock.t });
  return {
    az,
    /** Advance the clock and feed one fix's measured speed. */
    fix(speedMps: number, dtMs: number) {
      clock.t += dtMs;
      az.update(speedMps);
    },
  };
}

/**
 * What the span point measures in pixels at a given zoom, in a world where
 * the auto answer is 16: doubling the zoom doubles the pixels. `targetZoom`
 * must invert this back to 16 no matter which zoom the measurement came from.
 */
const measureAt = (zoom: number) => 66 * 2 ** (zoom - 16);
const BAND_PX = 66;

describe('the headway rule: one rule, two roads', () => {
  it('zooms to a city block and pulls back for a motorway, naming neither', () => {
    // 29 km/h along a block, 108 km/h on a motorway: the same fifteen seconds
    // of driving, two different amounts of road, and no input but speed.
    const city = setup();
    city.az.update(8);
    const blockSpan = city.az.spanMetres();

    const motorway = setup();
    motorway.az.update(30);
    const motorwaySpan = motorway.az.spanMetres();

    expect(blockSpan).toBeCloseTo(120, 0); // 8 m/s × 15 s
    expect(motorwaySpan).toBeCloseTo(450, 0); // 30 m/s × 15 s
    expect(motorwaySpan).toBeGreaterThan(blockSpan * 2);
  });

  it('holds the view a block ahead at a standstill, and bounds the absurd', () => {
    const w = setup();
    w.az.update(0);
    expect(w.az.spanMetres()).toBe(100); // a stopped car still sees a junction
    w.fix(200, 60_000); // a misread fix at aircraft speed
    expect(w.az.spanMetres()).toBe(700);
    w.fix(-3, 1_000); // and garbage in is a standstill, not a negative span
    expect(w.az.spanMetres()).toBeGreaterThanOrEqual(100);
  });

  it('has no road class in the answer', () => {
    // The requirement this feature turns on. The prose of both modules names
    // "motorway" and "residential" while explaining why they are *not* the
    // input; the code must not carry them at all.
    expect(code('map/followZoom.ts')).not.toMatch(/highway|motorway|residential|unclassified|tertiary|road ?class/i);
    expect(code('map/MapView.tsx')).not.toMatch(/highway|motorway|residential|road ?class/i);
  });
});

describe('smoothing: a red light must not pump the zoom', () => {
  it('adopts a faster speed promptly', () => {
    // A street-to-motorway merge should pull the camera back within a few
    // seconds, so rising speed uses the short time constant.
    const w = setup();
    w.az.update(14); // 50 km/h
    const before = w.az.spanMetres();
    w.fix(28, 6_000); // 100 km/h, one fix later
    expect(w.az.spanMetres()).toBeGreaterThan(before * 1.4);
  });

  it('gives up a slow speed reluctantly', () => {
    // Two seconds at the lights must barely move the zoom; a minute of
    // standstill may settle all the way to the minimum span.
    const w = setup();
    w.az.update(14);
    const before = w.az.spanMetres();
    w.fix(0, 2_000);
    expect(w.az.spanMetres()).toBeGreaterThan(before * 0.85);
    for (let i = 0; i < 60; i++) w.fix(0, 1_000);
    expect(w.az.spanMetres()).toBe(100);
  });

  it('adopts the very first fix outright', () => {
    // Damping up from zero would open a motorway trip zoomed at the pavement
    // and take a minute to look like the road the driver is on.
    const w = setup();
    w.az.update(28);
    expect(w.az.spanMetres()).toBeCloseTo(420, 0);
  });
});

describe('the solve: the zoom where the span fills the band', () => {
  it('inverts a pixel measurement into a zoom', () => {
    const w = setup();
    w.az.update(8);
    // The span measures half the band at zoom 16 → it fills it at 17.
    expect(w.az.targetZoom(16, BAND_PX, BAND_PX / 2)).toBeCloseTo(17, 6);
    // Twice the band → one level out.
    expect(w.az.targetZoom(16, BAND_PX, BAND_PX * 2)).toBeCloseTo(15, 6);
    // Exactly the band → stay.
    expect(w.az.targetZoom(16, BAND_PX, BAND_PX)).toBeCloseTo(16, 6);
  });

  it('answers the same zoom however zoomed-in the measurement was', () => {
    // The subtle property: the answer is "the zoom at which the span point
    // measures the band", absolute — not "nudge from wherever the camera is",
    // which would make a manual bias feed back and walk the camera outward
    // one bias per fix.
    const w = setup();
    w.az.update(8);
    const measuredWide = w.az.targetZoom(14, BAND_PX, measureAt(14));
    const measuredClose = w.az.targetZoom(18, BAND_PX, measureAt(18));
    expect(measuredWide).toBeCloseTo(16, 4);
    expect(measuredClose).toBeCloseTo(16, 4);
  });

  it('keeps the zoom there is when the projection cannot measure', () => {
    // A span point behind the camera's pole, or a zero band: the honest
    // answer is "no move", not a confident wrong level.
    const w = setup();
    w.az.update(8);
    expect(w.az.targetZoom(16, BAND_PX, 0)).toBe(16);
    expect(w.az.targetZoom(16, BAND_PX, Number.NaN)).toBe(16);
    expect(w.az.targetZoom(16, 0, BAND_PX)).toBe(16);
    expect(w.az.targetZoom(16, -BAND_PX, BAND_PX)).toBe(16);
  });

  it('clamps a ridiculous ratio rather than believing it', () => {
    const w = setup();
    w.az.update(8);
    expect(w.az.targetZoom(16, BAND_PX, 0.001)).toBe(19);
    expect(w.az.targetZoom(16, BAND_PX, 1e9)).toBe(5);
  });
});

describe("the driver's zoom: obeyed, then given back", () => {
  it('holds the driver\'s zoom without drifting outward', () => {
    // The pinch is kept as a bias on the auto answer — and because the solve
    // is absolute, the next fixes measure at the biased zoom and still land
    // on the driver's zoom rather than one bias further out each time.
    const w = setup();
    w.az.update(8);
    expect(w.az.targetZoom(16, BAND_PX, measureAt(16))).toBeCloseTo(16, 4);
    w.az.noteManual(17.5); // the driver pinched to 17.5
    let zoom = 17.5;
    for (let i = 0; i < 5; i++) {
      zoom = w.az.targetZoom(zoom, BAND_PX, measureAt(zoom));
    }
    expect(zoom).toBeCloseTo(17.5, 2);
  });

  it('decays back to the auto answer over minutes', () => {
    const w = setup();
    w.az.update(8);
    w.az.targetZoom(16, BAND_PX, measureAt(16));
    w.az.noteManual(17.5);
    let zoom = 17.5;
    // Fixes at 1 Hz for five minutes, measured at whatever zoom the camera
    // has reached.
    for (let i = 0; i < 300; i++) {
      w.fix(8, 1_000);
      zoom = w.az.targetZoom(zoom, BAND_PX, measureAt(zoom));
    }
    expect(zoom).toBeLessThan(17.5);
    expect(zoom).toBeCloseTo(16, 1);
    // ...and it got there by easing, not by snapping at some threshold.
    w.az.noteManual(17.5);
    w.fix(8, 1_000);
    expect(w.az.targetZoom(17.5, BAND_PX, measureAt(17.5))).toBeGreaterThan(17.4);
  });

  it('caps a wild pinch', () => {
    // A two-handed fling must not park the camera somewhere it takes the
    // whole decay to recover from.
    const w = setup();
    w.az.update(8);
    w.az.targetZoom(16, BAND_PX, measureAt(16));
    w.az.noteManual(16 + 10);
    expect(w.az.targetZoom(16, BAND_PX, measureAt(16))).toBeCloseTo(18.5, 4);
  });

  it('ignores a manual zoom before the first solve', () => {
    // There is no auto answer to be relative to yet; the first fix decides.
    const w = setup();
    w.az.noteManual(18);
    expect(w.az.targetZoom(16, BAND_PX, measureAt(16))).toBeCloseTo(16, 4);
  });

  it('forgets the bias when follow ends', () => {
    // A new follow session starts from the measured speed alone — the last
    // trip's pinch is not the next trip's camera.
    const w = setup();
    w.az.update(8);
    w.az.targetZoom(16, BAND_PX, measureAt(16));
    w.az.noteManual(17.5);
    w.az.reset();
    w.fix(8, 1_000);
    expect(w.az.targetZoom(16, BAND_PX, measureAt(16))).toBeCloseTo(16, 4);
  });
});

describe('the wiring MapView does with it', () => {
  it('never reads the follow camera\'s own zoom as the driver\'s', () => {
    // Since auto zoom, the glide writes zoom every frame and `jumpTo` fires
    // `zoomstart`/`zoomend` synchronously around every write. Treating those
    // as the driver's zoom would record a bias per frame (and bump `zoomTick`
    // — a re-render at frame rate); treating them as a zoom in flight would
    // hold the glide against its own writes.
    const map = code('map/MapView.tsx');
    expect(map).toMatch(/const onZoomStart = \(\) => \{\s*if \(glideFrame\.current\) return;/);
    expect(map).toMatch(/const onZoomEnd = \(\) => \{\s*if \(glideFrame\.current\) return;/);
  });

  it('feeds the policy the fix\'s measured speed, and solves against the live projection', () => {
    expect(code('map/MapView.tsx')).toMatch(/autoZoom\.current\?\.update\(f\.speed\)/);
    // Smoothed/derived speed, not the raw fix field: a null-speed fix must not
    // collapse the follow policy to stationary (see location.ts effective speed).
    expect(code('App.tsx')).toMatch(/speed: effectiveSpeed/);
    // The zoom comes from the solve, never from a constant level.
    expect(code('map/MapView.tsx')).toMatch(/targetZoom\(m\.getZoom\(\), offY,/);
  });
});
