/**
 * Map long-press gesture detector for both mouse and single-finger touch.
 *
 * Extracted from `MapView.tsx` so the timer, movement threshold, multi-touch
 * rejection, and listener cleanup can be unit-tested without mounting MapLibre.
 */

import type { LatLng } from '../geo';

export const LONG_PRESS_MS = 550;
export const LONG_PRESS_MOVE_PX = 10;

export interface PointerEventLike {
  lngLat?: { lng: number; lat: number };
  point?: { x: number; y: number };
  points?: ReadonlyArray<{ x: number; y: number }>;
  originalEvent?: { button?: number; touches?: { length: number } };
}

export interface LongPressMap {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(type: any, listener: (e: any) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(type: any, listener: (e: any) => void): unknown;
  /** Re-project a point at fire time, so a press that started before a camera move reports where it *is*, not where it was. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  unproject?(point: any): { lng: number; lat: number } | [number, number];
}

function isMultiTouch(e: PointerEventLike): boolean {
  if (e.points && e.points.length > 1) return true;
  const touches = e.originalEvent?.touches;
  return touches != null && touches.length > 1;
}

/**
 * Attach mouse + touch long-press detection to a MapLibre map instance.
 *
 * Fires `onLongPress` after `delayMs` (default 550 ms) for a primary mouse press
 * or a single-finger touch that stays within `moveThresholdPx` (default 10 px).
 * Cancels cleanly on movement past the threshold, multi-touch, `dragstart`,
 * `mouseup`, `touchend`, `touchcancel`, or when the returned detach function is
 * called on unmount.
 */
export function attachLongPress(
  m: LongPressMap,
  onLongPress: (pos: LatLng) => void,
  options: { delayMs?: number; moveThresholdPx?: number } = {},
): () => void {
  const delayMs = options.delayMs ?? LONG_PRESS_MS;
  const threshold = options.moveThresholdPx ?? LONG_PRESS_MOVE_PX;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let startPoint: { x: number; y: number } | null = null;
  let lastPoint: { x: number; y: number } | null = null;
  let fallbackPos: LatLng | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    startPoint = null;
    lastPoint = null;
    fallbackPos = null;
  };

  const arm = (e: PointerEventLike) => {
    cancel();
    if (!e.lngLat) return;
    fallbackPos = [e.lngLat.lng, e.lngLat.lat];
    startPoint = e.point ? { x: e.point.x, y: e.point.y } : null;
    lastPoint = startPoint;
    timer = setTimeout(() => {
      timer = null;
      const at = lastPoint;
      const fallback = fallbackPos;
      startPoint = null;
      lastPoint = null;
      fallbackPos = null;
      // Re-project at fire time: the pinned `lngLat` from pointer-down is
      // stale if the camera moved (or the press jittered within threshold)
      // during the hold.
      if (at && typeof m.unproject === 'function') {
        try {
          const ll = m.unproject(at);
          if (Array.isArray(ll)) onLongPress([ll[0], ll[1]]);
          else onLongPress([ll.lng, ll.lat]);
          return;
        } catch {
          // Fall through to the pointer-down position.
        }
      }
      if (fallback) onLongPress(fallback);
    }, delayMs);
  };

  const checkMove = (e: PointerEventLike) => {
    if (timer === null || !startPoint || !e.point) return;
    lastPoint = { x: e.point.x, y: e.point.y };
    if (Math.hypot(e.point.x - startPoint.x, e.point.y - startPoint.y) > threshold) {
      cancel();
    }
  };

  const onMouseDown = (e: PointerEventLike) => {
    if (e.originalEvent?.button !== undefined && e.originalEvent.button !== 0) {
      cancel();
      return;
    }
    arm(e);
  };

  const onTouchStart = (e: PointerEventLike) => {
    if (isMultiTouch(e)) {
      cancel();
      return;
    }
    arm(e);
  };

  const onTouchMove = (e: PointerEventLike) => {
    if (isMultiTouch(e)) {
      cancel();
      return;
    }
    checkMove(e);
  };

  m.on('mousedown', onMouseDown);
  m.on('mousemove', checkMove);
  m.on('mouseup', cancel);
  m.on('touchstart', onTouchStart);
  m.on('touchmove', onTouchMove);
  m.on('touchend', cancel);
  m.on('touchcancel', cancel);
  m.on('pointercancel', cancel);
  m.on('mouseout', cancel);
  m.on('dragstart', cancel);
  // Window blur (app switch, dialog) must not leave a press armed behind it.
  const onWindowBlur = () => cancel();
  const hasWindow = typeof globalThis !== 'undefined' && 'addEventListener' in globalThis;
  if (hasWindow) globalThis.addEventListener('blur', onWindowBlur);

  return () => {
    cancel();
    if (hasWindow) globalThis.removeEventListener('blur', onWindowBlur);
    m.off('mousedown', onMouseDown);
    m.off('mousemove', checkMove);
    m.off('mouseup', cancel);
    m.off('touchstart', onTouchStart);
    m.off('touchmove', onTouchMove);
    m.off('touchend', cancel);
    m.off('touchcancel', cancel);
    m.off('pointercancel', cancel);
    m.off('mouseout', cancel);
    m.off('dragstart', cancel);
  };
}
