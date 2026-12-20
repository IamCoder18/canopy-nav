/**
 * The follow glide's loop: convergence, re-targeting, and the zoom hold.
 *
 * `test/geo.spec.ts` covers the math the glide uses (the damping, the
 * look-ahead solve); this covers the *timing* — which is where the two real
 * bugs lived, and which no pure-function test could see:
 *
 * - a re-target mid-glide used to kill the loop for the next second (every
 *   GPS fix froze the camera one frame after it arrived), and
 * - the loop used to write the camera during the driver's own zoom, aborting
 *   the zoom buttons' ease and resetting a live pinch's handlers.
 *
 * So the harness is a stub camera and a hand-cranked rAF: no DOM, no
 * MapLibre, no React — just frames, and exactly the assertions those two
 * bugs would fail.
 */

import { describe, it, expect } from 'vitest';
import { createFollowGlide, type GlideCam, type GlideTarget } from '../src/map/followGlide';

/** 1000 px per degree: 0.001° (≈100 m) is one pixel. */
const PX_PER_DEG = 1000;

/** A camera that answers from a single mutable state object. */
function stubCam(start: GlideTarget) {
  let cur: GlideTarget = { center: [...start.center], bearing: start.bearing, pitch: start.pitch, zoom: start.zoom };
  const jumps: GlideTarget[] = [];
  const cam: GlideCam = {
    getCenter: () => [...cur.center],
    getBearing: () => cur.bearing,
    getPitch: () => cur.pitch,
    getZoom: () => cur.zoom,
    project: (p) => ({ x: p[0] * PX_PER_DEG, y: p[1] * PX_PER_DEG }),
    jumpTo: (v) => {
      jumps.push({ center: [...v.center], bearing: v.bearing, pitch: v.pitch, zoom: v.zoom });
      cur = { center: [...v.center], bearing: v.bearing, pitch: v.pitch, zoom: v.zoom };
    },
  };
  return { cam, jumps, current: () => cur };
}

/** A rAF queue driven one frame at a time, on a clock the test advances. */
function stubRaf() {
  const clock = { t: 1000 };
  const pending = new Map<number, (ts: number) => void>();
  let id = 0;
  return {
    now: () => clock.t,
    pending: () => pending.size,
    raf: (cb: (ts: number) => void) => {
      pending.set(++id, cb);
      return id;
    },
    caf: (n: number) => {
      pending.delete(n);
    },
    /** Advance 16 ms and run every frame that was scheduled. */
    frame() {
      clock.t += 16;
      const due = [...pending.values()];
      pending.clear();
      for (const cb of due) cb(clock.t);
    },
    /** Run frames until the loop stops (or `max` — a guard against spinning). */
    runUntilIdle(max = 2000) {
      let frames = 0;
      while (pending.size > 0 && frames < max) {
        this.frame();
        frames += 1;
      }
      return frames;
    },
  };
}

function setup(start: GlideTarget = { center: [0, 0], bearing: 0, pitch: 0, zoom: 16 }) {
  const cam = stubCam(start);
  const raf = stubRaf();
  const glide = createFollowGlide(cam.cam, { raf: raf.raf, caf: raf.caf, now: raf.now });
  return { ...cam, raf, glide };
}

const pxError = (cam: GlideCam, target: GlideTarget): number => {
  const a = cam.project(cam.getCenter());
  const b = cam.project(target.center);
  return Math.hypot(a.x - b.x, a.y - b.y);
};

describe('follow glide', () => {
  it('glides to a target and stops there', () => {
    const w = setup();
    const target: GlideTarget = { center: [0.02, 0.02], bearing: 0, pitch: 55, zoom: 16 };
    w.glide.retarget(target);
    const frames = w.raf.runUntilIdle();
    // It really glided: many frames, and the first one covered only a slice
    // of the way (damping, not teleporting).
    expect(frames).toBeGreaterThan(10);
    expect(w.jumps.length).toBe(frames);
    expect(w.jumps[0].center[0]).toBeGreaterThan(0);
    expect(w.jumps[0].center[0]).toBeLessThan(0.02);
    // And it settled within the convergence tolerance (half a pixel).
    expect(pxError(w.cam, target)).toBeLessThan(0.5);
    expect(Math.abs(w.current().pitch - 55)).toBeLessThan(0.2);
    expect(w.glide.isRunning()).toBe(false);
  });

  it('glides the zoom too, easing instead of snapping', () => {
    // Auto zoom hands the glide a zoom like any other part of the target: a
    // trip that starts two levels too wide must arrive there over frames, or
    // entry is a lurch. (The zoom's own smoothing is `followZoom.ts`'s job;
    // here it is just a number on the target.)
    const w = setup();
    w.glide.retarget({ center: [0.02, 0.02], bearing: 0, pitch: 55, zoom: 18 });
    w.raf.frame();
    expect(w.jumps[0].zoom).toBeGreaterThan(16);
    expect(w.jumps[0].zoom).toBeLessThan(18);
    w.raf.runUntilIdle();
    expect(Math.abs(w.current().zoom - 18)).toBeLessThan(0.02);
    expect(w.glide.isRunning()).toBe(false);
  });

  it('does not settle while only the zoom is still moving', () => {
    // The zoom is part of convergence. A zoom-only retarget has a perfect
    // centre and bearing from frame one, and a `done` that ignored zoom would
    // settle on the first frame — firing the owner's settle pass mid-zoom and
    // re-aiming a camera that had not arrived anywhere yet.
    const w = setup();
    let settles = 0;
    w.glide.setOnSettle(() => {
      settles += 1;
    });
    w.glide.retarget({ center: [0, 0], bearing: 0, pitch: 0, zoom: 19 });
    w.raf.frame();
    expect(settles).toBe(0);
    w.raf.runUntilIdle();
    expect(settles).toBe(1);
    expect(Math.abs(w.current().zoom - 19)).toBeLessThan(0.02);
  });

  it('a re-target mid-glide continues the glide instead of stalling it', () => {
    // The regression this pins: a new target used to arrive (a GPS fix), find
    // the old loop's frame still pending, start nothing — and the old loop
    // then saw a stale generation and stopped. The camera froze for a second
    // after every fix.
    const w = setup();
    w.glide.retarget({ center: [0.02, 0], bearing: 0, pitch: 55, zoom: 16 });
    for (let i = 0; i < 3; i++) w.raf.frame();
    const jumpsBefore = w.jumps.length;
    expect(jumpsBefore).toBe(3);

    const next: GlideTarget = { center: [-0.02, 0.01], bearing: 0, pitch: 55, zoom: 16 };
    w.glide.retarget(next);
    // The loop must still be armed the instant the new target lands...
    expect(w.glide.isRunning()).toBe(true);
    // ...and must actually move on the very next frame.
    w.raf.frame();
    expect(w.jumps.length).toBe(jumpsBefore + 1);

    w.raf.runUntilIdle();
    expect(pxError(w.cam, next)).toBeLessThan(0.5);
  });

  it('survives a burst of re-targets and settles on the newest', () => {
    // Three fixes in one tick (reroute, or a fix after a signal gap): the
    // last target wins and the glide is continuous through the burst.
    const w = setup();
    const targets: GlideTarget[] = [
      { center: [0.03, 0], bearing: 0, pitch: 55, zoom: 16 },
      { center: [0.01, 0.03], bearing: 20, pitch: 55, zoom: 16 },
      { center: [-0.02, -0.01], bearing: 20, pitch: 55, zoom: 16 },
    ];
    for (const t of targets) w.glide.retarget(t);
    expect(w.glide.isRunning()).toBe(true);
    w.raf.runUntilIdle();
    expect(pxError(w.cam, targets[2])).toBeLessThan(0.5);
    expect(Math.abs(w.current().bearing - 20)).toBeLessThan(0.2);
  });

  it('writes nothing while the zoom hold is on, then resumes', () => {
    // The regression this pins: the per-frame `jumpTo` (which calls MapLibre
    // `stop()`) used to run during the driver's own zoom, aborting the zoom
    // buttons' ease one frame in and resetting a live pinch's handlers.
    const w = setup();
    w.glide.retarget({ center: [0.02, 0.02], bearing: 0, pitch: 55, zoom: 16 });
    w.glide.setHeld(true);
    for (let i = 0; i < 5; i++) w.raf.frame();
    expect(w.jumps).toHaveLength(0);
    expect(w.current().center).toEqual([0, 0]);
    // The loop stayed alive through the hold, so the resume is seamless.
    expect(w.glide.isRunning()).toBe(true);

    w.glide.setHeld(false);
    w.raf.runUntilIdle();
    expect(pxError(w.cam, { center: [0.02, 0.02], bearing: 0, pitch: 55, zoom: 16 })).toBeLessThan(0.5);
  });

  it('a re-target releases the hold and is chased immediately', () => {
    // A fresh target is an explicit instruction to move (MapView re-solves at
    // zoomend by re-targeting): it must release any zoom hold so a stale hold
    // cannot strand the camera. The target made *while* held is therefore
    // chased from the next frame, not parked until a manual release.
    const w = setup();
    w.glide.retarget({ center: [0.02, 0], bearing: 0, pitch: 0, zoom: 16 });
    w.glide.setHeld(true);
    w.raf.frame();
    expect(w.jumps).toHaveLength(0);
    const during: GlideTarget = { center: [-0.01, 0.02], bearing: 0, pitch: 0, zoom: 16 };
    w.glide.retarget(during);
    w.raf.frame();
    expect(w.jumps.length).toBeGreaterThan(0);
    w.raf.runUntilIdle();
    expect(pxError(w.cam, during)).toBeLessThan(0.5);
  });

  it('clear() also releases the hold', () => {
    const w = setup();
    w.glide.retarget({ center: [0.02, 0], bearing: 0, pitch: 0, zoom: 16 });
    w.glide.setHeld(true);
    w.glide.clear();
    // A new target after clear is not held by the forgotten zoom.
    w.glide.retarget({ center: [0.01, 0], bearing: 0, pitch: 0, zoom: 16 });
    w.raf.frame();
    expect(w.jumps.length).toBe(1);
  });

  it('sweeps a 90° turn at the rate cap instead of snapping', () => {
    const w = setup();
    w.glide.retarget({ center: [0, 0], bearing: 90, pitch: 0, zoom: 16 });
    w.raf.frame();
    // 50°/s at 16 ms a frame is 0.8°; the first frame must not exceed it.
    expect(w.jumps[0].bearing).toBeGreaterThan(0);
    expect(w.jumps[0].bearing).toBeLessThanOrEqual(50 * 0.016 + 1e-9);
    w.raf.runUntilIdle();
    expect(Math.abs(w.current().bearing - 90)).toBeLessThan(0.2);
    // The turn took real frames: 90° at 50°/s alone is 1.1 s ≈ 70 frames.
    expect(w.jumps.length).toBeGreaterThan(70);
  });

  it('stops at the next frame once the target is cleared', () => {
    const w = setup();
    w.glide.retarget({ center: [0.02, 0], bearing: 0, pitch: 55, zoom: 16 });
    w.raf.frame();
    expect(w.jumps).toHaveLength(1);
    w.glide.clear();
    expect(w.glide.isRunning()).toBe(true); // the pending frame is still booked
    w.raf.frame(); // that frame observes the cleared target and writes nothing
    expect(w.jumps).toHaveLength(1);
    expect(w.glide.isRunning()).toBe(false);
  });

  it('continues the glide when the settle callback re-targets', () => {
    // MapView's settle pass: on landing, re-check the car and correct once.
    const w = setup();
    const first: GlideTarget = { center: [0.01, 0], bearing: 0, pitch: 0, zoom: 16 };
    const correction: GlideTarget = { center: [0.01, 0.01], bearing: 0, pitch: 0, zoom: 16 };
    let settles = 0;
    w.glide.setOnSettle(() => {
      settles += 1;
      if (settles === 1) w.glide.retarget(correction);
    });
    w.glide.retarget(first);
    w.raf.runUntilIdle();
    expect(settles).toBe(2);
    expect(pxError(w.cam, correction)).toBeLessThan(0.5);
    expect(w.glide.isRunning()).toBe(false);
  });

  it('never settles against an uninstalled callback', () => {
    // The per-generation guard: when a new GPS fix installs its own settle,
    // the old generation's must be gone (MapView uninstalls it on re-run).
    const w = setup();
    let settles = 0;
    w.glide.setOnSettle(() => {
      settles += 1;
    });
    w.glide.retarget({ center: [0.01, 0], bearing: 0, pitch: 0, zoom: 16 });
    w.glide.setOnSettle(null);
    w.raf.runUntilIdle();
    expect(settles).toBe(0);
  });

  it('a destroy stops the loop for good', () => {
    const w = setup();
    w.glide.retarget({ center: [0.02, 0], bearing: 0, pitch: 55, zoom: 16 });
    w.raf.frame();
    w.glide.destroy();
    expect(w.glide.isRunning()).toBe(false);
    w.raf.frame();
    expect(w.jumps).toHaveLength(1);
    // And nothing restarts it after destroy.
    w.glide.retarget({ center: [0.03, 0], bearing: 0, pitch: 55, zoom: 16 });
    expect(w.glide.isRunning()).toBe(false);
    expect(w.jumps).toHaveLength(1);
  });
});
