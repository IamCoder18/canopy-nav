/**
 * The follow camera's glide loop: the one writer of the drive camera.
 *
 * `MapView` decides *where* the camera should point (the look-ahead solve);
 * this module owns *how* it gets there — a single rAF loop that damps centre,
 * bearing and pitch toward the current target, frame by frame. Split out of
 * `MapView` as plain logic, the same way `map/overlays.ts` was, because the
 * loop's failures are timing failures and a component effect is the one place
 * they cannot be tested. Two of them shipped:
 *
 * - The loop was keyed to the target's "generation": every GPS fix bumped a
 *   token, the running loop saw a stale token and stopped, and the re-run's
 *   "start if not running" found the old loop's pending frame still booked and
 *   started nothing. The camera advanced for a frame after each fix and froze
 *   for the rest of the second — the exact pause-between-legs stutter the
 *   glide existed to kill. A re-target must be a retarget, not a restart: the
 *   loop reads the live camera and the live target every frame, so replacing
 *   the target mid-glide needs nothing but the assignment.
 *
 * - The loop wrote the camera with `jumpTo` every frame, and MapLibre's
 *   `jumpTo` calls `stop()` first: it aborts in-flight eases (the zoom
 *   buttons' animated step died one frame in) and resets every gesture handler
 *   (a live pinch was being reset underneath the driver's fingers). The rule
 *   that fixes it is one writer at a time: while the driver's own zoom is in
 *   flight — pinch or button ease, signalled by `setHeld` — the loop keeps
 *   ticking but writes nothing, and the target is re-solved when the zoom
 *   ends. A target the glide must not chase *yet* is held, not fought.
 *
 * Everything here is deliberately about motion, not about meaning: the target
 * is just four numbers, so this module never needs the route, the projection
 * solve, the zoom policy or React, and `test/follow-glide.spec.ts` drives it
 * with a stub camera and a hand-cranked rAF.
 */

import { dampAngle, dampPoint, shortestAngleDelta, type LatLng } from '../geo';

/**
 * Where the camera should settle: the aim point, the road's angle, the trip's
 * tilt, and the zoom `followZoom.ts` solved for this stretch.
 */
export interface GlideTarget {
  center: LatLng;
  bearing: number;
  pitch: number;
  zoom: number;
}

/** The slice of MapLibre's camera the glide reads and writes. */
export interface GlideCam {
  getCenter(): LatLng;
  getBearing(): number;
  getPitch(): number;
  getZoom(): number;
  project(p: LatLng): { x: number; y: number };
  jumpTo(v: GlideTarget): void;
}

export interface FollowGlide {
  /**
   * Chase `target` from wherever the camera is now. Re-targeting while the
   * glide runs replaces the target in place — the loop is untouched. Safe to
   * call after convergence: the loop is restarted.
   */
  retarget(target: GlideTarget): void;
  /** Drop the target; the loop stops at its next frame without writing. */
  clear(): void;
  /**
   * While held, frames keep ticking (so the time base stays fresh) but the
   * camera is never written. The caller holds the glide during the driver's
   * own zoom — pinch or button ease — and releases it when the zoom ends.
   */
  setHeld(held: boolean): void;
  /**
   * Called when a glide converges. The owner uses this to check where the
   * subject actually landed and re-target once more (the settle pass in
   * `MapView`); re-targeting from inside the callback continues the glide.
   * Cleared per target generation so only the newest owner's callback runs.
   */
  setOnSettle(cb: (() => void) | null): void;
  /** Whether a frame is scheduled. For tests and debugging. */
  isRunning(): boolean;
  /** Stop for good and drop everything. */
  destroy(): void;
}

/** Centre and pitch glide: one exponential with a 350 ms time constant. */
const TAU_MS = 350;
/**
 * Zoom is slower (800 ms) because its target is *already* smoothed — the
 * policy smooths the speed it is derived from — and the one big move in the
 * system (a trip starting at the pre-trip fit's zoom) should read as the
 * camera settling back, not as a lurch.
 */
const ZOOM_TAU_MS = 800;
/**
 * Rotation is slower (500 ms) and rate-capped at 50°/s, so a 90° turn sweeps
 * over ~2 s instead of pivoting at the junction, and a small heading error
 * still closes quickly.
 */
const BEARING_TAU_MS = 500;
const MAX_TURN_DEG_S = 50;
/**
 * Convergence is a screen question, so the centre is asked in pixels.
 *
 * The old gate was `1e-6` of a degree — a tenth of a millimetre — which needed
 * seconds of damping to reach, longer than the interval between GPS fixes, so
 * it never fired while driving and the settle pass that hangs off it never
 * ran. Half a pixel is what "has landed" looks like.
 */
const DONE_PX = 0.5;
const DONE_DEG = 0.2;
/** A hundredth of a zoom level is well past anything the eye can see. */
const DONE_ZOOM = 0.02;
/** Frame delta clamp: a background tab must not teleport the camera. */
const DT_MIN_MS = 1;
const DT_MAX_MS = 50;

/**
 * Build a glide over `cam`. `raf`/`caf`/`now` are injectable for tests; the
 * defaults are the browser's.
 */
export function createFollowGlide(
  cam: GlideCam,
  opts?: {
    raf?: (cb: (ts: number) => void) => number;
    caf?: (id: number) => void;
    now?: () => number;
  },
): FollowGlide {
  const raf = opts?.raf ?? ((cb: (ts: number) => void) => requestAnimationFrame(cb));
  const caf = opts?.caf ?? ((id: number) => cancelAnimationFrame(id));
  const now = opts?.now ?? (() => performance.now());

  let desired: GlideTarget | null = null;
  let rafId = 0;
  let lastTs = 0;
  let held = false;
  let onSettle: (() => void) | null = null;
  let destroyed = false;

  const step = (ts: number) => {
    if (destroyed || !desired) {
      rafId = 0;
      return;
    }
    const dt = Math.min(DT_MAX_MS, Math.max(DT_MIN_MS, ts - lastTs));
    lastTs = ts;
    if (held) {
      // The driver owns the camera this frame. Keep the loop alive so the
      // resume is seamless, but write nothing — and keep `lastTs` fresh so
      // releasing the hold does not dump the held time into one big step.
      rafId = raf(step);
      return;
    }
    const target = desired;
    const pitch = cam.getPitch();
    const zoom = cam.getZoom();
    const nextCentre = dampPoint(cam.getCenter(), target.center, dt, TAU_MS);
    const nextBearing = dampAngle(cam.getBearing(), target.bearing, dt, BEARING_TAU_MS, MAX_TURN_DEG_S);
    const nextPitch = pitch + (target.pitch - pitch) * (1 - Math.exp(-dt / TAU_MS));
    const nextZoom = zoom + (target.zoom - zoom) * (1 - Math.exp(-dt / ZOOM_TAU_MS));
    cam.jumpTo({ center: nextCentre, bearing: nextBearing, pitch: nextPitch, zoom: nextZoom });
    // Converged? Compare on screen: the loop's job is what the driver sees.
    const a = cam.project(nextCentre);
    const b = cam.project(target.center);
    const centreErr = Math.hypot(a.x - b.x, a.y - b.y);
    const bearingErr = Math.abs(shortestAngleDelta(nextBearing, target.bearing));
    const done =
      centreErr < DONE_PX &&
      bearingErr < DONE_DEG &&
      Math.abs(nextPitch - target.pitch) < DONE_DEG &&
      Math.abs(nextZoom - target.zoom) < DONE_ZOOM;
    if (done) {
      rafId = 0;
      // Settle first from a stopped state: if the callback re-targets, it
      // starts the loop again and this frame is the last one that saw the
      // old target.
      onSettle?.();
      return;
    }
    rafId = raf(step);
  };

  const ensureLoop = () => {
    // Start if not running. A running loop picks the new target up on its next
    // frame, so re-targeting must not touch the schedule — restarting here is
    // what the old code did, and it dropped every glide on the floor whenever
    // a fix arrived while a frame was pending.
    if (destroyed || rafId) return;
    lastTs = now();
    rafId = raf(step);
  };

  return {
    retarget(target: GlideTarget) {
      if (destroyed) return;
      // A fresh target is an explicit instruction to move: release any zoom
      // hold so a stale hold (e.g. a zoom that ended without its release, or
      // a re-solve issued at zoomend) cannot strand the camera held forever.
      held = false;
      desired = target;
      ensureLoop();
    },
    clear() {
      held = false;
      desired = null;
    },
    setHeld(next: boolean) {
      held = next;
    },
    setOnSettle(cb: (() => void) | null) {
      onSettle = cb;
    },
    isRunning() {
      return rafId !== 0;
    },
    destroy() {
      destroyed = true;
      desired = null;
      onSettle = null;
      if (rafId) caf(rafId);
      rafId = 0;
    },
  };
}
