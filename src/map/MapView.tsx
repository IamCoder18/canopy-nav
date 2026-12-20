/**
 * Map view: MapLibre GL, styled to imitate Google Maps.
 *
 * Two data modes:
 *  - `tiles`  : online vector tiles (OpenFreeMap), best cartography
 *  - `offline`: roads/water/green drawn from the imported .osm dataset
 *
 * Navigation overlays (route, destination pin, location puck) exist in both
 * modes and follow Google's visual conventions.
 */

import { useEffect, useRef, useState } from 'react';
import maplibregl, { type Map as MLMap, type StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { createFollowGlide, type FollowGlide, type GlideTarget } from './followGlide';
import { createAutoZoom, type AutoZoom } from './followZoom';
import { destinationPoint, lookAheadAlongRoute, lookAheadMetres, pointAtDistance, type LatLng } from '../geo';
// The map's opening position is the app's no-fix position, not a hard-coded
// London. They used to disagree by 7,000 km, which meant that with no GPS the
// map showed one place, the position model used another, and routing asked for a
// trip between them. See `NO_FIX_POSITION`.
import { NO_FIX_POSITION } from '../nav/location';
import { buildStyle, BUNDLED_GLYPHS_URL, navOverlays, offlineStyleSpec, NIGHT, DAY, type BasemapMode } from './style';
import { applyOverlays, type LocationInput, type SavedPin, type TrafficOverlay } from './overlays';
import type { ResolvedTheme } from '../theme';
import { attachLongPress } from './longPress';
import { adoptStyle } from './adoptStyle';
import type { OsmDataset } from '../osm/engine.worker';
import { attachStoredMap, detachStoredMap } from './pmtiles';

export interface MapViewProps {
  dataset: OsmDataset | null;
  useTiles: boolean;
  route: LatLng[] | null;
  /** Alternative route geometries rendered below the active route. */
  alternateRoutes?: LatLng[][] | null;
  /** Portion of the route already driven (drawn greyed out). */
  travelled: LatLng[] | null;
  /**
   * Congestion along the route. Empty means "no data", not "no congestion":
   * nothing is drawn unless a provider actually said a stretch was slow.
   */
  traffic?: TrafficOverlay[];
  origin: LatLng | null;
  destination: LatLng | null;
  /** Tapped or dropped map pin coordinate. */
  selectedPin?: LatLng | null;
  /** User-saved place pins rendered on the map. */
  savedPins?: SavedPin[] | null;
  location: LocationInput;
  /** Optional horizontal GPS accuracy in metres, for a true-scale accuracy ring. */
  locationAccuracy?: number | null;
  /** Optional GPS heading in degrees clockwise from north, for a directional cone. */
  locationHeading?: number | null;
  /** Resolved UI & map theme (`'night'` or `'day'`). */
  theme?: ResolvedTheme;
  /** Basemap layer mode (`'default'`, `'satellite'`, or `'terrain'`). */
  basemapMode?: BasemapMode;
  /** Turn-by-turn points to dot along the route. */
  maneuverPoints: LatLng[];
  /** The driver's own reports, marked where they were made. */
  reportPoints?: LatLng[];
  onMapClick?: (p: LatLng) => void;
  onMapLongPress?: (p: LatLng) => void;
  /** Called when the user clicks an alternative route on the map. */
  onSelectAlternate?: (index: number) => void;
  /** Called when the user clicks a saved place pin on the map. */
  onSelectSavedPin?: (pin: { pos: LatLng; label: string }) => void;
  /** Programmatic camera target; changes re-fit the map. */
  focus?: { center: LatLng; zoom: number; bearing?: number; pitch?: number; nonce?: number } | null;
  /**
   * Where the camera should be while it is following the car.
   *
   * A tracking shot, not a description of one: every change animates the
   * camera to `center`/`bearing`/`pitch`, and the car is kept in the lower
   * third by *aiming ahead of it* — `lookAheadMetres` solves the look-ahead
   * against the live projection so the car holds its screen position while the
   * driver pinches. (`centerOffset`, Mapbox's marker-offset option, no longer
   * exists on MapLibre 5's `easeTo`.)
   *
   * Zoom is part of it, but not as a level anyone picked: `speed` is the
   * fix's measured ground speed and `followZoom.ts` turns it into "the aim
   * point sits a few seconds of driving ahead", solved against the live
   * projection — so the one rule zooms to a city block at block speeds and
   * pulls back over a motorway one without either road being named anywhere.
   * `speed` is metres per second, straight off the fix; smoothing it is the
   * policy's job, not the caller's.
   *
   * The driver's own zoom still belongs to the driver: a pinch or a zoom
   * button is kept as a decaying bias on the auto zoom (see `followZoom.ts`)
   * rather than being fought or ignored, and it is not a takeover — see
   * `onUserCamera`.
   *
   * `null` means the driver has the camera. Nothing here moves it without
   * being asked again — see `onUserCamera`.
   */
  follow?: { center: LatLng; bearing: number; pitch: number; speed: number; route?: LatLng[] | null; along?: number } | null;
  /**
   * The driver took the camera: a drag, a two-finger twist, a tilt.
   *
   * Reported rather than handled here, because "stop following" is a decision
   * about the trip, not about the map — `App` owns that state. Pinch-zoom is
   * deliberately *not* a takeover: zooming in on the road you are following is
   * what a driver does, and losing the camera for it would be the old bug
   * wearing a new hat. With auto zoom live the pinch is honoured a different
   * way — kept as a decaying bias on the auto zoom, so it lasts for minutes
   * rather than for the next fix (see `followZoom.ts` and `noteManual` below).
   *
   * Programmatic moves (follow ticks, recentre, overview, the compass) carry
   * no `originalEvent`, so they never call this.
   */
  onUserCamera?: () => void;
  /** Bumping this re-fits to the route. */
  fitNonce?: number;
  /**
   * A one-shot camera command from the navigation controls.
   *
   * `nonce` is what makes it one-shot: the same command twice in a row is two
   * zooms, and a plain "current value" prop could not say so. The alternative —
   * exporting the MapLibre instance — would make every control a part-owner of
   * the map's internals, which is the coupling the `focus`/`fitNonce` pair
   * already avoids.
   *
   * `flat` is "end of trip": north-up and un-tilted, where the map *is* —
   * unlike `focus`, it moves no position and no zoom, so ending a trip never
   * yanks the view out from under a driver who has panned somewhere else.
   */
  viewCmd?: { kind: 'zoom-in' | 'zoom-out' | 'north' | 'flat'; nonce: number } | null;
  /**
   * The map's current rotation, in degrees clockwise from north.
   *
   * Reported so the compass control can show what north is pointing at rather
   * than assuming: the map is rotatable (drag-rotate and two-finger twist), and
   * a compass that always draws north-up lies the moment the driver rotates.
   */
  onBearing?: (deg: number) => void;
  onCenter?: (point: LatLng) => void;
  className?: string;
  /**
   * Called when the basemap's actual source changes.
   *
   * Reported because a tile-host failure used to substitute the offline style
   * silently: the map kept working and nothing on screen said the basemap had
   * changed source. Harmless to the driver, but it means the picture behind the
   * route is no longer what the app claims it is — and this app's rule is that
   * nothing implies data it does not have.
   *
   * Fires on every boot with the style actually adopted, and is worth reporting
   * only when tiles were asked for and could not be fetched: a deliberate offline
   * session is the expected path, not a failure.
   *
   * This used to document a second `reason` parameter that the signature never had,
   * so a caller writing to the documented contract would pass one and have it
   * discarded. The single argument is what `App.tsx` receives.
   */
  onBasemapChange?: (source: 'tiles' | 'offline') => void;
}

const mapRef: { current: MLMap | null } = { current: null };

export function MapView(props: MapViewProps) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<MLMap | null>(null);
  const ready = useRef(false);
  const styleMode = useRef<'tiles' | 'offline'>('tiles');
  const styleArchive = useRef<string | undefined>(undefined);
  const styleTheme = useRef<ResolvedTheme>('night');
  const styleBasemap = useRef<BasemapMode>('default');
  /** Bumped when the map becomes usable or the zoom changes, to re-aim follow. */
  const [zoomTick, setZoomTick] = useState(0);
  const [readyTick, setReadyTick] = useState(0);
  /** The basemap actually adopted (state, for the aria description — `useTiles` is what was *asked* for, which a tile-host failure silently overrides). */
  const [adoptedMode, setAdoptedMode] = useState<'tiles' | 'offline'>(() => (props.useTiles ? 'tiles' : 'offline'));
  /**
   * The follow glide: one rAF loop that owns the drive camera. See
   * `followGlide.ts` — the loop lives there (and is tested there) rather than
   * in this component because its failures were timing failures.
   */
  const glide = useRef<FollowGlide | null>(null);
  /**
   * The auto-zoom policy: the fix's speed solved into "how far ahead the
   * camera looks", plus the driver's own zoom kept as a decaying bias. Its
   * own module (`followZoom.ts`) for the same reason as the glide: it is
   * stateful timing logic, and stateful timing logic is testable only when it
   * is not inside a component effect.
   */
  const autoZoom = useRef<AutoZoom | null>(null);
  /**
   * True only while the follow camera's own `jumpTo` is on the stack. Those
   * writes are the app moving the camera to where it already wants it, and
   * every listener that treats a camera change as the driver's must see the
   * difference: the throttled centre report, the zoom hold, and the
   * manual-zoom bias below.
   */
  const glideFrame = useRef(false);
  /** When the camera centre was last reported to the caller. */
  const centreReportTs = useRef(0);
  // ponytail: centred follow was a per-fix 900ms easeTo that restarted every
  // second, so a 90° turn arrived in one chunk. The rAF damp is one continuous
  // approach, so the turn completes over ~1.5-2s instead of snapping.

  /**
   * The basemap callback, held in a ref for the same reason as the tap handlers
   * above: this effect must not depend on prop identity, or a caller that
   * re-creates its callback would re-boot the style on every render.
   */
  const onBasemapRef = useRef(props.onBasemapChange);
  useEffect(() => { onBasemapRef.current = props.onBasemapChange; }, [props.onBasemapChange]);

  /* ------------------------- initialise map ------------------------- */

  /**
   * Current map-tap handlers, held in refs.
   *
   * The registration effect below runs once with `[]`, so its closures would
   * capture the *mount-time* props forever — a trap for anyone who later passes a
   * handler, since the function arrives after mount and would never be seen. The
   * refs keep the registration one-shot while the callbacks stay live. Declared
   * out here rather than inside the effect: hooks called in an effect body are not
   * hooks, and doing that crashes the whole app with a blank screen.
   */
  const clickRef = useRef(props.onMapClick);
  const longPressRef = useRef(props.onMapLongPress);
  const selectAltRef = useRef(props.onSelectAlternate);
  const selectSavedPinRef = useRef(props.onSelectSavedPin);
  clickRef.current = props.onMapClick;
  longPressRef.current = props.onMapLongPress;
  selectAltRef.current = props.onSelectAlternate;
  selectSavedPinRef.current = props.onSelectSavedPin;
  /** Live bearing reporter, same ref treatment as the tap handlers. */
  const bearingRef = useRef(props.onBearing);
  bearingRef.current = props.onBearing;
  const centerRef = useRef(props.onCenter);
  centerRef.current = props.onCenter;
  /** Camera-takeover reporter, same ref treatment as the tap handlers. */
  const userCameraRef = useRef(props.onUserCamera);
  userCameraRef.current = props.onUserCamera;

  /**
   * Current overlay props, for the same reason — and for one more.
   *
   * The style-boot effect below is keyed on `[props.useTiles]`, so `props` inside
   * `boot()` is frozen at the render that started the boot. `buildStyle()` is a
   * network round-trip, and the overlays it applies on `styledata` therefore
   * carried whatever was true when the boot *began*.
   *
   * The window is real: it opens on launch and again on every tile/offline
   * transition, which the app performs by itself when connectivity changes. A
   * route chosen inside it produced no line, no destination pin and no origin
   * marker — and nothing errored, because the overlays effect had already run
   * and bailed on `ready.current === false`, so no prop had changed to make it
   * run again. `cancelled` guarded the *style* race; nothing guarded the *prop*
   * race.
   */
  const overlayProps = useRef(props);
  overlayProps.current = props;

  useEffect(() => {
    if (!container.current || map.current) return;

    const m = new maplibregl.Map({
      container: container.current,
      // The map tilts (up to 60°) and rotates, because a navigation camera that
      // cannot face forward is the top-down complaint by construction. Pitch is
      // driven by the follow camera during a trip and stays flat elsewhere;
      // `pitchWithRotate` keeps the two-finger gesture reading as one motion —
      // twist to turn, push to tilt — instead of two modes the driver has to
      // discover separately.
      // Initial theme via the ref: this effect mounts once, theme *changes* reboot the style below.
      style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': (overlayProps.current.theme ?? 'night') === 'day' ? DAY.land : NIGHT.land } }] } as StyleSpecification,
      center: NO_FIX_POSITION,
      zoom: 12,
      // Attribution is not optional: the ODbL requires OSM credit to be
      // displayed, and the data here is OSM's in both the tile and the imported
      // case. The control collects the credit declared on every source, so the
      // tile provider's and ours end up in one legible place.
      attributionControl: { compact: false },
      dragRotate: true,
      pitchWithRotate: true,
      maxPitch: 60,
    });
    map.current = m;
    mapRef.current = m;
    // Debug hook for e2e verification of the follow camera (bearing/pitch).
    // Dev, or an explicit opt-in the test harness installs via addInitScript
    // before page scripts run: a production global handle on the live map is
    // an unnecessary surface for any other script running in the page.
    const w = window as unknown as { __canopyMap?: MLMap; __CANOPY_ALLOW_MAP_HOOK?: boolean };
    if (import.meta.env.DEV || w.__CANOPY_ALLOW_MAP_HOOK === true) {
      w.__canopyMap = m;
    }

    /**
     * The follow camera's two policies, both built over this map and both
     * destroyed with it: the glide (the one writer of the drive camera) and
     * the auto zoom (what it should be looking at). Follow sessions just
     * re-target them.
     *
     * `jumpTo` is wrapped to mark follow-camera frames: `jumpTo` fires
     * `moveend` *and* `zoomstart`/`zoomend` synchronously every frame, and
     * the listeners below need to know which of those are the camera's own so
     * they can throttle reports and keep the driver's zoom separate from the
     * auto zoom's.
     */
    autoZoom.current = createAutoZoom();
    glide.current = createFollowGlide({
      getCenter: () => {
        const p = m.getCenter();
        return [p.lng, p.lat];
      },
      getBearing: () => m.getBearing(),
      getPitch: () => m.getPitch(),
      getZoom: () => m.getZoom(),
      project: (p) => m.project(p),
      jumpTo: (v) => {
        glideFrame.current = true;
        m.jumpTo(v);
        glideFrame.current = false;
      },
    });

    // A long-press fires while the pointer is still down; the release that
    // follows generates a MapLibre `click` that would also drop/move the pin.
    // The long-press callback sets this; the very next click consumes it.
    let suppressNextClick = false;
    const onClick = (e: { point?: { x: number; y: number }; lngLat: { lng: number; lat: number } }) => {
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (e.point && selectSavedPinRef.current && m.getLayer('canopy-saved-pins')) {
        const pad = 10;
        const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
          [e.point.x - pad, e.point.y - pad],
          [e.point.x + pad, e.point.y + pad],
        ];
        const savedHits = m.queryRenderedFeatures(bbox, { layers: ['canopy-saved-pins'] });
        const topSaved = savedHits[0];
        if (topSaved && topSaved.geometry?.type === 'Point') {
          const coords = (topSaved.geometry as GeoJSON.Point).coordinates;
          const label = typeof topSaved.properties?.label === 'string' ? topSaved.properties.label : '';
          selectSavedPinRef.current({ pos: [coords[0], coords[1]], label });
          return;
        }
      }
      if (e.point && selectAltRef.current) {
        const altLayers = ['canopy-route-alts-line', 'canopy-route-alts-casing'].filter((id) =>
          Boolean(m.getLayer(id)),
        );
        if (altLayers.length > 0) {
          const queryLayers = ['canopy-route', 'canopy-route-casing', ...altLayers].filter((id) =>
            Boolean(m.getLayer(id)),
          );
          const pad = 10;
          const bbox: [maplibregl.PointLike, maplibregl.PointLike] = [
            [e.point.x - pad, e.point.y - pad],
            [e.point.x + pad, e.point.y + pad],
          ];
          const hits = m.queryRenderedFeatures(bbox, { layers: queryLayers });
          const top = hits[0];
          if (top && altLayers.includes(top.layer.id)) {
            const idx = top.properties?.index;
            if (typeof idx === 'number' && Number.isFinite(idx)) {
              selectAltRef.current(idx);
              return;
            }
          }
        }
      }
      clickRef.current?.([e.lngLat.lng, e.lngLat.lat]);
    };
    m.on('click', onClick);
    const detachLongPress = attachLongPress(m, (p) => {
      suppressNextClick = true;
      // Failsafe: if no click ever follows (touch long-press), don't let a
      // stale flag swallow a later genuine tap minutes afterwards.
      setTimeout(() => { suppressNextClick = false; }, 10_000);
      longPressRef.current?.(p);
    });

    /**
     * Handovers from the camera to the driver.
     *
     * `dragstart` is always a hand on the map. `rotatestart` and `pitchstart`
     * are not: the follow camera and the compass animate both, and a takeover
     * on those would mean the app's own camera moves disengaging the app's own
     * follow mode — the camera fighting itself. Animations carry no
     * `originalEvent`; gestures always do. That is the whole test.
     */
    const takeover = () => userCameraRef.current?.();
    m.on('dragstart', takeover);
    const gestureOnly = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) takeover();
    };
    m.on('rotatestart', gestureOnly);
    m.on('pitchstart', gestureOnly);

    // The compass control is driven by the map's real bearing, so it reports it.
    // `rotate` fires on every frame of a gesture, and the consumer re-renders
    // on every report — so throttle to animation frames and skip sub-degree
    // jitter that no compass needle can show anyway. The trailing frame
    // re-reads the live bearing, so the final resting angle is what lands.
    let lastReportedBearing = Number.NaN;
    let bearingRaf = 0;
    const onRotate = () => {
      const b = m.getBearing();
      if (Number.isFinite(lastReportedBearing)) {
        const delta = Math.abs((((b - lastReportedBearing + 540) % 360) + 360) % 360 - 180);
        if (delta < 1) return;
      }
      if (bearingRaf) return;
      bearingRaf = requestAnimationFrame(() => {
        bearingRaf = 0;
        lastReportedBearing = m.getBearing();
        bearingRef.current?.(lastReportedBearing);
      });
    };
    m.on('rotate', onRotate);
    // Camera reporting belongs to this adapter; native SDKs expose the same
    // centre callback. No projection or renderer object escapes into search.
    //
    // `jumpTo` fires `moveend` synchronously on every call and the follow
    // glide calls it once a frame, so an unthrottled report re-rendered App
    // at frame rate through `setMapCenter`. Glide frames report at most every
    // 250 ms — the caller's centre is then at worst a quarter second of glide
    // behind, which bounds to about a pixel by the time the glide converges —
    // while gestures and eases always report, since those are the moves where
    // the exact landing point is the driver's business.
    const onMoveEnd = () => {
      const now = performance.now();
      if (glideFrame.current && now - centreReportTs.current < 250) return;
      centreReportTs.current = now;
      const p = m.getCenter();
      centerRef.current?.([p.lng, p.lat]);
    };
    m.on('moveend', onMoveEnd);

    // Map errors (tile fetch failures, style problems) must not spam the log
    // per tile — log the first one and any *changed* one after that. A
    // recoverable state comes from the boot fallback below, not from here.
    let lastMapError = '';
    const onMapError = (e: { error?: Error }) => {
      const msg = e?.error?.message ?? 'unknown map error';
      if (msg === lastMapError) return;
      lastMapError = msg;
      console.warn('Map error (logged once per distinct error):', e?.error ?? msg);
    };
    m.on('error', onMapError);

    // WebGL context loss (GPU process restart, too many contexts) blanks the
    // canvas; MapLibre rebuilds on restore, but force our overlays/style
    // readiness to re-run so a restored context is never stuck blank.
    const canvas = typeof m.getCanvas === 'function' ? m.getCanvas() : null;
    const onContextLost = (e: Event) => {
      e.preventDefault();
      console.warn('WebGL context lost; overlays will be re-applied on restore');
    };
    const onContextRestored = () => {
      try { applyOverlays(m, overlayProps.current); } catch { /* style may be mid-swap */ }
      setReadyTick((t) => t + 1);
    };
    canvas?.addEventListener('webglcontextlost', onContextLost);
    canvas?.addEventListener('webglcontextrestored', onContextRestored);

    // The offline basemap's detail level is a function of zoom (`roadsToGeoJSON`
    // is called with the zoom to decide which roads are worth sending), but
    // nothing re-applied the overlays when the zoom changed — they were only
    // refreshed as a side effect of a GPS fix. On the offline style that meant
    // zooming in drew no new roads until the next position tick, and at a
    // standstill — where `maximumAge: 0` means fixes keep arriving, so at most a
    // second — the map visibly refused to gain detail.
    //
    // `zoomend` rather than `move` so a pinch does not re-serialise the
    // province once per frame; the overlay effect below already covers every
    // prop change, and this covers the one that is not a prop. The auto
    // zoom's own writes are excluded below — re-serialising the province at
    // frame rate would be the same bug with a new author.
    //
    // A zoom *in flight* is the one camera change the follow camera must
    // stand down for: its per-frame `jumpTo` calls MapLibre's `stop()`, which
    // aborts the zoom buttons' animated step one frame in and resets a live
    // pinch's handlers under the driver's fingers. Hold the glide for the
    // zoom's duration — it keeps ticking but writes nothing — and release it
    // here, where the re-aim (`zoomTick`) hands it the post-zoom transform to
    // solve against.
    //
    // `glideFrame.current` separates a zoom the *driver* made from the follow
    // camera's own. It mattered for one handler when only the centre was
    // driven; now the glide writes zoom every frame and `jumpTo` fires
    // `zoomstart`/`zoomend` synchronously around every write. Those frames
    // are not a zoom in flight to stand down for (the glide *is* the one
    // writing), not the driver's zoom to remember, and — through
    // `setZoomTick` — not something to re-render the map for 60 times a
    // second.
    const onZoomStart = () => {
      if (glideFrame.current) return;
      glide.current?.setHeld(true);
    };
    m.on('zoomstart', onZoomStart);
    const onZoomEnd = () => {
      if (glideFrame.current) return;
      glide.current?.setHeld(false);
      // The driver's zoom, remembered rather than snapped back: a pinch or a
      // zoom button becomes a decaying bias on the auto zoom (see
      // `followZoom.ts`) instead of being undone by the next fix. Only while
      // following — a zoom on the trip preview or after Exit has no auto zoom
      // to be a bias *on*, and `focus`/`fitNonce` moves would otherwise be
      // recorded as if the driver had made them.
      if (overlayProps.current.follow) autoZoom.current?.noteManual(m.getZoom());
      if (!ready.current) return;
      applyOverlays(m, overlayProps.current);
      // A pinch changes the look-ahead the lower-third solve needs. Re-aim
      // follow on zoomend rather than waiting for the next GPS fix.
      setZoomTick((t) => t + 1);
    };
    m.on('zoomend', onZoomEnd);

    return () => {
      // Detach long-press listeners and cancel any pending press timer so a
      // removed map never calls into refs of an unmounted component.
      detachLongPress();
      if (bearingRaf) cancelAnimationFrame(bearingRaf);
      canvas?.removeEventListener('webglcontextlost', onContextLost);
      canvas?.removeEventListener('webglcontextrestored', onContextRestored);
      m.off('click', onClick);
      m.off('rotate', onRotate);
      m.off('moveend', onMoveEnd);
      m.off('error', onMapError);
      m.off('zoomstart', onZoomStart);
      m.off('zoomend', onZoomEnd);
      m.off('dragstart', takeover);
      m.off('rotatestart', gestureOnly);
      m.off('pitchstart', gestureOnly);
      glide.current?.destroy();
      glide.current = null;
      autoZoom.current = null;
      m.remove();
      map.current = null;
      mapRef.current = null;
      if ((window as unknown as { __canopyMap?: MLMap }).__canopyMap === m) delete (window as unknown as { __canopyMap?: MLMap }).__canopyMap;
      ready.current = false;
    };
  }, []);

  /* ------------------------- swap data source ------------------------ */
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    // Tiles only help when there is a network; offline always uses .osm geometry.
    const want: 'tiles' | 'offline' = props.useTiles ? 'tiles' : 'offline';
    const wantTheme: ResolvedTheme = props.theme ?? 'night';
    const wantBasemap: BasemapMode = props.basemapMode ?? 'default';
    if (
      styleMode.current === want &&
      styleArchive.current === props.dataset?.basemap &&
      styleTheme.current === wantTheme &&
      styleBasemap.current === wantBasemap &&
      ready.current
    ) return;

    // Captured now, not after the await. The map instance is created once by the
    // effect above, and that effect's cleanup nulls `map.current` before this
    // one runs — so reading it in the cleanup would find null and skip the
    // listener removal it exists to do.
    const current = map.current;
    if (!current) return;

    let cancelled = false;
    /** Removers for the `once` handlers this effect has attached so far. */
    const listeners: Array<() => void> = [];
    const archiveAtBoot = props.dataset?.basemap;
    const boot = async () => {
      // Satellite/terrain requested while offline deliberately fall back to
      // the normal offline *vector* drawing: there is no offline raster
      // imagery source to honour the mode with, and pretending otherwise
      // would blank the map. The adopted source is reported honestly via
      // `onBasemapChange('offline')` below.
      const offline = () =>
        offlineStyle(
          props.dataset?.basemap ? attachStoredMap(props.dataset.basemap, maplibregl.addProtocol) : undefined,
          wantTheme,
        );
      let style: StyleSpecification;
      let mode: 'tiles' | 'offline' = want;
      if (want === 'tiles') {
        try {
          style = await buildStyle({ theme: wantTheme, basemapMode: wantBasemap });
        } catch (err) {
          console.warn('Tile style unavailable, using offline style', err);
          style = offline();
          mode = 'offline';
        }
      } else {
        style = offline();
      }
      // `buildStyle()` is a network round-trip. If the user loses connectivity
      // and regains it while it is in flight, or toggles the mode twice, two
      // boots race and the loser used to land last: `styleMode.current` would
      // then claim a mode the style does not match, and the guard at the top of
      // this effect would skip the update that would have fixed it.
      if (cancelled) return;
      /**
       * Ready means "the style is live and the overlays can be written into
       * it". `adoptStyle` says so as many times as the map announces itself —
       * `styledata` can arrive before the sources exist (the overlay pass
       * no-ops then) and `idle` comes later with everything in place — so the
       * state change is idempotent and the overlay pass re-runs on each.
       */
      const onReady = () => {
        applyOverlays(current, overlayProps.current);
        if (ready.current) return;
        ready.current = true;
        // A follow move issued before the style loaded was dropped. Re-run
        // it now, on the latest follow target, so entry doesn't need a fix.
        setReadyTick((t) => t + 1);
      };
      const recordAdopted = (adopted: 'tiles' | 'offline') => {
        // Reported after the cancellation check, so an abandoned boot does not
        // announce a source the map never adopted.
        onBasemapRef.current?.(adopted);
        setAdoptedMode(adopted);
        styleMode.current = adopted;
        styleArchive.current = props.dataset?.basemap;
        styleTheme.current = wantTheme;
        styleBasemap.current = wantBasemap;
        ready.current = false;
      };
      // `adoptStyle` owns the "when is it live" question — including the case
      // where the adopted style is identical to the one already loaded and
      // MapLibre announces *nothing* at all, which left the map permanently
      // without a route or a puck. See its header.
      //
      // Adoption itself can throw (a style MapLibre rejects outright). That
      // used to reject `boot()` unhandled and leave a blank map forever:
      // retry exactly once with the offline style, which is built locally
      // and cannot depend on the network that just failed.
      try {
        recordAdopted(mode);
        listeners.push(adoptStyle(current, style, onReady));
      } catch (err) {
        console.warn('Style adoption failed; retrying once with the offline style', err);
        if (cancelled || mode === 'offline') {
          if (mode === 'offline') console.error('Offline style adoption failed; map will stay on its placeholder style', err);
          return;
        }
        try {
          const fallback = offline();
          recordAdopted('offline');
          listeners.push(adoptStyle(current, fallback, onReady));
        } catch (fallbackErr) {
          console.error('Offline style fallback also failed to adopt', fallbackErr);
        }
      }
    };
    boot().catch((err) => {
      // Last resort: never an unhandled rejection, never a silent blank map.
      console.error('Map style boot failed', err);
    });

    return () => {
      // Without this, `cancelled` could never become true and the ready
      // handlers adopted above outlived a removed map — leaving an abandoned
      // boot free to declare readiness for a style the map never took.
      cancelled = true;
      for (const off of listeners.splice(0)) off();
      // Release the previous PMTiles archive when the dataset's archive has
      // changed, so its tile cache cannot pin buffers for the app's lifetime.
      // (Region removal also detaches via the store; detach is idempotent.)
      const nextArchive = overlayProps.current.dataset?.basemap;
      if (archiveAtBoot && archiveAtBoot !== nextArchive) {
        try { detachStoredMap(archiveAtBoot); } catch { /* headless / already detached */ }
      }
    };
    // The suppressions this effect used to need are gone: `onReady` now reads
    // `overlayProps.current` rather than closing over `props`, so the only prop
    // this effect depends on is the one it is keyed on.
  }, [props.useTiles, props.dataset?.basemap, props.theme, props.basemapMode]);

  /* --------------------------- overlays ------------------------------ */
  useEffect(() => {
    const m = map.current;
    if (!m || !ready.current) return;
    // Reads the ref, not the closure: a prop can change inside the window where
    // the style is booting, and this effect has already bailed by then. The
    // `styledata`/`idle` handler on that boot reads the same ref, so both paths
    // see the same props whichever order things happen in.
    applyOverlays(m, overlayProps.current);
    // The dependency list is spelled out rather than `[props]` on purpose: the
    // overlays are the expensive part of a render, and `props` is a fresh object
    // on every one of App's 1 Hz re-renders, so depending on it would
    // re-serialise the province every second whether or not anything visible
    // had changed. These are the values `applyOverlays` actually reads.
  }, [props.route, props.alternateRoutes, props.travelled, props.traffic, props.origin, props.destination, props.selectedPin, props.savedPins, props.location, props.locationAccuracy, props.locationHeading, props.maneuverPoints, props.reportPoints, props.dataset]);

  /* ---------------------------- camera ------------------------------- */
  useEffect(() => {
    const m = map.current;
    if (!m || !props.focus) return;
    // `bearing`/`pitch` are omitted unless the caller means them: an explicit
    // `undefined` would be read as "zero" by a camera that tests `in`, and every
    // pre-trip focus (region centre, route preview) means "keep the current
    // angle", not "face north and lie flat". The one caller that does mean it
    // is Exit navigation, which passes 0/0 to undo the trip's tilt.
    const angle =
      props.focus.bearing !== undefined || props.focus.pitch !== undefined
        ? { bearing: props.focus.bearing ?? 0, pitch: props.focus.pitch ?? 0 }
        : {};
    m.easeTo({ center: props.focus.center, zoom: props.focus.zoom, ...angle, duration: cameraDuration(400) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focus?.center?.[0], props.focus?.center?.[1], props.focus?.zoom, props.focus?.bearing, props.focus?.pitch, props.focus?.nonce]);

  /**
   * The follow camera: where the drive camera points, and the glide that
   * takes it there.
   *
   * Keyed on the target's fields, not its identity, so App can rebuild the
   * object every tick without re-running the move on unrelated renders — and
   * so the move runs exactly when the road, not the render, says so.
   *
   * This effect owns the *target*; `followGlide.ts` owns the motion toward
   * it. Each GPS fix computes a fresh target and hands it to the glide, which
   * chases it frame by frame from wherever the camera is — re-targeting
   * mid-glide is a swap of numbers, not a restart, so fixes arrive into a
   * moving camera without the pause-between-legs stutter that a per-fix
   * easeTo (or a per-fix loop restart) leaves behind. Turn rate is capped
   * there too, so a 90° right turn sweeps over ~2s instead of snapping in one
   * chunk.
   *
   * The camera aims *ahead* of the car (`lookAheadMetres`) so the car sits in
   * the lower third with the road filling the view — 16% of the viewport
   * height below centre, measured against the nav layouts at 892×412 and
   * 1280×720 where the banner stack owns the top third. The look-ahead is
   * solved against the map's own projection and scales with the live zoom, so
   * pinching changes how much road is visible without shoving the car off the
   * bottom of the screen.
   *
   * Zoom rides the same solve backwards: the aim point should sit
   * `followZoom.ts`'s span of *driving* ahead of the car — seconds of the
   * measured speed, so a city block is framed at block scale and a motorway
   * at motorway scale with neither road named — and the zoom is the one at
   * which that span fills the band above the car. The driver's own zoom is
   * kept as a decaying bias on the answer, so a pinch is obeyed for minutes,
   * not fought at the next fix.
   *
   * The settle pass exists because the aim is solved against the transform
   * *before* the move, and the move's own tilt changes the mapping — the
   * first tick of a trip is the wide-awake one. When the glide reports it has
   * landed, this re-checks where the car actually landed and re-targets once
   * if it is more than 6px off, up to two corrections. It hangs off the
   * glide's convergence callback, and each re-run of this effect installs its
   * own (the cleanup uninstalls it), so only the newest fix may correct — and
   * a drag disengages follow before any of this runs, so the pass never
   * fights the driver.
   *
   * Reduced motion takes the target as a jump and no glide at all.
   */
  useEffect(() => {
    const m = map.current;
    const g = glide.current;
    const f = props.follow;
    // Clear the target when follow is off (driver took the camera / exit /
    // overview). The loop stops at its next frame without writing — and the
    // zoom policy forgets the driver's bias and its speed history, so the
    // next follow session starts from the measured speed alone.
    if (!f) { g?.clear(); autoZoom.current?.reset(); return; }
    if (!m || !g) return;
    const offY = (m.getContainer().clientHeight || 412) * 0.16;
    const centreNow = (): LatLng => [m.getCenter().lng, m.getCenter().lat];
    // This fix's speed goes to the policy before anything is solved: the span
    // it answers with is what the aim distance and the zoom are both measured
    // against.
    autoZoom.current?.update(f.speed);
    const computeDesired = (): GlideTarget => {
      const centre = centreNow();
      const project = (p: LatLng) => m.project(p);
      const useRoute = !!(f.route && f.route.length >= 2 && f.along !== undefined);
      const ahead = useRoute
        ? lookAheadAlongRoute(project, centre, f.center, f.route!, f.along!, offY)
        : lookAheadMetres(project, centre, f.center, f.bearing, offY);
      const target: LatLng = useRoute
        ? pointAtDistance(f.route!, (f.along ?? 0) + ahead)
        : destinationPoint(f.center, f.bearing, ahead);
      // The auto zoom, solved rather than looked up: the aim point should sit
      // `spanMetres()` of driving ahead of the car, and `offY` — the same
      // lower-third band the aim solves for — is the pixel budget that span
      // gets. Measuring the span on the live projection (two `project` calls)
      // is what makes the answer right for this latitude, this pitch and this
      // viewport without any of them being parameters; `targetZoom` inverts
      // the measurement to the zoom at which the span would fill the band.
      //
      // Arriving does something useful for free: `pointAtDistance` clamps at
      // the route's end, so on the final stretch the span measures short and
      // the camera zooms in on the destination.
      const span = autoZoom.current?.spanMetres() ?? 0;
      const spanPoint = useRoute
        ? pointAtDistance(f.route!, (f.along ?? 0) + span)
        : destinationPoint(f.center, f.bearing, span);
      const at = project(f.center);
      const to = project(spanPoint);
      // Vertical component only: `offY` is a vertical band (the lower-third
      // offset), and the span point ahead of the car projects almost purely
      // vertically once the map is rotated to the bearing. The diagonal
      // hypot would spend horizontal pixels the band does not have.
      const zoom =
        autoZoom.current?.targetZoom(m.getZoom(), offY, Math.abs(at.y - to.y)) ?? m.getZoom();
      return { center: target, bearing: f.bearing, pitch: f.pitch, zoom };
    };
    const target = computeDesired();
    if (reducedMotion()) {
      // Marked as the camera's own write: `zoomstart`/`zoomend` fire around
      // this jump too, and a jump to the follow target must not record a
      // driver bias or bump `zoomTick`.
      glideFrame.current = true;
      m.jumpTo(target);
      glideFrame.current = false;
      return;
    }
    // Settle pass: if the lower-third is >6px off once the glide lands,
    // recompute that one target and glide again. Stop after two corrections.
    let corrections = 0;
    const settle = () => {
      if (corrections >= 2) return;
      const err = m.project(f.center).y - (m.project(centreNow()).y + offY);
      if (Math.abs(err) <= 6) return;
      corrections += 1;
      g.retarget(computeDesired());
    };
    g.setOnSettle(settle);
    g.retarget(target);
    return () => { g.setOnSettle(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.follow?.center?.[0], props.follow?.center?.[1], props.follow?.bearing, props.follow?.pitch, props.follow?.speed, props.follow?.along, props.follow?.route, readyTick, zoomTick]);

  /**
   * One-shot camera commands from the navigation controls.
   *
   * Keyed on the nonce so the same command can fire twice; keyed on nothing
   * else so a re-render does not re-zoom. `zoomIn`/`zoomOut` are MapLibre's own
   * animated steps (1 zoom level), and `north` animates the bearing home.
   */
  useEffect(() => {
    const m = map.current;
    const cmd = props.viewCmd;
    if (!m || !cmd) return;
    if (cmd.kind === 'zoom-in') m.zoomIn({ duration: cameraDuration(220) });
    else if (cmd.kind === 'zoom-out') m.zoomOut({ duration: cameraDuration(220) });
    else if (cmd.kind === 'flat') m.easeTo({ bearing: 0, pitch: 0, duration: cameraDuration(400) });
    else m.easeTo({ bearing: 0, duration: cameraDuration(350) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.viewCmd?.nonce]);

  useEffect(() => {
    const m = map.current;
    if (!m || !props.fitNonce) return;
    const pts = props.route?.length ? props.route : props.destination ? [props.destination] : null;
    if (pts?.length) fitPoints(m, pts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.fitNonce]);

  /**
   * The map lives inside a wrapper the library never touches.
   *
   * MapLibre adds `.maplibregl-map { position: relative }` to whatever element
   * it is constructed with, and its stylesheet is a *separate lazily-loaded*
   * chunk. `.map { position: absolute; inset: 0 }` ties with it on specificity,
   * so which one won depended on stylesheet order — and once the map was split
   * into its own chunk, its CSS always arrived second and always won. The map
   * container measured 0px tall, the canvas fell back to its default 412x300,
   * and nothing rendered at all.
   *
   * Fixing it by raising specificity would work today and break silently again
   * the next time MapLibre adds a class or a second matching rule. Sizing a
   * wrapper we own, which the library has no opinion about, cannot be reordered
   * out from under us.
   */
  /*
   * The map, as something assistive technology can name.
   *
   * MapLibre's canvas is focusable — which is good, because a keyboard user can
   * pan it — but it arrived here unnamed, so it was the *first tab stop on every
   * screen*, before the app bar that is visually at the top, announcing an
   * unnamed graphic. There was also no text alternative for what it displays: the
   * route, the destination pin, the traffic tint and the maneuver dots are all
   * conveyed visually and nowhere else.
   *
   * `role="img"` with a name composed from live state is the honest description
   * of a canvas — it conveys information and is not itself operable markup. The
   * name says what the map is *showing*, which is the information a sighted
   * driver gets for free, so it is composed rather than written once:
   *
   *     Map. Route to Elbow St. Offline basemap. No traffic data.
   *
   * A route, the basemap's actual source, and the traffic state are the three
   * facts a driver cannot get any other way.
   */
  const described = [
    'Map',
    props.destination ? `Route to ${props.destination.join(', ')}` : null,
    adoptedMode === 'tiles' ? 'Online basemap' : 'Offline basemap, drawn from your imported extract',
    props.traffic && props.traffic.length ? 'Traffic overlay shown' : null,
    props.reportPoints?.length ? `${props.reportPoints.length} reported hazard${props.reportPoints.length === 1 ? '' : 's'} on the map` : null,
  ].filter(Boolean).join('. ');

  return (
    <div className="map-host" role="img" aria-label={described}>
      <div ref={container} className={props.className ?? 'map'} />
    </div>
  );
}

/**
 * Whether the driver asked for reduced motion.
 *
 * Read live rather than captured once: the preference can change while the app
 * is open, and a WebView that reports `false` before the system setting has
 * propagated should start honouring it the moment it does.
 *
 * MapLibre's camera animations are configured in JS, not CSS, so the
 * `prefers-reduced-motion` rule in `styles.css` cannot reach them. That rule's
 * comment says as much and points here — but nothing here implemented it, so
 * every recentre, overview, fit-route and fit-region move animated for 400–450 ms
 * regardless of the setting. Every camera move now goes through
 * `cameraDuration`, so the setting is honoured in one place.
 */
function reducedMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    // A WebView with no `matchMedia` at all: animate, as before.
    return false;
  }
}

/** `duration: 0` is a jump. That is the point. */
const cameraDuration = (ms: number) => (reducedMotion() ? 0 : ms);

/**
 * Frame some points: one point is zoomed to, several are fitted.
 *
 * Module-private — this used to be exported with a comment claiming "the
 * overlay" used it, and no module did. An export nobody consumes is a public
 * promise nobody can keep.
 */
function fitPoints(m: MLMap, pts: LatLng[], padding = 72) {
  if (pts.length === 1) {
    m.easeTo({ center: pts[0], zoom: 16, duration: cameraDuration(400) });
    return;
  }
  let w = 180, s = 90, e = -180, n = -90;
  for (const [x, y] of pts) {
    if (x < w) w = x; if (x > e) e = x;
    if (y < s) s = y; if (y > n) n = y;
  }
  // Antimeridian: a route crossing ±180° spans ~360° naively and would fit
  // the whole world. If the longitude span exceeds half the globe, unwrap
  // negative longitudes by +360° so the bounds are the short way across.
  if (e - w > 180) {
    w = 180; e = -180;
    for (const [x, y] of pts) {
      const ux = x < 0 ? x + 360 : x;
      if (ux < w) w = ux; if (ux > e) e = ux;
      if (y < s) s = y; if (y > n) n = y;
    }
  }
  m.fitBounds([[w, s], [e, n]], { padding, duration: cameraDuration(450), maxZoom: 17 });
}

/** Style used with no network: the night or day palette over our own .osm geometry. */
function offlineStyle(pmtilesUrl?: string, theme: ResolvedTheme = 'night'): StyleSpecification {
  // The shared navigation set, not a copy of it: the offline road layers
  // (`canopy-osm-casing` / `-minor` / `-roads`) are owned by `offlineStyleSpec`
  // because they need a zoom ramp that starts well below 10, and a second
  // definition of `canopy-osm-roads` in the overlay list would be a duplicate
  // layer id, which MapLibre rejects outright. `navOverlays()` is exactly the
  // overlay set without those layers — which is what the hand-written copy
  // here was trying, and starting, to be.
  return offlineStyleSpec(navOverlays(theme), pmtilesUrl, { theme, glyphsUrl: BUNDLED_GLYPHS_URL });
}

export default MapView;
