/**
 * Handing a style to the map, and knowing when it is actually live.
 *
 * `MapView`'s style boot ends in this one call, because "the style was set" and
 * "the map is drawing" are not the same moment — and the gap between them is
 * where the map stopped rendering at all.
 *
 * The failure this closes, measured in real Chromium against MapLibre 5
 * (`probe-shots/style-race-probe.html`): `setStyle` with a style *identical* to
 * the one already adopted diffs to nothing. No `style.load`, no `styledata`, no
 * `idle` — zero events, ever — while `isStyleLoaded()` stays true. A boot whose
 * readiness is signalled by those events therefore never becomes ready.
 *
 * That case is the common one, not an exotic: the style boot is keyed on
 * `[useTiles, dataset.basemap]`, so an imported map finishing its load while
 * the tile style's fetch is in flight — or a region switch while online —
 * re-boots the *same* tile style. The second boot adopts it again, hears
 * nothing, and leaves the map permanently without a route line, a destination
 * pin or the position puck: the basemap draws and the map "doesn't render".
 * Nothing retries afterwards, because the boot effect's dependencies have not
 * changed again and the overlay effect refuses to write into a map that never
 * said it was ready.
 *
 * Two more details the order here encodes:
 *
 * - The handlers are armed *before* `setStyle`. The diff path fires
 *   `style.load` synchronously, inside the call; registered after it, that
 *   announcement is already gone.
 * - `onReady` is deliberately not once-only. `styledata` can arrive before the
 *   sources exist (an overlay pass no-ops then) and `idle` comes later with
 *   everything in place, so each announcement re-runs the pass and the caller
 *   makes its own state change idempotent. The alternative — first event wins —
 *   trades one stuck map for another.
 *
 * Split out of `MapView.tsx` as plain logic, like `overlays.ts` and
 * `followGlide.ts`, because the bug was an ordering property and a component
 * effect is the one place an ordering property cannot be tested.
 */

import type { StyleSpecification } from 'maplibre-gl';

/**
 * Every event that can mean "the style is live enough to draw into".
 *
 * `style.load` is the diff path's announcement (it fires when a `setStyle`
 * diff is applied, even one that adds sources and layers in place),
 * `styledata` is the full-load path's, and `idle` is the map's own word for
 * "everything that was pending has settled". Whichever comes first arms the
 * overlays; the rest are cheap re-runs.
 */
const READY_EVENTS = ['style.load', 'styledata', 'idle'] as const;

/**
 * The slice of MapLibre's surface this needs.
 *
 * A structural subset of `Map`, so the ordering property above is testable
 * against a stub that fires events on command — the same arrangement
 * `map/overlays.ts` uses for its change detection.
 */
export interface StyleTarget {
  setStyle(style: StyleSpecification): unknown;
  once(type: string, listener: () => void): unknown;
  off(type: string, listener: () => void): unknown;
  /** MapLibre answers `void` as well as `false` when no style exists. */
  isStyleLoaded(): boolean | void;
}

/**
 * Adopt `style` on `m`, calling `onReady` when it is live — immediately, if it
 * already is.
 *
 * Returns the disposer that detaches whatever is still pending. The boot
 * effect must call it when a newer boot replaces this one: handlers left armed
 * against an abandoned boot would report readiness for a style the map has
 * since been talked out of.
 */
export function adoptStyle(
  m: StyleTarget,
  style: StyleSpecification,
  onReady: () => void,
): () => void {
  const off = () => {
    for (const type of READY_EVENTS) m.off(type, onReady);
  };
  // Armed first: `setStyle` can announce readiness synchronously (see above).
  for (const type of READY_EVENTS) m.once(type, onReady);
  try {
    m.setStyle(style);
    // The zero-event case: the adopted style is exactly the one already
    // loaded, the diff produced no operations, and no announcement will ever
    // come. Nothing else in the app is waiting to notice — this is the only
    // moment the truth is knowable.
    //
    // The converse matters just as much: while the new style is still loading
    // this answers `false` and the events above carry the news, so a style in
    // flight is never declared ready early.
    if (m.isStyleLoaded()) onReady();
  } catch (e) {
    // A style that could not even be handed over is not ready and never will
    // be; leave no handler behind claiming otherwise.
    off();
    throw e;
  }
  return off;
}
