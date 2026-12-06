import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TrafficOverlay } from './map/overlays';
import { buildStageStep, type BuildProgress } from './osm/engine';
import type { OsmDataset } from './osm/engine.worker';
import type { Region } from './osm/regions';
import type { GazEntry } from './search/gaz';
import { searchContext, searchType } from './search/types';
import {
  mergeHits, highlightRanges,
  type RankedHit, type HitSource,
} from './search/results';
import { searchPlaces, type Place } from './nav/geocode';
import {
  resolveRoute, isOnline, watchConnectivity, PROVIDERS, localToRoute,
  NoRouteError, type ProviderId, type EngineAttempt,
} from './nav/providers';
import {
  DEFAULT_SELECTION, planRoute, engineStatuses, probeEngine, describeProvenance,
  describeAttempt, hasManeuvers, ANY_ONLINE, ANY_ONLINE_LABEL,
  type EngineSelection, type EngineId, type EngineProbe,
} from './nav/engines';
import type { Route, ValhallaManeuver } from './nav/valhalla';
import { maneuverIcon, isMajorManeuver, shieldOf, exitToOf, spokenInstructionOf, type LegStep } from './nav/maneuver';
import {
  describeTraffic, routeWithTraffic, type TrafficLevel,
} from './nav/traffic';
import { offRouteThreshold, progressAlong as routeProgress } from './nav/offroute';
import {
  observeFix, beginReroute, finishReroute, resetReroute, rerouteBanner,
  createRerouteState, type RerouteState,
} from './nav/reroute';
import { RequestGate, isSuperseded } from './nav/requests';
import { getLocalValhalla } from './nav/valhalla-local';
import { stepsEmptyReason } from './nav/steps';
import { inferSteps, summariseTrace, type GuidanceTraceEntry } from './nav/guidance';
import {
  startSimulator, stopSimulator, simulatorInstalled, currentSimulator,
  onSimulatorChange, simulatorState, progressFraction,
} from './nav/simulate';
import type { SimulatorState } from './nav/simulator';
import { observeChromeHeights } from './nav/chrome';
import {
  formatDistance, formatDuration, formatClock, lineLength, headingAlong,
  snapAlong, snapToPolyline, vertexAt, haversineM, type LatLng,
} from './geo';
import { placeOnRoute, startPosition, type RoutePosition } from './nav/progress';
import { ink, accentNight, semantic, applyThemeTokens, type as T, DP, ICON, SEP } from './theme';
import { useLocation, type LocationMode, type Fix } from './nav/location';
import {
  readSelection, writeSelection, readUnits, writeUnits,
  readApiKey, writeApiKey, readEndpoint, writeEndpoint, validateEndpoint,
  readPlaces, writePlace, readRecents, pushRecent, clearRecents,
  readAvoidances, writeAvoidances, readAudioMode, writeAudioMode, nextAudioMode,
  type PlaceSlot, type SavedPlace, type RecentSearch, type StoredAvoidances, type AudioMode,
} from './settings';
import { describeError } from './errors';
import { useTextScale } from './textscale';
import { isVoiceAvailable, onVoiceAvailabilityChange, speak, cancelSpeech, announceBand, ANNOUNCE_RUNGS } from './nav/voice';
import { promptFor, stepPrompts, ARRIVAL_PROMPT } from './nav/prompts';
import type { PrimeItem } from './audio/tts/engine';
import {
  importRegionFile, importPackFile, packRegionId, localRegionId, localRegionName, regionLib, useRegions,
  restoreRegions,
} from './regions/store';
import {
  ManeuverIcon, IconSearch, IconBack, IconClose, IconMute, IconSound, IconOverview,
  IconLayers, IconTraffic, IconSettings, IconHome, IconGoto, IconChevronRight,
  IconFile, IconLocate, IconCar, IconRefresh,
  IconInfo, IconPin, IconCheck, IconCompass, IconPlus, IconMinus, IconMessage,
  IconWarning, IconClock, SearchTypeIcon,
} from './icons';

const ENGINE_IDS: readonly string[] = [...PROVIDERS.map((p) => p.id as string), 'any-online'];

/* --------------------------- deferred views --------------------------- */

/**
 * MapLibre and the region manager are the two heaviest things the app can load,
 * and neither is needed to render the first frame. MapLibre alone was most of
 * the 1.4 MB entry chunk; the region manager drags in the streaming downloader,
 * the IndexedDB cache and the download catalogue.
 *
 * Both are `lazy` so they are fetched on first use instead of at startup. The
 * map is behind a `Suspense` boundary that paints the same background colour the
 * canvas would, so the swap is invisible rather than a flash of grey.
 *
 * The default exports already exist on both modules, so no interop shim.
 */
const MapView = lazy(() => import('./map/MapView'));
const RegionsScreen = lazy(() => import('./regions/RegionsScreen'));
const PackServiceSettings = lazy(() => import('./regions/PackServiceSettings'));
const CreatePackFlow = lazy(() => import('./regions/CreatePackFlow'));
const ImportPackView = lazy(() => import('./regions/ImportPackView'));

type Screen = 'home' | 'search' | 'preview' | 'navigating' | 'steps' | 'settings' | 'import' | 'regions' | 'engines';

/**
 * Where Escape goes from each screen.
 *
 * Unwinding one level is what a back affordance means. Anything absent returns
 * to `home`, which is the right answer for a screen that *is* the top level.
 * `navigating` is deliberately absent: Escape must not end a trip, because
 * ending a navigation is a decision with consequences, not a dismissal.
 */
const BACK_FROM: Partial<Record<Screen, Screen>> = {
  search: 'home',
  preview: 'home',
  steps: 'navigating',
  settings: 'home',
  import: 'home',
  regions: 'home',
  engines: 'settings',
};

/**
 * Screen names for the landmark label.
 *
 * Every screen had no heading and no landmark, so navigating by either found
 * nothing. Naming the current screen means "jump to main" also answers "where am
 * I", which is the question a user of assistive technology is actually asking.
 */
const SCREEN_NAMES: Record<Screen, string> = {
  home: 'Home',
  search: 'Search',
  preview: 'Route preview',
  navigating: 'Navigating',
  steps: 'Turn list',
  settings: 'Settings',
  import: 'Import a map',
  regions: 'Regions',
  engines: 'Routing engines',
};

/**
 * Moves focus to an element without letting the browser scroll to it.
 *
 * `focus()` scrolls by default, which on a `position: fixed` layout means the
 * whole viewport jumps — and on the navigation screen, whose entire UI is
 * absolutely positioned over the map, a stray scroll is disorienting rather than
 * helpful. `preventScroll` is not universally supported on older Android
 * WebViews, so the position is restored afterwards rather than trusted.
 */
/** Exported so `RegionsScreen` can use the same rule for its own focus moves. */
export function focusQuietly(el: HTMLElement | null | undefined) {
  if (!el) return;
  const x = window.scrollX;
  const y = window.scrollY;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  window.scrollTo(x, y);
}

/* ---------------------------- engines ---------------------------- */

/**
 * Who answered the current route, and what happened to every other engine.
 *
 * Held as state rather than derived from the selection because the selection is
 * a preference and this is a record of an event. They coincide only when nothing
 * failed, and the whole point of tracking them separately is the case where they
 * do not.
 */
interface RouteProvenance {
  used: ProviderId;
  fellBack: boolean;
  attempts: EngineAttempt[];
  /**
   * Wall-clock for the whole request, engine time included.
   *
   * `when` is a fact about when this was recorded, not a clock the UI reads, so
   * it is not a `Date` — a `Date` in state invites rendering it.
   */
  totalMs: number;
  when: number;
}

/* --------------------------- map layers --------------------------- */

/**
 * The map layers this app can honestly draw.
 *
 * Satellite/terrain is deliberately absent: no imagery source is configured
 * anywhere in the codebase, and a grey rectangle labelled "Satellite" would be
 * worse than offering nothing. If an imagery source is ever wired up it belongs
 * in this list.
 */
type LayerId = 'default' | 'traffic';

interface LayerOption {
  id: LayerId;
  label: string;
  /** One honest line about what this layer can and cannot do right now. */
  detail: string;
  available: boolean;
}

/**
 * What the routing provider told us about traffic, or why it told us nothing.
 *
 * This is a report of a query, never a guess: `status: 'ready'` only exists
 * when `routeWithTraffic` came back with `live` or `estimated` confidence.
 */
interface TrafficVerdict {
  status: 'idle' | 'probing' | 'ready' | 'unavailable';
  confidence?: 'live' | 'estimated';
  secondsSaved: number;
  /** The provider's own wording for the verdict, used verbatim in the UI. */
  note?: string;
  /** Why there is no traffic data. Empty when there is. */
  reason: string;
}

const NO_TRAFFIC: TrafficVerdict = { status: 'idle', secondsSaved: 0, reason: '' };

/**
 * Congestion along a route, measured from the provider's own numbers.
 *
 * Every Valhalla maneuver reports the length and the travel time of the road
 * ahead of it, so `time / length` is the speed the provider actually predicted
 * for that stretch — with live traffic loaded, that prediction is what the
 * congestion did to the ETA. Bins are relative to the route's own median
 * speed: a stretch covered at 60% of the typical pace for this trip is slow,
 * whatever that road's speed limit happens to be. Absolute thresholds would be
 * arbitrary; this only says "slower than the rest of this trip".
 *
 * Two rules keep it from inventing congestion:
 *  - a maneuver with no time or no length contributes nothing at all;
 *  - this is only ever called for a route the provider proved it had traffic
 *    for. `estimateTraffic()` bins a geometry by point spacing and labels every
 *    stretch `unknown`, so painting from it would be drawing fiction.
 */
function congestionSpans(route: Route): TrafficOverlay[] {
  const geometry = route.geometry;
  const last = geometry.length - 1;
  if (last < 1) return [];

  const measured: { i0: number; i1: number; mps: number }[] = [];
  // Valhalla reports maneuver and summary lengths in the requested units, so a
  // km route hands back kilometres. Getting this wrong would not show up as a
  // visible bug — the bins are relative — but the numbers would be fiction.
  const unitToMetres = route.units === 'miles' ? 1609.344 : 1000;
  for (const m of route.maneuvers) {
    const i0 = Math.max(0, Math.min(m.begin_shape_index, last));
    const i1 = Math.max(0, Math.min(m.end_shape_index, last));
    if (i1 <= i0 || !(m.time > 0)) continue;
    // Prefer the provider's length; fall back to the real geometry only when it
    // omitted one, and require a positive time either way.
    const metres = m.length > 0 ? m.length * unitToMetres : lineLength(geometry.slice(i0, i1 + 1));
    if (!(metres > 0)) continue;
    measured.push({ i0, i1, mps: metres / m.time });
  }
  if (!measured.length) return [];

  const sorted = measured.map((m) => m.mps).sort((a, b) => a - b);
  const median = sorted[Math.floor((sorted.length - 1) / 2)] || 0;
  if (!(median > 0)) return [];

  const bin = (mps: number): TrafficLevel => {
    const ratio = mps / median;
    return ratio < 0.6 ? 'dense' : ratio < 0.85 ? 'slow' : 'free';
  };

  // Chop each stretch into chunks so the tint follows the road rather than
  // cutting the corners as one long chord, without a feature per vertex.
  const CHUNK = 8;
  const spans: TrafficOverlay[] = [];
  for (const m of measured) {
    const level = bin(m.mps);
    // A stretch reported as free-flow keeps the normal blue route: painting it
    // green would claim a clear road we were never actually told about.
    if (level === 'free') continue;
    for (let i = m.i0; i < m.i1; i += CHUNK) {
      const j = Math.min(m.i1, i + CHUNK);
      const path = geometry.slice(i, j + 1);
      if (path.length > 1) spans.push({ level, path });
    }
  }
  return spans;
}

/* ------------------------------ App ------------------------------ */

export default function App() {
  // A no-op whose only job is the attribute it writes. See `textscale.ts`: the
  // platform's font-size setting does not reach this app's type, because every
  // token emits an absolute `px`. Without this the navigation screen overlaps
  // itself the moment the text is large by any means.
  useTextScale();
  const [screen, setScreen] = useState<Screen>('home');
  const [online, setOnline] = useState(isOnline());
  /**
   * Which engine answers, and whether another may answer instead.
   *
   * Two controls rather than one radio group, because "I want Valhalla" and "let
   * me have the offline engine if Valhalla is down" are different requests. See
   * `nav/engines.ts`.
   */
const [selection, setSelection] = useState<EngineSelection>(() => {
    const saved = readSelection(ENGINE_IDS);
    return {
      preferred: (ENGINE_IDS.includes(saved.engine) ? saved.engine : DEFAULT_SELECTION.preferred) as EngineId,
      allowFallback: saved.fallback !== 'strict',
    };
  });
  const [apiKey, setApiKey] = useState(() => readApiKey());
  const [endpoint, setEndpoint] = useState(() => readEndpoint());

  const [dataset, setDataset] = useState<OsmDataset | null>(null);
  const regions = useRegions();
  const [mapCenter,setMapCenter] = useState<LatLng | undefined>(undefined);
  /**
   * Who actually answered the current route, and what became of every other
   * engine on the plan.
   *
   * Recorded as a fact rather than read back off the selection, because the two
   * genuinely differ whenever a fallback fires — and the fallback engine has
   * different capabilities, so labelling a locally-computed route with a hosted
   * provider's name would imply turn-by-turn that is not there.
   */
  const [provenance, setProvenance] = useState<RouteProvenance | null>(null);

  const [progress, setProgress] = useState<BuildProgress | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  /**
   * Non-fatal import complaints, shown separately from `importError`.
   *
   * Distinct because they mean different things: an error means nothing was
   * changed, a warning means the import succeeded and something about it is
   * worth knowing. Rendering them with the same card would teach users to ignore
   * the card that means "your map is gone".
   */
  const [importWarn, setImportWarn] = useState<string | null>(null);
  // Subscribes to the library, so every screen re-renders when a region lands.

  const [destination, setDestination] = useState<{ pos: LatLng; label: string } | null>(null);
  const [origin, setOrigin] = useState<LatLng | null>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const routeRef = useRef<Route | null>(null);
  useEffect(() => { routeRef.current = route; }, [route]);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [routing, setRouting] = useState(false);
  const routingRef = useRef(false);
  useEffect(() => { routingRef.current = routing; }, [routing]);
  const [degraded, setDegraded] = useState<string[]>([]);

  const [progressAlong, setProgressAlong] = useState(0);
  /**
   * Programmatic camera target.
   *
   * `bearing`/`pitch` are optional and passed only by the one caller that means
   * them — Exit navigation, restoring the flat presentation. Every other focus
   * keeps the angle the map is already at.
   */
  const [focus, setFocus] = useState<{ center: LatLng; zoom: number; bearing?: number; pitch?: number } | null>(null);
  const [fitNonce, setFitNonce] = useState(0);
  const [audioMode, setAudioMode] = useState<AudioMode>(() => readAudioMode());
  const [recents, setRecents] = useState<RecentSearch[]>(() => readRecents());
  const [avoidances, setAvoidances] = useState<StoredAvoidances>(() => readAvoidances());

  /**
   * Whether the camera is following the car.
   *
   * The trip's default and the driver's to take away: any drag, twist or tilt
   * of the map drops it (see `MapView`'s `onUserCamera`), and the recentre
   * button puts it back. While it is up, the camera faces forward along the
   * route and holds the car in the lower third; while it is down, nothing in
   * the app moves the camera except the buttons the driver pressed.
   *
   * This is the fix for "when I moved, it kept moving the view back to the
   * current position": the app used to re-fit the camera on a timer and on
   * every reroute, so a driver who looked around was snapped home every few
   * seconds. Following is now a *state*, and it is off the moment the driver
   * touches the map.
   */
  const [follow, setFollow] = useState(false);

  /* ------------------ map controls, reports, toast ------------------ */

  /**
   * One-shot camera commands for the navigation map controls.
   *
   * `nonce` is a counter rather than a timestamp so two clicks in the same
   * millisecond are still two commands — the state is the *identity* of the
   * command, not a description of it, and `MapView` keys on the nonce alone.
   */
  const [mapCmd, setMapCmd] = useState<{ kind: 'zoom-in' | 'zoom-out' | 'north' | 'flat'; nonce: number } | null>(null);
  const mapCmdNonce = useRef(0);
  const sendMapCmd = useCallback((kind: 'zoom-in' | 'zoom-out' | 'north' | 'flat') => {
    mapCmdNonce.current += 1;
    setMapCmd({ kind, nonce: mapCmdNonce.current });
  }, []);

  /**
   * The map's rotation, so the compass shows truth rather than north-up.
   *
   * The map is rotatable; a compass that assumed `0` would be a button
   * labelled "north" pointing somewhere else the moment the driver twisted the
   * map with two fingers.
   */
  const [mapBearing, setMapBearing] = useState(0);

  /** The report sheet on the navigation screen. */
  const [reportOpen, setReportOpen] = useState(false);
  const reportOpenRef = useRef(false);
  useEffect(() => { reportOpenRef.current = reportOpen; }, [reportOpen]);

  /**
   * The trip-options menu — what the bottom sheet's route-options button opens.
   *
   * Lives here rather than inside `NavOverlay` for the same reason `reportOpen`
   * does: Escape unwinds sheets one level at a time from the key handler, and
   * that handler is registered once on mount. A menu that only the overlay knew
   * about would be the one sheet Escape could not close — and Escape on the
   * navigation screen deliberately does nothing else, so the menu would have
   * been un-dismissable by keyboard except through its own close button.
   */
  const [tripMenuOpen, setTripMenuOpen] = useState(false);
  const tripMenuOpenRef = useRef(false);
  useEffect(() => { tripMenuOpenRef.current = tripMenuOpen; }, [tripMenuOpen]);

  /**
   * What the driver has reported, and where.
   *
   * Marked on the map, because a report that only lives in a toast is a report
   * the driver cannot act on later — "where was that hazard?" is the whole
   * question. There is no server in this app: the mark is local, and nothing in
   * the UI pretends otherwise.
   */
  const [reports, setReports] = useState<{ pos: LatLng; kind: string }[]>([]);
  const reportPoints = useMemo<LatLng[]>(() => reports.map((r) => r.pos), [reports]);

  /**
   * A short-lived status message.
   *
   * One global region rather than per-screen ones, for the reason `App`'s
   * screen-name region gives: a live region created together with its text is
   * dropped by most screen readers, and one that already exists is not.
   */
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  /**
   * Where the search screen goes back to.
   *
   * `home` from the launcher, `navigating` from search-along-route. A single
   * `BACK_FROM` table could not express that: the same screen has a different
   * "one level up" depending on how it was opened, and sending a driver who was
   * mid-trip back to the launcher silently ended their navigation.
   */
  const [searchFrom, setSearchFrom] = useState<'home' | 'nav'>('home');
  const searchFromRef = useRef(searchFrom);
  useEffect(() => { searchFromRef.current = searchFrom; }, [searchFrom]);
  // A character typed on a hardware keyboard before the search screen mounted.
  const [pendingInitialQuery, setPendingInitialQuery] = useState('');
  const [units, setUnits] = useState<'metric' | 'imperial'>(() => readUnits());

  /**
   * The driver's own Home and Work.
   *
   * Read through `readPlaces`, which validates: this is durable untrusted state,
   * and a coordinate that is not a coordinate reads back as a destination in the
   * ocean. See the note on `SavedPlace`.
   */
  const [places, setPlaces] = useState<Partial<Record<PlaceSlot, SavedPlace>>>(() => readPlaces());

  /**
   * Which slot the next picked destination should be saved to, or `null`.
   *
   * Set by tapping an unset launcher tile; consumed by the preview screen, whose
   * "Set as Home"/"Set as Work" button then writes here and clears it. Kept as
   * state rather than a ref because it has to survive the screen change.
   */
  const [placePending, setPlacePending] = useState<PlaceSlot | null>(null);

  const savePlace = useCallback((slot: PlaceSlot, value: SavedPlace | null) => {
    const problem = writePlace(slot, value);
    if (problem) { setSettingsNotice(problem); return; }
    setPlaces(readPlaces());
    setPlacePending(null);
  }, []);

  const recordRecent = useCallback((pos: LatLng, label: string) => {
    pushRecent({ pos, label });
    setRecents(readRecents());
  }, []);

  const onClearRecents = useCallback(() => {
    clearRecents();
    setRecents([]);
  }, []);

  /**
   * Surfaced only when storage actually refused something.
   *
   * Cleared on the next successful write, so a private-window warning does not
   * become permanent.
   */
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  /**
   * Persist every settings change.
   *
   * One effect rather than four so the writes are visible in one place, and a
   * storage failure is reported once through the existing banner rather than
   * swallowed per-setting.
   */
  useEffect(() => {
    const problems = [
      writeSelection({
        engine: selection.preferred,
        fallback: selection.allowFallback ? 'fallback' : 'strict',
      }),
      writeUnits(units),
      writeApiKey(apiKey),
      writeEndpoint(endpoint),
      writeAvoidances(avoidances),
      writeAudioMode(audioMode),
    ].filter((p): p is string => p !== null);
    setSettingsNotice(problems.length ? problems[0] : null);
  }, [selection.preferred, selection.allowFallback, units, apiKey, endpoint, avoidances, audioMode]);
  // Valhalla expects km/miles; our formatters expect metric/imperial.
  const valhallaUnits: 'km' | 'miles' = units === 'imperial' ? 'miles' : 'km';

  // Real GPS on device, Geolocation API in a browser, simulated as a last resort.
  const { fix, mode: locationMode, error: locationError, stale: fixStale } = useLocation(true);
  const location = fix.pos;

  /* ----------------------- focus and announcement ---------------------- */

  /**
   * Where focus goes when the screen changes, and where it came back to.
   *
   * ## What was wrong
   *
   * There was exactly one `focus()` call in the whole app and it only ever
   * targeted the search field. Everything else changed screens by swapping React
   * state, which **unmounts the control that was just activated**. Focus then
   * fell to `<body>` — so the next Tab restarted from the top of the document.
   *
   * On the Regions screen that means tabbing through roughly sixty catalogue rows
   * to get back to where you were. And because a letter keypress while a button
   * is focused opened search, pressing `s` after tapping "Settings" both lost your
   * place *and* navigated away. On a head unit driven by a rotary controller or a
   * switch, losing focus is losing the app.
   *
   * So a screen change now does two things: it announces where the user has
   * arrived, and it puts focus on that screen's own heading so subsequent arrow
   * and Tab keys continue from the new content rather than from the document.
   */
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  /**
   * The element focused before the last screen change, so `Back` returns to it.
   *
   * Keyed by screen name rather than held as a single value: returning to the
   * launcher from Settings should return to the card that was pressed, but
   * returning to Search from the preview should return to the result list.
   */
  const returnFocus = useRef<{ screen: Screen; el: HTMLElement | null } | null>(null);

  /** Navigates to a screen, remembering where focus came from. */
  const go = useCallback((next: Screen) => {
    returnFocus.current = {
      screen: screenRef.current,
      el: (document.activeElement as HTMLElement | null) ?? null,
    };
    setScreen(next);
  }, []);

  const previousScreen = useRef<Screen | null>(null);
  useEffect(() => {
    if (previousScreen.current === screen) return;
    previousScreen.current = screen;

    /*
     * Focus the heading only if nothing has legitimately claimed it.
     *
     * The first version of this moved focus to the heading unconditionally, which
     * is right for Settings, Engines, Regions and the turn list — screens whose
     * only focusable element is a Back button — and wrong for Search, whose whole
     * purpose is the field: it has `autoFocus`, and the app's own `/` and
     * letter-keyboard shortcuts focus it explicitly. Steering focus to a
     * visually hidden heading meant that arriving at Search by tapping "Where
     * to?" put the caret nowhere, and typing did nothing until the driver found
     * the field with a pointer.
     *
     * So the rule is "the heading is the fallback", not "the heading wins". A
     * screen that knows better takes focus during its own commit, and this does
     * not take it away.
     */
    if (mounted.current && document.activeElement === document.body) {
      focusQuietly(headingRef.current);
    }

    // `document.title` is read by assistive technology as the window name and is
    // what a switch user or a screen-reader user gets from a task switcher. It
    // was the static string "Canopy Nav" for the life of the process, so nine
    // screens were nine identical entries.
    document.title = `${SCREEN_NAMES[screen]} · Canopy Nav`;
  }, [screen]);

  /* ------------------------ layers and traffic ------------------------ */

  const [layer, setLayer] = useState<LayerId>('default');
  const [layersOpen, setLayersOpen] = useState(false);
  /**
   * Mirror of `layersOpen` for the keydown handler.
   *
   * The handler is registered once on mount with `[]` deps so it does not churn
   * a listener on every render, which means it cannot close over the state
   * value. A ref keeps it current without re-subscribing.
   */
  const layersOpenRef = useRef(false);
  useEffect(() => { layersOpenRef.current = layersOpen; }, [layersOpen]);
  // Same reason: the key handler is registered once, so it needs the current
  // screen to know whether a bare letter is a shortcut into search or a
  // keystroke for whatever is already focused there.
  const screenRef = useRef<Screen>('home');
  useEffect(() => { screenRef.current = screen; }, [screen]);
  /** Whether the app has painted once, so first-paint is not announced. */
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; }, []);
  const [traffic, setTraffic] = useState<TrafficVerdict>(NO_TRAFFIC);
  // The pair a traffic query re-asks about: a route's ends, captured when the
  // route was computed, since the driver has moved since then.
  const [routeEnds, setRouteEnds] = useState<{ from: LatLng; to: LatLng } | null>(null);
  // Bumped whenever a verdict is invalidated, so a probe that resolves late
  // cannot resurrect it.
  const trafficProbe = useRef(0);

  /**
   * Gates for the two long-running route requests.
   *
   * `resolveRoute` can be outstanding for twenty seconds, and both `doRoute` and
   * the reroute effect wrote `route`, `provenance` and `fitNonce` on completion
   * without checking whether their answer was still the one wanted. Two searches
   * in quick succession therefore raced: destination A's geometry could install
   * itself under destination B's label, and the first `finally` cleared the
   * spinner while the second request was still running.
   *
   * The reroute case is the sharper one, and it is why this is a gate rather than
   * a boolean. `resetReroute()` runs whenever navigation ends, so pressing Exit
   * mid-reroute *did* clear the state — and then the abandoned response arrived,
   * installed a route on the preview screen, and wrote
   * `finishReroute(..., ok: false)` onto the freshly-reset state, resurrecting
   * `status: 'failed'` and its banner for a trip that no longer existed.
   *
   * `useRef`, not `useState`: a gate is not rendered, and re-rendering the whole
   * navigation screen because a request started would be absurd.
   */
  const routeGate = useRef<RequestGate | null>(null);
  if (!routeGate.current) routeGate.current = new RequestGate('route');
  const rerouteGate = useRef<RequestGate | null>(null);
  if (!rerouteGate.current) rerouteGate.current = new RequestGate('reroute');

  /**
   * What the basemap is actually drawing, as opposed to what was asked for.
   *
   * A tile-host failure substituted the offline style and said nothing, so the
   * map kept working while the picture behind the route quietly changed source.
   * The app's rule is that nothing implies data it does not have, and the layers
   * panel is where someone asks what the map can show.
   */
  const [basemap, setBasemap] = useState<'tiles' | 'offline' | null>(null);
  const onBasemapChange = useCallback((source: 'tiles' | 'offline') => {
    setBasemap(source);
  }, []);

  // Abandoned work on unmount, so a route request outliving the app does not
  // install itself into a component that is gone.
  useEffect(() => () => {
    routeGate.current?.cancel();
    rerouteGate.current?.cancel();
  }, []);

  /** A new route invalidates the previous route's traffic verdict with it. */
  const resetTraffic = useCallback((ends: { from: LatLng; to: LatLng } | null) => {
    trafficProbe.current += 1;
    setTraffic(NO_TRAFFIC);
    setRouteEnds(ends);
    setLayer('default');
    setLayersOpen(false);
  }, []);

  /**
   * Ask the routing provider whether it has anything real to say about traffic.
   *
   * `routeWithTraffic` returns its own confidence verdict, so this never has to
   * guess: `none` (or no answer, no online provider, no signal) leaves the
   * traffic layer unavailable and its toggle disabled, rather than tinting the
   * route with congestion nobody reported.
   */
  const probeTraffic = useCallback(async () => {
    const r = route;
    if (!r) return;
    const seq = ++trafficProbe.current;

    if (!online) {
      setTraffic({ status: 'unavailable', secondsSaved: 0, reason: describeTraffic(null, false) });
      return;
    }
    if (r.engine !== 'valhalla') {
      setTraffic({
        status: 'unavailable',
        secondsSaved: 0,
        reason: 'This route came from the offline map, which carries no live traffic',
      });
      return;
    }
    const ends = routeEnds ?? { from: origin ?? location, to: destination?.pos ?? r.geometry[0] };
    // Traffic needs a real online engine. Use the one that actually served the
    // route rather than the top of the plan: the route's geometry came from
    // somewhere specific, and asking a different server about it would attribute
    // one engine's congestion to another's route.
    const serving = provenance?.used;
    const prov = serving ? PROVIDERS.find((p) => p.id === serving) : null;
    const target = serving === 'valhalla-custom' ? endpoint : prov?.endpoint ?? '';
    if (!prov?.online || !target) {
      setTraffic({
        status: 'unavailable',
        secondsSaved: 0,
        reason: 'Traffic needs an online routing provider; none is available',
      });
      return;
    }

    setTraffic({ status: 'probing', secondsSaved: 0, reason: 'Checking the routing provider for traffic data' });
    const res = await routeWithTraffic(ends.from, ends.to, {
      endpoint: target,
      units: valhallaUnits,
      headers: serving === 'valhalla-simplerouting' && apiKey
        ? { Authorization: `Bearer ${apiKey}` }
        : undefined,
      offline: false,
    });
    // An answer that lands after the verdict was invalidated describes a road
    // the driver is no longer on.
    if (seq !== trafficProbe.current) return;

    if (!res || res.confidence === 'none') {
      setTraffic({ status: 'unavailable', secondsSaved: 0, reason: describeTraffic(res, true) });
      return;
    }
    setTraffic({
      status: 'ready',
      confidence: res.confidence,
      secondsSaved: res.secondsSaved,
      note: res.note ?? describeTraffic(res, true),
      reason: '',
    });
  }, [route, routeEnds, online, provenance?.used, endpoint, apiKey, valhallaUnits, origin, location, destination]);

  /** The traffic overlay only ever exists when the provider proved data. */
  const trafficReady = traffic.status === 'ready';

  /**
   * True when the verdict is real but can no longer be refreshed.
   *
   * Losing signal does not retract what the provider already told us about this
   * route, so the overlay stays up — but it is labelled as last-known, because
   * traffic an hour ago is not traffic now.
   */
  const trafficStale = trafficReady && !online;

  /** Why there is no traffic overlay, in the driver's own words. */
  const trafficReason = useMemo(() => {
    if (!online) return describeTraffic(null, false);
    if (route && route.engine !== 'valhalla') {
      return 'This route came from the offline map, which carries no live traffic';
    }
    if (traffic.status === 'probing') return 'Checking the routing provider for traffic data';
    if (traffic.status === 'ready') return traffic.note ?? describeTraffic(null, true);
    if (traffic.status === 'unavailable') return traffic.reason || describeTraffic(null, true);
    return 'Live traffic has not been checked yet';
  }, [online, route, traffic]);

  /** The verdict as a driver should read it, including whether it is current. */
  const trafficDetail = useMemo(() => {
    if (traffic.status === 'probing') return 'Checking the routing provider…';
    if (!trafficReady) return trafficReason;
    const how = traffic.confidence === 'live' ? 'Live data' : 'Estimated data';
    // The provider's own saving, in its own units. The panel needs one line, so
    // it gets the number; the status line under the buttons keeps the sentence.
    const saved = traffic.secondsSaved >= 60
      ? `saves about ${Math.max(1, Math.round(traffic.secondsSaved / 60))} min`
      : traffic.note ?? 'a faster route was picked';
    const short = `${how} · ${saved}`;
    return trafficStale ? `${short} · no signal to refresh` : short;
  }, [traffic, trafficReady, trafficStale, trafficReason]);

  /** Layers we can genuinely offer, with the reason for anything missing. */
  const layers = useMemo<LayerOption[]>(() => [
    {
      id: 'default',
      label: 'Default',
      detail: basemap === 'offline' && online
        // `online` is the driver asking for tiles; `basemap` is what the map
        // actually got. They diverge when the tile host cannot be reached, and the
        // honest sentence names the difference rather than implying the basemap is
        // what was requested.
        ? `The map tiles could not be loaded, so this is your offline map instead`
        : online ? 'Online map tiles' : 'Your offline .osm map',
      available: true,
    },
    {
      id: 'traffic',
      label: 'Traffic',
      detail: trafficDetail,
      available: trafficReady,
    },
  ], [online, basemap, trafficDetail, trafficReady]);

  /** What is on the map right now, spelled out where the driver can read it. */
  const layerName = layer === 'traffic' ? 'Traffic' : 'Default';

  const trafficSpans = useMemo<TrafficOverlay[]>(
    () => (layer === 'traffic' && trafficReady && route ? congestionSpans(route) : []),
    [layer, trafficReady, route],
  );


  useEffect(() => watchConnectivity(setOnline), []);

  // Publish the structural design tokens as CSS custom properties, so
  // `styles.css` reads its app-bar and grid-cell dimensions from `theme.ts`
  // instead of repeating the literals.
  useEffect(() => {
    applyThemeTokens();
  }, []);

  // Losing traffic (signal dropped, provider changed) must not leave the map
  // claiming a layer it can no longer draw.
  useEffect(() => {
    if (layer === 'traffic' && !trafficReady) setLayer('default');
  }, [layer, trafficReady]);

  // Opening the layers panel is the driver asking what the map can show, which
  // is the moment worth spending a provider request on.
  useEffect(() => {
    if (!layersOpen || traffic.status !== 'idle') return;
    void probeTraffic();
  }, [layersOpen, traffic.status, probeTraffic]);

  // Leaving a screen drops any query in flight along with its verdict.
  useEffect(() => {
    if (screen === 'navigating') return;
    trafficProbe.current += 1;
    setTraffic(NO_TRAFFIC);
    setLayersOpen(false);
  }, [screen]);

  /* ----------------------- keyboard shortcuts ----------------------- */
  // A head unit may have a hardware keyboard or voice input, and Android Auto
  // convention is that typing anywhere jumps to search. Without this the search
  // field has to be tapped first, which is exactly the wrong thing to make a
  // driver do.
  //
  // Two rules govern the order, and both were learned from a browser audit:
  //
  //  - **Named keys are matched before the alnum catch-all.** `m` is mute. The
  //    catch-all matched it first, so the documented mute shortcut opened the
  //    search screen seeded with "m" and never reached its own branch.
  //  - **Escape means "go back one level", not "go home".** It unconditionally
  //    set the screen to `home`, so pressing it dismissed the layers sheet by
  //    destroying the navigation underneath it, and left the engines screen by
  //    discarding an API key mid-typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');

      // A modified key is not ours.
      //
      // The bare-letter shortcuts below `preventDefault()` unconditionally, so
      // `Ctrl+M` toggled *this app's* mute instead of the platform's, and
      // `Ctrl+S` / `Cmd+S` discarded whatever the driver had typed and dumped
      // them on the search screen seeded with "s". `Ctrl+F` did the same with an
      // "f".
      //
      // This is also WCAG 2.1 SC 2.1.4 (Character Key Shortcuts), which requires
      // a single-character shortcut to be disableable or remappable — and in
      // practice it breaks switch users, whose assistive technology drives
      // single letters and whose every modifier-less shortcut this handler
      // intercepted.
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // Holding a key down must not repeat the action. Auto-repeat on a held `m`
      // toggled mute several times a second, so the visible result depended on
      // how long the key was held.
      if (e.repeat) return;

      // Escape unwinds one level at a time. A sheet first (it is an overlay on
      // top of whatever opened it), then the screen stack, and home only when
      // there is nowhere further back to go.
      if (e.key === 'Escape') {
        e.preventDefault();
        if (typing) {
          // Escape inside a field is the platform's "dismiss" gesture. Taking it
          // as navigation threw away whatever the user had typed.
          el?.blur();
          return;
        }
        setTripMenuOpen(false);
        setLayersOpen(false);
        setReportOpen(false);
        if (tripMenuOpenRef.current || layersOpenRef.current || reportOpenRef.current) return;
        // The same `go`, so Escape gets the focus handling every other
        // transition has, rather than being the one path that loses it.
        const target = (() => {
          const s = screenRef.current;
          // Ending a trip is a decision with consequences, not a dismissal, so
          // Escape deliberately does nothing here. There is an explicit Exit
          // control for it, and the exit path asks.
          if (s === 'navigating') return null;
          if (s === 'search') setPlacePending(null);
          if (s === 'preview' && routingRef.current) {
            routeGate.current?.cancel();
            setRouting(false);
          }
          // Search-along-route (and its preview) is a level *within* the trip:
          // one level up is the trip, not the launcher. The static table cannot
          // say that, because it is a property of how the screen was opened
          // rather than of the screen.
          if ((s === 'search' || s === 'preview') && searchFromRef.current === 'nav') {
            return routeRef.current ? 'navigating' : 'home';
          }
          return BACK_FROM[s] ?? 'home';
        })();
        if (target) go(target);
        return;
      }

      // Typing guard first, and it is load-bearing rather than defensive.
      //
      // This branch used to sit *above* the guard with a comment defending it
      // ("works while typing too: muting is a thing a driver does mid-search").
      // It `preventDefault()`s unconditionally, so every `m` was swallowed
      // before it reached the field: the search box, the Simplerouting API
      // key and the custom Valhalla endpoint all silently refused the letter.
      // "Museum", "Memorial Dr" and `valhalla.mylab.net` are all untypable.
      // A driver cannot search for a place with an `m` in the name, which is a
      // total failure of the app's one primary input, introduced by a comment
      // arguing for the behaviour.
      if (typing) return;

      // Cycle audio mode (on -> alerts -> muted -> on). Bare `m` is only safe
      // once nothing is focused on a text field; above that point the guard
      // above has already returned.
      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        setAudioMode((m) => nextAudioMode(m));
        return;
      }

      if (e.key === '/') {
        // preventDefault stops Chrome's own quick-find from also consuming it,
        // and no seed character is set so "/" is not typed into the field.
        e.preventDefault();
        setPendingInitialQuery('');
        setSearchFrom('home');
        go('search');
        requestAnimationFrame(() => {
          document.querySelector<HTMLInputElement>('.inline-search input')?.focus();
        });
      } else if (e.key.length === 1 && /^[a-z0-9]$/i.test(e.key)) {
        // Only seed a query when this is a shortcut *into* search. On the
        // search screen itself a bare letter belongs to whatever is focused:
        // typing "coffee" then tapping a result row (which moves focus off the
        // field) and pressing `s` used to replace the whole query with `s`.
        if (screenRef.current === 'search') return;
        e.preventDefault();
        setSearchFrom('home');
        go('search');
        setPendingInitialQuery(e.key);
        requestAnimationFrame(() => {
          document.querySelector<HTMLInputElement>('.inline-search input')?.focus();
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // `go` has `[]` deps of its own, so it is referentially stable and listing it
    // documents the dependency without re-registering the listener.
  }, [go]);

  /* ------------------- restore cached regions on start ------------------- */
  // Parsing a province takes tens of seconds, so previously imported regions
  // are cached as parsed datasets. Rehydrate them so the app is usable
  // immediately rather than empty until the user re-imports.
  const [restoring, setRestoring] = useState(true);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const restored = await restoreRegions();
      if (cancelled || !restored.length) { if (!cancelled) setRestoring(false); return; }
      // Pick an active dataset: whichever cached region covers the driver best.
      const best = regionLib.bestFor(location) ?? restored[restored.length - 1];
      setDataset(best.dataset);
      setFocus({ center: [(best.bbox[0] + best.bbox[2]) / 2, (best.bbox[1] + best.bbox[3]) / 2], zoom: 13 });
      setFitNonce((n) => n + 1);
      setRestoring(false);
    })();
    return () => { cancelled = true; };
    // Intentionally runs once on mount; location is not yet known here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* -------------------------- OSM import -------------------------- */
  const installedIds = useRef(new Set<string>());
  useEffect(() => {
    const added = regions.filter((r) => !installedIds.current.has(r.id));
    installedIds.current = new Set(regions.map((r) => r.id));
    if (restoring) return;
    const next = added[added.length - 1] ?? (!regions.some((r) => r.dataset === dataset) ? regions[0] : undefined);
    if (next && next.dataset !== dataset) {
      setDataset(next.dataset);
      setFocus({ center: [(next.bbox[0]+next.bbox[2])/2,(next.bbox[1]+next.bbox[3])/2],zoom: 12 });
    } else if (!regions.length && dataset) setDataset(null);
  }, [regions,restoring,dataset]);

  /**
   * Parse an extract and hand back its dataset.
   *
   * Every import goes through the region library, whatever screen started it:
   * the library owns one worker per region, so the map/search screens keep
   * working against `dataset` while `regions` holds the full set.
   */
  const build = useCallback(async (file: File, id: string, name: string, code: string) => {
    setImportError(null);
    setImportWarn(null);
    const ds = await importRegionFile({
      id, name, code, file,
      onProgress: setProgress,
      onError: setImportError,
      onWarn: setImportWarn,
      /*
       * The import worked; only the *cache* did not. Reporting this is what the
       * callback exists for, and it was passed by nobody in the repo — so a
       * device that ran out of room silently lost the region on next launch
       * while the UI said "1 loaded". Quota is precisely the case the driver
       * needs to hear about, because it is the one they can act on.
       */
      onPersistError: (m) => setImportWarn(
        m
          ? `Imported, but it could not be saved for next time: ${m}. It will be gone when you close the app.`
          : null,
      ),
    });
    if (!ds) return null;
    setDataset(ds);
    setOrigin(null);
    setRoute(null);
    setDestination(null);
    setFocus({ center: [(ds.bbox[0] + ds.bbox[2]) / 2, (ds.bbox[1] + ds.bbox[3]) / 2], zoom: 13 });
    setFitNonce((n) => n + 1);
    return ds;
  }, []);

  const onFile = useCallback(async (file: File) => {
    if (/\.tar\.gz$/i.test(file.name)) {
      setImportError(null); setProgress({ stage: 'Verifying bundle', pct: 0 });
      try { const r = await (await import('./regions/bundle')).importBundle(file); setDataset(r.dataset); setFocus({ center: [(r.bbox[0]+r.bbox[2])/2,(r.bbox[1]+r.bbox[3])/2],zoom: 12 }); showToast(`${r.name} installed — Valhalla routing, real search and offline tiles.`); go('home'); }
      catch (e) { setImportError(describeError(e)); }
      finally { setProgress(null); }
      return;
    }
    // A routing pack is data for the offline Valhalla engine, not OSM to parse:
    // it never becomes a graph, so it must not be pushed through the parse
    // pipeline (or its memory guard). Same picker, different destination —
    // `RegionsScreen` routes the same way.
    if (/\.tar$/i.test(file.name ?? '')) {
      const info = await importPackFile({
        id: packRegionId(file),
        file,
        onError: setImportError,
        onPersistError: (m) => setImportWarn(
          m
            ? `Installed, but it could not be saved for next time: ${m}. It will be gone when you close the app.`
            : null,
        ),
      });
      if (info) {
        showToast(`Routing pack installed — ${info.tiles} tiles of offline Valhalla guidance.`);
        go('home');
      }
      return;
    }
    const ds = await build(file, localRegionId(file), localRegionName(file), 'local');
    if (ds) {
      // The map screen the driver lands on states the same fact in its status
      // row; the toast is the *arrival* — the import they started has finished
      // and what it produced, said once, without them having to read the row.
      const ways = ds.counts.routable;
      showToast(`Map imported — ${ways.toLocaleString()} routable way${ways === 1 ? '' : 's'} ready to route offline.`);
      go('home');
    }
  }, [build, go, showToast]);

  /* ---------------------------- routing --------------------------- */

  const doRoute = useCallback(async (dest: { pos: LatLng; label: string }) => {
    setDestination(dest);
    setRouteError(null);
    setRouting(true);
    setDegraded([]);
    setReports([]);
    const from = origin ?? location;
    const packBacked = regionLib.packsCover(from,dest.pos);
    const requestedPlan = planRoute(selection,{ endpoint,apiKey,packBacked });
    const t0 = Date.now();
    // Takes the gate before the first await, so a second search supersedes this
    // one from the moment it starts rather than from the moment it finishes.
    const gate = routeGate.current!;
    const { token, signal } = gate.begin();
    try {
      const outcome = await resolveRoute(
        {
          from,
          to: dest.pos,
          // `provider` is only the head of the plan; it is kept in the request so
          // the shape stays valid for callers that predate plans.
          provider: requestedPlan[0] ?? 'local',
          plan: requestedPlan,
          strict: !selection.allowFallback,
          units: valhallaUnits,
          avoid: [],
          avoidTolls: avoidances.avoidTolls,
          avoidHighways: avoidances.avoidHighways,
          avoidFerries: avoidances.avoidFerries,
        },
        regionLib.bestFor(from)?.dataset ?? dataset,
        { apiKey, endpoint, packBacked, packWarning: regionLib.packWarning(from,dest.pos) },
        signal,
        getLocalValhalla(),
      );
      // Throws `SupersededError` if a newer search has started, so none of the
      // writes below can happen for an answer nobody asked for any more.
      gate.assertLive(token);
      setRoute(outcome.route);
      setDegraded(outcome.degraded.map((d) => `${d.provider}: ${d.reason}`));
      setProvenance({
        used: outcome.used,
        fellBack: outcome.fellBack,
        attempts: outcome.attempts,
        totalMs: Date.now() - t0,
        when: Date.now(),
      });
      beginRouteProgress(outcome.route.geometry);
      resetTraffic({ from, to: dest.pos });
      go('preview');
      setFitNonce((n) => n + 1);
    } catch (e) {
      // An abandoned request reports nothing. Its error would otherwise land in
      // the red card above Start, blaming an engine for a route the app is no
      // longer trying to compute — and if a newer request is still running, its
      // `finally` is what clears the spinner, not this one.
      if (isSuperseded(e) || gate.isStale(token)) return;
      // Single-dataset routing can't span extracts. With several regions
      // downloaded the library merges them and routes across the seam.
      const rawOnly = !packBacked;
      const multi = selection.allowFallback && rawOnly && regions.length > 1 ? regionLib.route(from, dest.pos) : null;
      if (multi) {
        const next = localToRoute(multi.result, valhallaUnits);
        setRoute(next);
        setDegraded([`Region library: ${multi.regions.map((id) => regionLib.get(id)?.name ?? id).join(' → ')}`]);
        // This route came from the region library, not from any engine on the
        // plan, so it needs a trace of its own. Without this the status pill
        // would keep naming whichever engine last answered a *different* route.
        setProvenance({
          used: 'local',
          fellBack: true,
          attempts: [
            ...requestedPlan.map((engine) => ({
              engine,
              label: PROVIDERS.find((p) => p.id === engine)?.label ?? engine,
              online: PROVIDERS.find((p) => p.id === engine)?.online ?? false,
              outcome: 'failed' as const,
              reason: 'Could not route this pair alone',
              ms: null,
            })),
            {
              engine: 'local' as ProviderId,
              label: 'Region library',
              online: false,
              outcome: 'served' as const,
              reason: null,
              ms: Date.now() - t0,
            },
          ],
          totalMs: Date.now() - t0,
          when: Date.now(),
        });
        beginRouteProgress(next.geometry);
        resetTraffic({ from, to: dest.pos });
        go('preview');
        setFitNonce((n) => n + 1);
      } else {
        // A cross-region merge is synchronous, so the gate is re-checked rather
        // than assumed: the download it depends on may have started while the
        // provider chain was failing.
        gate.assertLive(token);
        setRoute(null);
        // `route()` is nullable for three unrelated reasons — no region covers
        // the pair, no path exists, or the merge did not fit in memory — and the
        // caller cannot tell them apart from the null. Only the third is
        // actionable, so it is the one the library records: telling a driver
        // "no route" when the truth is "this device cannot compute this route"
        // is how a reachable destination becomes an unreachable one.
        //
        // `(e as Error).message` was here, and it throws *inside the catch block*
        // when the rejection value is a string, a bare object, or null — which
        // `fetch` does produce. The throw escapes the catch, so the `finally`
        // never runs, `routing` stays `true` forever, the preview spins
        // indefinitely, and the only trace is one unhandled rejection that the
        // error boundary logs. `describeError` is the coercion already used in
        // `regions/store.ts` for exactly this reason.
        setRouteError(regionLib.lastRefusal ?? describeError(e));
        resetTraffic(null);
        go('preview');
        // Clear the trace: leaving the previous route's provenance on screen
        // would attribute a failure to whichever engine served the last success.
        setProvenance(null);
      }
    } finally {
      // Only the live request clears the spinner. Without this, the first of two
      // overlapping searches finished while the second was still running and the
      // UI showed "ready" over an unanswered request.
      if (!gate.isStale(token)) setRouting(false);
    }
  }, [dataset, origin, location, selection, valhallaUnits, apiKey, endpoint, avoidances, regions.length, resetTraffic, go]);

  /* ------------------------- guidance model ----------------------- */

  /**
   * How far along the route the car is, in metres, monotonic.
   *
   * Declared *before* the guidance memos on purpose. A `useMemo` callback runs
   * during render, so anything it closes over has to be initialised by then — a
   * ref declared further down is in its temporal dead zone and throws
   * "Cannot access before initialization", which the error boundary turns into a
   * recovery card. 747 unit tests did not see it, because none of them render
   * `App`; only the browser suite could, and it did.
   *
   * It is a ref rather than state because it is updated on every GPS fix (about
   * 1 Hz) and nothing else needs to re-render from it: the readouts derive from
   * `progressAlong`, which is state and already re-renders on the same fixes.
   * The policy lives in `nav/progress.ts` so the three properties it guarantees
   * are testable without React.
   */
  const routePos = useRef<RoutePosition>({ along: 0, remaining: 0, deviation: 0, onRoute: true });

  /**
   * Start progress over — for a new route, or when leaving navigation.
   *
   * Declared with the ref, above every memo, for the same reason: a helper a memo
   * closes over has to exist by the time render reaches it.
   *
   * The placement in metres has to be cleared *with* the fraction, not instead of
   * it. Metres measured along the previous route would immediately clamp the new
   * route's progress to wherever the old trip ended, and because the clamp is
   * monotonic that is unrecoverable for the rest of the drive: the new ETA would
   * open reading a distance belonging to a road the driver is not on, and would
   * never come down. Resetting the fraction alone would have reintroduced exactly
   * the bug this ref exists to remove.
   */
  const beginRouteProgress = (geometry: LatLng[]) => {
    setProgressAlong(0);
    routePos.current = startPosition(geometry);
  };

  /**
   * Re-place the monotonic position on the live location. `beginRouteProgress`
   * runs when the route is fetched (on the preview screen, where the
   * position-driven effect is inactive), so movement in preview never syncs
   * `along` and the first follow bearing can be a whole first leg behind the
   * car. Called on Go so entry is placed from the current fix, not the
   * fetch-time fix.
   */
  const resyncRoutePos = () => {
    if (!route) return;
    routePos.current = placeOnRoute(route.geometry, location, routePos.current, offRouteThreshold(fix.speed));
    setProgressAlong((prev) => Math.max(prev, routeProgress(route.geometry, vertexAt(route.geometry, routePos.current.along))));
  };

  /**
   * Turn-by-turn guidance from the engine's own maneuvers.
   *
   * This is a **read-only derivation** of `route`, `progressAlong` and `units`. It
   * resets nothing and owns no state.
   *
   * It used to carry a verbatim copy of `beginRouteProgress`'s comment — including
   * "the placement in metres has to be cleared *with* the fraction" — which reads, on
   * this memo, as an obligation it does not have. A reader who landed here could
   * conclude `guidance` owns the reset, add one, and reintroduce precisely the bug
   * the first copy warns about: metres measured along the previous route clamping the
   * new route's progress to where the old trip ended, unrecoverably, because the clamp
   * is monotonic. The obligation belongs to `beginRouteProgress`, above, and only
   * there.
   */
  const guidance = useMemo(() => {
    if (!route || route.engine === 'osm-local') return null;
    const geometry = route.geometry;
    if (geometry.length < 2) return null;
    const legs = route.maneuvers;
    const totalM = lineLength(geometry);

    // Which maneuver are we past?
    const travelled = geometry.slice(0, Math.max(2, Math.floor(progressAlong * (geometry.length - 1)) + 1));
    const remaining = geometry.slice(Math.max(0, travelled.length - 1));
    const remainingM = lineLength(remaining);

    let activeIdx = 0;
    for (let i = 0; i < legs.length; i++) {
      if (progressAlong >= legs[i].begin_shape_index / (geometry.length - 1)) activeIdx = i;
    }
    const active = legs[activeIdx];
    /*
     * The next turn, falling back to the *last* leg and only then to the active
     * one.
     *
     * This was `?? active`, and `active` is behind the driver. Valhalla's last
     * maneuver before the destination is not the destination maneuver — it is the
     * final turn onto the destination road — so on any route whose last leg is
     * real (a river crossing, a motorway, "continue for 30 km") `find` returns
     * `undefined`, `next` became a maneuver already taken, and:
     *
     *   - `Math.max(here, next.begin_shape_index)` collapsed to `here`, so `leg`
     *     was a single point and `distToNext` was **0**;
     *   - which made `imminent` true, dimming the instruction as if a turn were
     *     40 m away; and
     *   - which made the voice effect say "In 0 m, turn left onto <a road already
     *     turned onto>", assertively, for the whole final leg.
     *
     * A live region fix for arrival (§10 of the audit) addressed the announcement
     * but left this. Falling back to the last leg measures to the destination
     * vertex, which is the honest answer: there are no more turns, there is the
     * rest of the drive.
     */
    const next = legs.slice(activeIdx + 1).find((m) => m.type !== 4)
      ?? legs[legs.length - 1]
      ?? active;

    /**
     * Distance from where the driver is to the point the next turn happens.
     *
     * This has to be measured along the road, because the alternative is wrong in
     * a way that is hard to spot: a shape-index *ratio* between two maneuvers
     * carries no distance information, so scaling `remainingM` by it produces a
     * number that shrinks with the remaining trip rather than with the length of
     * the next leg. On a 20-minute route that rendered "10 min" as the distance
     * to a turn two streets away, and the imminent-turn dimming (below 40 m)
     * never fired at all.
     */
    const distToNext = (() => {
      // `remaining` begins at the last point already driven, which is where the
      // driver effectively is.
      const here = travelled.length - 1;
      // Clamped to the geometry's end: a maneuver index from a malformed response
      // would otherwise silently measure from a point that does not exist.
      const turn = Math.min(
        Math.max(here, next.begin_shape_index),
        Math.max(here, geometry.length - 1),
      );
      return lineLength(geometry.slice(here, turn + 1));
    })();

    const steps: LegStep[] = legs.map((m) => ({
      icon: maneuverIcon(m.type),
      major: isMajorManeuver(m.type),
      title: m.instruction,
      distanceLabel: formatDistance(
        lineLength(geometry.slice(m.begin_shape_index, m.end_shape_index + 1)), units),
      distanceMeters: lineLength(geometry.slice(m.begin_shape_index, m.end_shape_index + 1)),
      shapeIndex: m.begin_shape_index,
      shield: shieldOf(m),
      exitTo: exitToOf(m),
      verbalInstruction: spokenInstructionOf(m),
      roundaboutExits: m.roundabout_exit_count,
    }));

    return { active, next, distToNext, remainingM, totalM, steps, travelled };
  }, [route, progressAlong, units]);

  /* --------------------- local-engine guidance -------------------- */

  const localGuidance = useMemo(() => {
    if (!route || route.engine !== 'osm-local' || !dataset) return null;
    const geometry = route.geometry;
    if (geometry.length < 2) return null;
    const idx = Math.floor(progressAlong * (geometry.length - 1));
    const snap = snapToPolyline(location, geometry);
    const totalM = lineLength(geometry);
    /**
     * Where the car is, from the *monotonic* placement rather than a fresh
     * projection of this fix.
     *
     * This used to be `snappedIndex(location, geometry, snap.index)` — the
     * closest segment of the whole line to the current fix, with no memory of
     * where the car already was. That is the single change behind the ETA bar
     * flipping between `0 m` and `670 m` on a 36 m move, and behind it reading
     * `0 m` while the driver was 900 m off course: on a route that runs beside
     * itself the nearest point can be *behind* the car, and a fix too far off
     * the line to place the driver snapped to wherever on the line it happened
     * to land — sometimes the end. `routePos` is only ever advanced by fixes
     * inside the off-route threshold, and never moves backwards; see
     * `nav/progress.ts`, whose properties are asserted in `test/progress.spec.ts`.
     */
    const pos = routePos.current;
    const here = vertexAt(geometry, pos.along);
    const remainingM = pos.remaining;

    /**
     * Derive turn instructions from bearing change at each vertex.
     *
     * The offline engine produces no maneuvers, so this is what the maneuver
     * banner has to work from. It previously computed the steps and then only
     * ever used them on the Steps screen: the banner itself showed a literal
     * "0 m" and "Continue" for the whole trip, because it read `guidance` (null
     * for `osm-local`) and touched `localGuidance` only for the remaining
     * distance. Since the offline engine is the *default*, that made the largest
     * number on the navigation screen meaningless for most users.
     */
    /**
     * Whether the inference could run at all.
     *
     * The loop below samples every 8th vertex and needs 8 either side, so a route
     * with fewer than 17 points has no window to look at — it produces zero steps
     * for a reason that has nothing to do with turns. That is the case §3.19 calls
     * "unreachable on the fixture": the offline engine returns a 2-3 point geometry
     * for a short route, so the honest empty state is correct but for the wrong
     * stated reason, and the driver is told their *engine* cannot help them when
     * what actually happened is that this particular route is too short to read.
     *
     * Reported rather than guessed at, so the Steps screen can say which of the two
     * it is.
     */
    /**
     * The inference itself, and the trace of how it decided.
     *
     * Moved into `src/nav/guidance.ts` unchanged — same window, same thresholds, same
     * order — with one addition: it returns every window it looked at, including the ones
     * that produced nothing. §7 gap 6 says this misses three of seven real maneuvers, and
     * the misses left no record at all, so "the turn was wrong" was an argument rather than
     * a diff. `guidance.trace` is now the diff, and the panel shows it.
     *
     * `tooSparseToInfer` is read from the module rather than recomputed here, so the
     * threshold has one definition.
     */
    const inferred = inferSteps(geometry, { units });
    const tooSparseToInfer = inferred.tooSparse;
    const steps = inferred.steps;

    // The next turn ahead of the driver, and how far along the line to it.
    const nextIdx = steps.findIndex((s) => s.shapeIndex > here);
    const nextStep = nextIdx === -1 ? null : steps[nextIdx];
    const distToNext = nextStep
      ? lineLength(geometry.slice(here, nextStep.shapeIndex + 1))
      : 0;

    return {
      snap, remainingM, totalM, steps, idx,
      nextStep, distToNext,
      tooSparseToInfer,
      // The dimmed "already driven" portion is derived from the same
      // placement as the ETA, so the drawn line and the number can no longer
      // disagree about where the car is.
      travelled: geometry.slice(0, here + 1),
      // The trace travels with the guidance so the panel can render it without re-running
      // the inference, and so what it shows is exactly what the banner acted on.
      guidance: inferred,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, dataset, progressAlong, location]);

  /* -------------------- position-driven progress -------------------- */

  const navActive = screen === 'navigating' && route !== null;

  /**
   * Where the follow camera points, re-read on every fix.
   *
   * `center` is the car — the GPS fix, not the snapped route point: when the
   * driver takes a detour the camera follows the car, because that is what
   * "following" means. The lower-third placement is `MapView`'s `centerOffset`,
   * not a shifted centre, so the tilt does not skew the horizon.
   *
   * `bearing` is the road's heading at the car's along-route position, read
   * across a ±45 m window (`headingAlong`) so a junction turns the camera the
   * way the road turns over a couple of fixes instead of snapping it at the
   * vertex. The along value is a fresh `snapAlong` projection of *this* fix,
   * not `routePos.current.along`: the monotonic placement (correct for ETA
   * honesty) freezes when a fix exceeds `offRouteThreshold`, and reading a
   * ref mutated in an effect after render lags one fix behind. The camera is
   * allowed to be non-monotonic and to survive off-route fixes, so it uses
   * its own fresh projection. `along` is also handed to `MapView` so the
   * look-ahead can aim *along the polyline* rather than along a straight
   * bearing from the car.
   *
   * `speed` is the fix's own ground speed, and it is what the auto zoom is
   * derived from: `map/followZoom.ts` turns it into how far ahead of the car
   * the camera should be *looking*, so the framing follows the drive — a city
   * block up close, a motorway from further back — without this file (or any
   * road classification) deciding which is which. Passed raw and unsmoothed:
   * smoothing needs the fix stream's clock, which is the policy's business.
   */
  const followCam = useMemo(() => {
    if (!navActive || !follow || !route || route.geometry.length < 2) return null;
    const cameraAlong = snapAlong(location, route.geometry).along;
    return {
      center: location,
      bearing: headingAlong(route.geometry, cameraAlong),
      // 55° is the navigation tilt: enough that the map reads as "the road
      // ahead" rather than "a diagram", shallow enough that the horizon stays
      // well inside the banner-free part of the viewport at 412px tall. Google's
      // own navigation camera sits in this range.
      pitch: 55,
      speed: fix.speed,
      route: route.geometry,
      along: cameraAlong,
    };
  }, [navActive, follow, route, location, fix.speed]);

  /**
   * Advance "already driven" from where the car actually is.
   *
   * A timer can only guess at this; the GPS knows. Each fix is projected onto
   * the route (`snapToPolyline`) and turned into a fraction of the way along it
   * (`progressAlong`), so the dimmed part of the line tracks the driver instead
   * of the clock. Two guards keep that honest:
   *
   *  - a projection that lands further from the line than `offRouteThreshold`
   *    allows is ignored, because past that point "closest point on the route" is
   *    a guess. That is also what rejects the simulated fallback position, which
   *    sits thousands of kilometres from any route;
   *  - progress never moves backwards, because you cannot un-drive a road, and
   *    GPS jitter would otherwise flicker the grey line.
   */
  const positionDrives = useRef(false);
  const rerouteState = useRef<RerouteState>(createRerouteState());
  const [rerouteNotice, setRerouteNotice] = useState<string | null>(null);

  /**
   * Feed each fix to the reroute policy.
   *
   * The policy is a pure function (`observeFix`), so all the judgement about
   * when *not* to act lives in `nav/reroute.ts` where it can be tested. This
   * effect only supplies the fix and does what the policy asks.
   *
   * The critical property is what happens on a trigger: `route` is deliberately
   * not cleared. The old line and its guidance stay on screen for the whole
   * request, so a driver who is lost is never also left without directions. A
   * failed attempt restores nothing because nothing was removed.
   */
  useEffect(() => {
    if (!navActive || !route) {
      rerouteState.current = resetReroute();
      setRerouteNotice(null);
      // Ending the trip abandons any reroute in flight. The state reset above was
      // already doing half of this — clearing `busy`, the tracker and the baseline
      // — and leaving the request running meant its answer landed on a screen with
      // no trip: a route installed on the preview, and `finishReroute` writing
      // `status: 'failed'` and its banner over the reset.
      rerouteGate.current?.cancel();
      return;
    }
    const geometry = route.geometry;
    // A stale position is not evidence of a deviation. `watchPosition` keeps its
    // last value when signal drops, so without this a frozen fix re-confirms
    // after every settle window and the app requests a new route every 30 s for
    // as long as the driver is stuck. The reroute guard also checks progress
    // (see `madeProgress`); this is the cheaper, earlier signal.
    const { state, trigger, origin } = fixStale
      ? { state: rerouteState.current, trigger: false, origin: null }
      : observeFix(
          rerouteState.current,
          geometry,
          location,
          fix.speed,
          Date.now(),
        );
    rerouteState.current = state;
    setRerouteNotice(rerouteBanner(state, geometry, units));

    if (!trigger || !origin || !destination) return;
    rerouteState.current = beginReroute(state);
    setRerouteNotice('Off route — finding a new way');

    // Taken here, before the request, for the same reason as in `doRoute`: this is
    // where the previous reroute stops mattering.
    const gate = rerouteGate.current!;
    const { token, signal } = gate.begin();
    const trip = destination;

    void (async () => {
      let ok = false;
      let reason: string | undefined;
      try {
        const packBacked = regionLib.packsCover(origin,trip.pos);
        const requestedPlan = planRoute(selection,{ endpoint,apiKey,packBacked });
        const outcome = await resolveRoute(
          {
            from: origin,
            to: trip.pos,
            provider: requestedPlan[0] ?? 'local',
            plan: requestedPlan,
            strict: !selection.allowFallback,
            units: valhallaUnits,
            avoid: [],
            avoidTolls: avoidances.avoidTolls,
            avoidHighways: avoidances.avoidHighways,
            avoidFerries: avoidances.avoidFerries,
          },
          regionLib.bestFor(origin)?.dataset ?? dataset,
          { apiKey, endpoint, packBacked, packWarning: regionLib.packWarning(origin,trip.pos) },
          signal,
          getLocalValhalla(),
        );
        // The trip can end while this is in flight — Exit, or a new destination.
        // Without this the abandoned response installs a route on whatever screen
        // the driver is now looking at.
        gate.assertLive(token);
        ok = true;
        // Only now is the old route replaced, and it is replaced wholesale so
        // guidance, steps and ETA all come from the engine that answered.
        setRoute(outcome.route);
        setProvenance({
          used: outcome.used,
          fellBack: outcome.fellBack,
          attempts: outcome.attempts,
          totalMs: 0,
          when: Date.now(),
        });
        beginRouteProgress(outcome.route.geometry);
        resetTraffic({ from: origin, to: trip.pos });
        // No camera move here, deliberately. This used to bump `fitNonce`, which
        // framed the whole new route mid-drive — yanking the view out from under
        // a driver who had panned or zoomed anywhere, on a timer they never set.
        // While following, the camera picks the new heading up on the next fix;
        // while not, the driver's view is theirs and the banner says the route
        // changed. Overview remains one tap away.
      } catch (e) {
        // Abandoned work says nothing. Reported, it would be a failure for a trip
        // that no longer exists — and `finishReroute(ok: false)` on freshly-reset
        // state resurrects `status: 'failed'` and its banner on a screen with no
        // trip, which is the specific defect the gate closes.
        if (isSuperseded(e) || gate.isStale(token)) return;
        // `describeError`, not `(e as Error).message`: a rejection value that is
        // not an `Error` makes that expression `undefined` — or a `TypeError`
        // thrown from inside the catch block, which skips the cleanup below.
        reason = e instanceof NoRouteError ? e.message : describeError(e);
      } finally {
        // Only the live attempt settles the policy. `resetReroute()` has already
        // run if the trip ended, and writing `finishReroute` over that state would
        // resurrect it.
        //
        // Guarded by an `if` rather than an early `return`, because a `return`
        // inside `finally` discards any exception still in flight — which would
        // swallow a genuine routing failure from the request being abandoned.
        if (!gate.isStale(token)) {
          rerouteState.current = finishReroute(
            // `fix` is the raw position, and it is the baseline the stale-position
            // guard compares against — a projection would be clamped to the
            // route's extent and read as motionless for a driver hundreds of
            // metres away.
            rerouteState.current, ok, Date.now(), reason, origin, location,
          );
          setRerouteNotice(
            rerouteBanner(rerouteState.current, geometry, units),
          );
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navActive, route, location]);

  useEffect(() => {
    if (!navActive || !route) return;
    const geometry = route.geometry;
    if (geometry.length < 2) {
      positionDrives.current = false;
      return;
    }
    const snap = snapToPolyline(location, geometry);
    if (snap.dist > offRouteThreshold(fix.speed)) {
      positionDrives.current = false;
      return;
    }
    positionDrives.current = true;
    /**
     * Advance the placement, then progress from *it*.
     *
     * Progress used to be clamped independently of the ETA, so the two could
     * disagree: progress was monotonic but the remaining distance was not,
     * because the ETA re-projected each fix from scratch. Deriving progress from
     * the same monotonic placement is what makes the drawn line, the distance to
     * the next turn and the remaining distance agree with each other.
     */
    routePos.current = placeOnRoute(geometry, location, routePos.current, offRouteThreshold(fix.speed));
    setProgressAlong((prev) => Math.max(prev, routeProgress(geometry, vertexAt(geometry, routePos.current.along))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navActive, route, location]);

  /**
   * Fallback tick, for when there is no usable position.
   *
   * It stays off while a fix is placing the car on the route: a car waiting at a
   * junction must not watch its route crawl forward, and a moving one is already
   * being tracked from its own position.
   */
  useEffect(() => {
    if (!navActive || !route) return;
    const id = setInterval(() => {
      if (positionDrives.current) return;
      setProgressAlong((p) => {
        // Advance in proportion to route duration, so a 5-minute and a
        // 2-hour trip both animate at a believable pace.
        const total = route.summary.time || 1;
        const next = p + 1 / total;
        return next >= 1 ? 0 : next;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [navActive, route]);

  /* ----------------------------- render --------------------------- */

  /**
 * One banner, most urgent first.
 *
 * A reroute notice outranks a stale degradation note: if the driver has just
 * gone off-route, why the last request mentioned a missing API key is history.
 *
 * `degraded` used to be folded into this same string as `routeError`, so a
 * *successful* fallback route rendered an engine warning inside the red error
 * card — on the preview screen, directly above the Start button, which is the
 * worst possible place to imply a trip is not viable when it very much is. A
 * fallback is the *expected* path here: the offline engine is the default and
 * Valhalla is the fallback, so this fired on most routes. It is now its own
 * value and takes its own tone at each consumer.
 */
const banner = rerouteNotice ?? routeError ?? null;

  /**
   * Where each turn happens, as map points.
   *
   * Memoised on the route, and filtered to finite, in-range coordinates.
   *
   * Two defects in one expression that used to be inline in the JSX:
   *
   *   - it was a fresh array on every render, and `MapView`'s overlay effect
   *     lists it as a dependency, so App's 1 Hz re-render re-ran `applyOverlays`
   *     every second — which, with a dataset loaded, meant re-serialising the
   *     entire provincial road network to GeoJSON once a second.
   *   - `route.geometry[Math.min(m.begin_shape_index, geometry.length - 1)]` is
   *     `undefined` when `begin_shape_index` is absent or non-numeric (NaN), or
   *     when the geometry is empty (`-1`), and an undefined coordinate became
   *     `{ type: 'Point', coordinates: undefined }` handed to `setData`. A
   *     malformed response from an engine produced an invalid FeatureCollection
   *     on every render instead of no markers.
   */
  const maneuverPoints = useMemo<LatLng[]>(() => {
    if (route?.engine !== 'valhalla' || route.geometry.length === 0) return [];
    const out: LatLng[] = [];
    for (const m of route.maneuvers) {
      const i = m.begin_shape_index;
      if (!Number.isFinite(i)) continue;
      const pt = route.geometry[Math.min(Math.max(0, i), route.geometry.length - 1)];
      if (pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) out.push(pt);
    }
    return out;
  }, [route]);

  return (
    /*
      Landmarks.

      The document had no `main` and no headings at all, so a screen-reader user
      navigating by landmark or by heading found nothing on any of the nine
      screens. `aria-label` on the main region names the current screen, which
      makes "jump to main" tell you where you are as well as getting you there.
    */
    <main
      className="app"
      /*
        `data-nav` while the navigation rail is on screen.

        The map's attribution credit has to clear that rail — it is legal text
        and the rail would otherwise draw over it — and CSS cannot see whether
        `.nav-bottom` exists without `:has()`. The app can, so it says so. When
        the attribute is absent the credit sits at the viewport corner as usual,
        where `--attrib-h` is the clearance every pinned card already reserves.
      */
      data-nav={navActive ? 'on' : undefined}
      aria-label={`Canopy Nav — ${SCREEN_NAMES[screen]}`}
    >
      {/*
        "You have arrived on <screen>", mounted once for the life of the app.

        ## Why it lives here and not in each screen

        A live region has to exist *before* the text inside it changes. NVDA,
        JAWS and TalkBack all commonly discard content that is inserted into a
        live region in the same commit that creates the region — which is exactly
        what per-screen regions do, since each screen's component mounts together
        with its first message. The navigation announcements in particular were
        created *with* "In 240 m, turn right" already inside, so the first
        instruction of the trip — the one the driver needed to hear to leave the
        parking lot — was never announced at all. It only started working from the
        second maneuver, when the text changed.

        Mounted once, above every screen, only the text changes. That is the model
        the specification describes, and it is the only arrangement that works.

        `aria-atomic` so a screen name with a count in it is read whole.
      */}
      <div
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {mounted.current ? `Now on ${SCREEN_NAMES[screen]}` : ''}
      </div>

      <Suspense fallback={null}>
      <MapView
        dataset={dataset}
        useTiles={online}
        route={route?.geometry ?? null}
        travelled={guidance?.travelled ?? localGuidance?.travelled ?? null}
        traffic={trafficSpans}
        origin={origin ?? location}
        destination={destination?.pos ?? null}
        location={location}
        locationAccuracy={fix?.accuracy ?? null}
        maneuverPoints={maneuverPoints}
        reportPoints={reportPoints}
        viewCmd={mapCmd}
        onBearing={setMapBearing}
        onCenter={setMapCenter}
        onUserCamera={() => setFollow(false)}
        follow={followCam}
        focus={focus}
        fitNonce={fitNonce}
        onBasemapChange={onBasemapChange}
      />
      </Suspense>

      {/*
        The toast: one message, one place, mounted for the life of the app.

        Above the screens rather than inside any of them for the same reason the
        screen-name live region is: a region created with its text is dropped,
        and a toast that appears on a screen change would arrive with the screen.
      */}
      <div className="toast-slot" role="status" aria-live="polite" aria-atomic="true">
        {toast ? <div className="toast">{toast}</div> : null}
      </div>

      {screen === 'navigating' && route && (
        <NavOverlay
          headingRef={headingRef}
          route={route}
          guidance={guidance}
          localGuidance={localGuidance}
          rerouteNotice={rerouteNotice}
          location={location}
          speedMps={fix.speed}
          progressAlong={progressAlong}
          units={units}
          audioMode={audioMode}
          online={online}
          degraded={degraded.length > 0}
          locationMode={locationMode}
          layer={layer}
          layerName={layerName}
          layers={layers}
          layersOpen={layersOpen}
          traffic={traffic}
          trafficOn={layer === 'traffic'}
          trafficReady={trafficReady}
          trafficStale={trafficStale}
          onCycleAudio={() => setAudioMode((m) => nextAudioMode(m))}
          onExit={() => {
            // End of trip: the tilt and the forward view were the trip's. The
            // map is left where the driver last had it — `flat` changes only
            // the angle — because "exit" is not "go to overview".
            setFollow(false);
            sendMapCmd('flat');
            go('home');
            beginRouteProgress(route.geometry);
          }}
          onOverview={() => {
            // Overview and following are opposite answers to "whose camera is
            // this", so overview gives the driver the camera first and then
            // frames the route. Without the first step the follow target would
            // fight the fit on the next fix — the old bug, one button later.
            setFollow(false);
            setFitNonce((n) => n + 1);
          }}
          onRecenter={() => setFollow(true)}
          onSteps={() => go('steps')}
          onZoom={(dir) => sendMapCmd(dir === 'in' ? 'zoom-in' : 'zoom-out')}
          onNorth={() => {
            // Facing north is the driver's choice of angle, so it ends
            // following: otherwise the next fix would swing the camera back
            // around and the compass would appear broken.
            setFollow(false);
            sendMapCmd('north');
          }}
          bearing={mapBearing}
          following={follow}
          onSearch={() => {
            // Search-along-route: one level down *from the trip*, so Back and
            // Escape return to it rather than to the launcher.
            setSearchFrom('nav');
            setPendingInitialQuery('');
            go('search');
            requestAnimationFrame(() => {
              document.querySelector<HTMLInputElement>('.inline-search input')?.focus();
            });
          }}
          reportOpen={reportOpen}
          onToggleReport={() => {
            // One sheet at a time: a modal report sheet under a modal trip menu
            // is two dialogs fighting over focus, and neither Escape nor a tap
            // says which one closed.
            setTripMenuOpen(false);
            setReportOpen((o) => !o);
          }}
          reports={reports.length}
          onReport={(kind) => {
            setReports((r) => [...r, { pos: location, kind }]);
            setReportOpen(false);
            showToast(`Reported ${kind.toLowerCase()} at your position.`);
          }}
          tripMenuOpen={tripMenuOpen}
          onToggleTripMenu={() => {
            setReportOpen(false);
            setLayersOpen(false);
            setTripMenuOpen((o) => !o);
          }}
          onToggleLayers={() => {
            setTripMenuOpen(false);
            setLayersOpen((o) => !o);
          }}
          onPickLayer={(id) => {
            setLayer(id);
            setLayersOpen(false);
          }}
          onCloseLayers={() => setLayersOpen(false)}
          onCheckTraffic={() => { void probeTraffic(); }}
        />
      )}

      {screen === 'preview' && (
        <PreviewCard
          route={route}
          destination={destination}
          units={units}
          routing={routing}
          error={banner}
          degraded={degraded[0] ?? null}
          headingRef={headingRef}
          places={places}
          onSetPlace={(slot) => {
            if (!destination) return;
            savePlace(slot, { pos: destination.pos, label: destination.label });
            const msg = `Saved "${destination.label}" as ${slot === 'home' ? 'Home' : 'Work'}.`;
            setImportWarn(msg);
            showToast(msg);
          }}
          onGo={() => {
            // A trip begins with the camera on the driver's side.
            resyncRoutePos();
            setFollow(true);
            go('navigating');
          }}
          onBack={() => {
            if (routing) {
              routeGate.current?.cancel();
              setRouting(false);
            }
            go(searchFrom === 'nav' && route ? 'navigating' : 'home');
          }}
          onProvider={() => go('settings')}
        />
      )}

      {screen === 'home' && (
        <HomeScreen
          restoring={restoring}
          dataset={dataset}
          regionCount={regions.length}
          online={online}
          provenance={provenance}
          locationMode={locationMode}
          locationError={locationError}
          progress={progress}
          error={importError}
          warn={importWarn}
          degraded={degraded[0] ?? null}
          onDismissError={() => setImportError(null)}
          onDismissWarn={() => setImportWarn(null)}
          route={route}
          onImport={() => go('import')}
          onImportFile={onFile}
          onRegions={() => go('regions')}
          onSearch={() => { setSearchFrom('home'); go('search'); }}
          onContinue={() => {
            if (!route) return;
            resyncRoutePos();
            setFollow(true);
            go('navigating');
          }}
          onSettings={() => go('settings')}
          onRoute={(pos, label) => doRoute({ pos, label })}
          places={places}
          headingRef={headingRef}
          onPickPlace={(slot) => {
            // Tapping an unset tile opens search with the slot named, so the
            // driver knows what picking a result is *for*.
            setPlacePending(slot);
            setPendingInitialQuery('');
            setSearchFrom('home');
            go('search');
            requestAnimationFrame(() => {
              document.querySelector<HTMLInputElement>('.inline-search input')?.focus();
            });
          }}
          onSetPlace={(slot) => {
            if (!destination) return;
            savePlace(slot, { pos: destination.pos, label: destination.label });
            const msg = `Saved "${destination.label}" as ${slot === 'home' ? 'Home' : 'Work'}.`;
            setImportWarn(msg);
            showToast(msg);
          }}
          onClear={() => { setRoute(null); setDestination(null); setOrigin(null); setReports([]); resetTraffic(null); }}
          destination={destination}
          units={units}
        />
      )}

      {screen === 'search' && (
        <SearchScreen
          dataset={dataset}
          regions={regions}
          online={online}
          location={location}
          units={units}
          places={places}
          recents={recents}
          onClearRecents={onClearRecents}
          onClearPlace={(slot) => {
            savePlace(slot, null);
            showToast(`Cleared ${slot === 'home' ? 'Home' : 'Work'}.`);
          }}
          mapCenter={mapCenter}
          initialQuery={pendingInitialQuery}
          headingRef={headingRef}
          onInitialQueryConsumed={() => setPendingInitialQuery('')}
          pickHint={placePending ? `Saved as ${placePending === 'home' ? 'Home' : 'Work'} once you pick a destination` : null}
          onPick={(pos, label) => {
            // Choosing a destination while a slot is pending saves it, so the
            // unset tile becomes set in the one flow a driver already knows.
            if (placePending) {
              const slotName = placePending === 'home' ? 'Home' : 'Work';
              savePlace(placePending, { pos, label });
              const msg = `Saved "${label}" as ${slotName}.`;
              setImportWarn(msg);
              showToast(msg);
              go(searchFrom === 'nav' && route ? 'navigating' : 'home');
              return;
            }
            recordRecent(pos, label);
            // Transition straight to preview so the routing progress bar is
            // visible immediately instead of flashing home/navigating.
            go('preview');
            doRoute({ pos, label });
          }}
          onBack={() => { setPlacePending(null); go(searchFrom === 'nav' && route ? 'navigating' : 'home'); }}
        />
      )}

      {screen === 'steps' && (
        <StepsScreen
          steps={guidance?.steps ?? localGuidance?.steps ?? []}
          headingRef={headingRef}
          onBack={() => go('navigating')}
          inferred={!guidance && !!localGuidance}
          engineLabel={provenance ? describeProvenance(provenance.used, provenance.fellBack) : null}
          destination={destination}
          tooSparseToInfer={!guidance && !!localGuidance?.tooSparseToInfer}
        />
      )}

      {screen === 'settings' && (
        <SettingsScreen
          selection={selection}
          setSelection={setSelection}
          online={online}
          dataset={dataset}
          regionCount={regions.length}
          apiKey={apiKey}
          setApiKey={setApiKey}
          endpoint={endpoint}
          setEndpoint={setEndpoint}
          units={units}
          setUnits={setUnits}
          avoidances={avoidances}
          setAvoidances={setAvoidances}
          provenance={provenance}
          storageNotice={settingsNotice}
          headingRef={headingRef}
          simAppFix={fix}
          guidanceTrace={localGuidance?.guidance.trace}
          simRoute={route?.geometry ?? null}
          onBack={() => go('home')}
          onImport={() => go('import')}
          onRegions={() => go('regions')}
          onEngines={() => go('engines')}
        />
      )}

      {screen === 'engines' && (
        <EnginesScreen
          selection={selection}
          setSelection={setSelection}
          online={online}
          hasMap={regions.some((r) => !!r.dataset.graph && !r.pack)}
          hasPacks={regionLib.packedIds.length > 0}
          apiKey={apiKey}
          setApiKey={setApiKey}
          endpoint={endpoint}
          setEndpoint={setEndpoint}
          provenance={provenance}
          storageNotice={settingsNotice}
          headingRef={headingRef}
          onBack={() => go('settings')}
        />
      )}

      {screen === 'import' && (
        <ImportScreen
          progress={progress}
          error={importError}
          warn={importWarn}
          headingRef={headingRef}
          onDismissError={() => setImportError(null)}
          onDismissWarn={() => setImportWarn(null)}
          onFile={onFile}
          onInstalled={(r) => {
            // A pack installed through the pack flow lands exactly where the
            // bundle-by-file path lands (see `onFile` above): focused on it,
            // announced once, home.
            setDataset(r.dataset);
            setFocus({ center: [(r.bbox[0] + r.bbox[2]) / 2, (r.bbox[1] + r.bbox[3]) / 2], zoom: 12 });
            showToast(`${r.name} installed — Valhalla routing, real search and offline tiles.`);
            go('home');
          }}
          onBack={() => go('home')}
        />
      )}

      {screen === 'regions' && (
        <Suspense fallback={null}>
        <RegionsScreen
          units={units}
          location={location}
          onBack={() => go('home')}
          onActivated={() => { setImportError(null); setProgress(null); }}
          onMapFocus={(center, zoom) => setFocus({ center, zoom })}
          onPreviewPackRoute={(next,to,label) => {
            setDestination({ pos: to,label }); setRoute(next); setRouteError(null); setDegraded([]);
            setProvenance({ used: 'local-valhalla', fellBack: false, attempts: [{ engine: 'local-valhalla', label: 'Offline Valhalla pack union', online: false, outcome: 'served', reason: null, ms: null }], totalMs: 0,when: Date.now() });
            beginRouteProgress(next.geometry); resetTraffic({ from: location,to }); go('preview'); setFitNonce((n) => n+1);
          }}
          onPreviewRoute={(result, to, label, via) => {
            setDestination({ pos: to, label });
            const next = localToRoute(result, valhallaUnits);
            setRoute(next);
            setRouteError(null);
            setReports([]);
            setDegraded([`Region library: ${via.map((id) => regionLib.get(id)?.name ?? id).join(' → ')}`]);
            setProvenance({
              used: 'local',
              fellBack: false,
              attempts: [{
                engine: 'local',
                label: 'Region library',
                online: false,
                outcome: 'served',
                reason: null,
                ms: null,
              }],
              totalMs: 0,
              when: Date.now(),
            });
            beginRouteProgress(next.geometry);
            resetTraffic({ from: location, to });
            go('preview');
            setFitNonce((n) => n + 1);
          }}
        />
        </Suspense>
      )}
    </main>
  );
}

/* ---------------------- bearing / turn helpers --------------------- */

/* ---------------------------- HomeScreen ---------------------------- */

interface HomeProps {
  /** True while previously saved regions are rehydrated from storage. */
  restoring: boolean;
  dataset: OsmDataset | null;
  regionCount: number;
  online: boolean;
  provenance: RouteProvenance | null;
  locationMode: LocationMode;
  locationError: string | null;
  progress: BuildProgress | null;
  /**
   * Saved Home and Work, or `undefined` where the driver has not set one.
   *
   * These tiles used to point at two fixed coordinates in the English Channel.
   * A tile labelled "Home" that navigates somewhere nobody lives is worse than
   * no tile: it reads as a broken feature rather than as an unset one, and on an
   * offline extract it produced a plausible-looking "No route found" for a trip
   * to nowhere.
   */
  places: Partial<Record<PlaceSlot, SavedPlace>>;
  /** This screen's heading, focused on arrival. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  onPickPlace: (slot: PlaceSlot) => void;
  onSetPlace: (slot: PlaceSlot) => void;
  error: string | null;
  /** Non-fatal: the import succeeded, with a caveat worth reading. */
  warn?: string | null;
  /** The last route came from a fallback engine, and this names which. */
  degraded?: string | null;
  onDismissError?: () => void;
  onDismissWarn?: () => void;
  route: Route | null;
  onImport: () => void;
  /**
   * Import straight from a drop or file choice on this screen.
   *
   * Unused before: `ImportScreen` has its own picker, so the two routes to the
   * same work both existed. Rather than leave a dead prop, the home screen now
   * accepts a dropped file directly -- a drag onto the home screen is the most
   * natural gesture available there, and it needs no navigation.
   */
  onImportFile: (f: File) => void;
  onRegions: () => void;
  onSearch: () => void;
  onContinue: () => void;
  onSettings: () => void;
  onRoute: (pos: LatLng, label: string) => void;
  onClear: () => void;
  /** Named so the launcher can say where resuming would take you. */
  destination?: { pos: LatLng; label: string } | null;
  /** The user's unit choice, so this screen does not hard-code one. */
  units: 'metric' | 'imperial';
}

function HomeScreen(p: HomeProps) {
  // Drop an .osm straight onto the home screen. `dragover` must be prevented or
  // the browser navigates to the file instead of handing it over.
  const [dropping, setDropping] = useState(false);
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropping(false);
    const f = e.dataTransfer.files?.[0];
    if (f) p.onImportFile(f);
  };

  return (
    <div
      className={`home-root ${dropping ? 'dropping' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDropping(true); }}
      onDragLeave={(e) => {
        // Only clear when the pointer actually left the subtree, or moving over
        // a child flickers the highlight off.
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false);
      }}
      onDrop={onDrop}
    >
      {p.restoring && (
        <div className="restoring-bar" role="status">
          <span style={T.sub3}>Restoring saved maps…</span>
        </div>
      )}
      <div className="top-app-bar">
        <div className="brand">
          <IconCar size={40} />
          <div className="brand-text">
            {/* The document had no heading on any screen, so a screen-reader user
                navigating by heading found nothing to move between. This is the
                launcher's `<h1>`; the other screens use their own app-bar title.
                `aria-level` is not needed — a real `<h1>` is the point. */}
            <h1 ref={p.headingRef} tabIndex={-1} className="brand-title" style={T.body3m}>
              {/*
                "Canopy Nav" needs 151px at body3; at 412px the bar can spare
                about 127 once the car glyph, the gaps, the status pill and the
                76dp settings button have their share — so it ellipsised to
                "Canopy …" and the pill to "Onl…". Two truncated labels on the
                app's first screen, neither saying anything.

                The wordmark's short form is the fix. Real brands have one, and it
                costs nothing: a single `<h1>` whose tail is hidden at narrow
                widths, so the accessible name is "Canopy" exactly when the
                pixels say "Canopy". Two spans of the full name would have put it
                in the accessibility tree twice.
              */}
              Canopy<span className="brand-tail"> Nav</span>
            </h1>
            {/*
              The map summary, hidden below 600px. It is a duplicate of the first
              card on this screen, and at 412px it and the status pill and the
              settings button left the app's own name 92px — which rendered as
              "Can…" above "No m…". See the narrow-screen block at the end of
              `styles.css`.
            */}
            <div className="brand-summary" style={{ ...T.sub3, color: ink.secondary }}>
              {p.dataset
                // Pluralised on the count, not assumed. It read "1 routable ways"
                // for a single-way extract, which is the sort of small wrongness
                // that makes a status line stop being believed.
                ? `${p.dataset.counts.routable.toLocaleString()} routable way${p.dataset.counts.routable === 1 ? '' : 's'}${SEP}${p.regionCount} region${p.regionCount === 1 ? '' : 's'}`
                : 'No map loaded'}
            </div>
          </div>
        </div>
        <div className="spacer" />
        <StatusPill
          online={p.online}
          provenance={p.provenance}
          locationMode={p.locationMode}
          locationError={p.locationError}
        />
        <button className="icon-btn" onClick={p.onSettings} aria-label="Settings">
          <IconSettings size={ICON.primary} />
        </button>
      </div>

      <div className="home-search" role="search">
        <button className="search-field" onClick={p.onSearch}>
          <IconSearch size={ICON.primary} color={ink.secondary} />
          <span style={{ ...T.body1, color: ink.secondary }}>Where to?</span>
        </button>

        <div className="quick-grid">
          <QuickTile label="Search" icon={<IconSearch size={ICON.primary} />} onClick={p.onSearch} />
          {/*
            Home and Work route to the driver's own saved destination, or ask
            for one. Long-press is not discoverable and there is no room for a
            second control on a 76dp tile, so the tile routes when it can and
            *says* when it cannot: the hint is on the tile, the accessible name
            repeats it, and the tap opens search with the slot named.
          */}
          <QuickTile
            label={p.places.home?.label ?? 'Home'}
            icon={<IconHome size={ICON.primary} />}
            hint={p.places.home ? undefined : 'Not set'}
            onClick={() => {
              const home = p.places.home;
              if (home) p.onRoute(home.pos, home.label);
              else p.onPickPlace('home');
            }}
          />
          <QuickTile
            label={p.places.work?.label ?? 'Work'}
            icon={<IconGoto size={ICON.primary} />}
            hint={p.places.work ? undefined : 'Not set'}
            onClick={() => {
              const work = p.places.work;
              if (work) p.onRoute(work.pos, work.label);
              else p.onPickPlace('work');
            }}
          />
          <QuickTile label="Regions" icon={<IconLayers size={ICON.primary} />} onClick={p.onRegions} />
          {/* Label stays short: five tiles share the row at head-unit widths and
              "Import .osm" truncates. The hint card below names the format. */}
          <QuickTile label="Import" icon={<IconFile size={ICON.primary} />} onClick={p.onImport} />
        </div>

        {p.route && (
          // A row of two, not a single button: "Continue" navigates, "Clear"
          // discards. Wrapping a button inside a button is invalid, and the
          // alternative — clearing elsewhere — meant a destination, once set,
          // could never be dropped for the life of the session.
          <div className="continue-row">
            <button className="continue-card" onClick={p.onContinue}>
              <div className="continue-left">
                <div style={T.body3m}>Continue navigation</div>
                <div style={{ ...T.sub3, color: ink.secondary }}>
                  {/*
                    The destination first, then the duration and distance.

                    It used to lead with a duration and hard-code `'metric'`, so a
                    user who had chosen imperial units saw "102 km" here and "63 mi"
                    in the navigation screen at the same moment. And "Continue
                    navigation" with no destination is not actionable — resuming a
                    trip to somewhere unnamed is how you end up in the wrong city.
                  */}
                  {p.destination?.label ?? 'a saved route'}
                  {p.route.summary
                    ? ` · ${formatDuration(p.route.summary.time)} · ${formatDistance(p.route.summary.length, p.units)}`
                    : ''}
                </div>
              </div>
              <IconChevronRight size={ICON.primary} />
            </button>
            <button
              className="secondary-btn"
              onClick={p.onClear}
              aria-label="Clear the current route and destination"
            >
              Clear route
            </button>
          </div>
        )}

        {p.progress && <ProgressCard progress={p.progress} />}
        {p.error && (
          <ImportMessage
            tone="error"
            message={p.error}
            onDismiss={() => p.onDismissError?.()}
          />
        )}
        {p.warn && (
          <ImportMessage
            tone="warn"
            message={p.warn}
            onDismiss={() => p.onDismissWarn?.()}
          />
        )}
        {/*
          * The route came from a fallback engine. Not an error — a warning — and
          * it says which engine answered rather than only that one did not,
          * because "your route exists" and "your route came from somewhere else"
          * are different facts and the driver may only care that it works.
        */}
        {p.degraded && !p.error && (
          <ImportMessage
            tone="warn"
            message={p.degraded}
            onDismiss={() => p.onDismissWarn?.()}
          />
        )}
        {/*
          * A location problem, in full.
          *
          * This was only ever reported by the app bar's status pill, which at
          * 412px had ~140px to hold "Online" and "User denied Geolocation" at
          * once — so it rendered as `O Use…`. Two half-words, neither of which
          * says anything, and the one fact the driver needs ("your position is
          * not real") was the part that got cut.
          *
          * A full-width card can hold the whole sentence, and it is dismissible,
          * which the pill is not. Below 600px the pill drops this line entirely —
          * see the narrow-screen block at the end of `styles.css` — so if the card
          * did not exist the information would be gone rather than truncated.
          */}
        {p.locationError && (
          <div className="hint-card warn location-card" role="status">
            <IconInfo size={ICON.secondary} />
            <div>
              {/*
                A heading and a sentence, not two sentences.

                Both lines were `body3m`/`sub3` at the same size and weight, so the
                only thing separating "Position unavailable" from the explanation
                was the wrapping. On a card whose whole job is to be read quickly
                while something is wrong, the reader has to work out which line is
                the problem — so the title is the type token for a title, and the
                body drops to `sub3` at secondary ink.
              */}
              <div style={T.body3m}>Position unavailable</div>
              <div style={{ ...T.sub3, color: ink.onWarn, marginTop: DP.P1 }}>
                {p.locationError}. Routing will start from the map's centre until
                a real position arrives.
              </div>
            </div>
          </div>
        )}
        {!p.dataset && !p.progress && (
          <div className="hint-card import-invite">
            {/*
              The launcher's call to action, laid out as one: an icon, one
              sentence of why, the one command that matters. The label is
              exactly `Import .osm or routing pack` — the browser gates select
              it by that text — and it is the only element on this screen whose
              text contains it.
            */}
            <div className="import-invite-head">
              <IconFile size={ICON.primary} color={accentNight} />
              <div style={T.body3m}>Import a map to route offline</div>
            </div>
            <div style={{ ...T.sub3, color: ink.secondary, marginBottom: DP.P3 }}>
              Download an extract from Geofabrik —
              <code>.osm.pbf</code> directly, or convert with
              <code> osmium cat region.osm.pbf -o region.osm</code>. A Valhalla
              routing pack (<code>.tar</code>) adds real turn-by-turn.
            </div>
            <button className="text-btn" onClick={p.onImport}>Import .osm or routing pack</button>
          </div>
        )}
        {/*
          What is loaded, for every width.

          Hiding the app bar's summary line below 600px was the right call for the
          *title* — it freed the space "Canopy Nav" needed — but that line was also
          the launcher's only statement of map state, so at phone width a loaded
          province and an empty app looked identical. That is worse than a
          truncated label: the driver cannot tell whether the map they are about to
          route on is there.

          It was caught by `test/screens.mjs`, which asserts `/\d+ routable ways/`
          against the launcher's text — a check that had been passing for the wrong
          reason and suddenly went red. The feature it was guarding was fine; what
          changed is that the state it was reading is no longer on screen, which is
          exactly the sort of thing a suite is for.

          The status is therefore stated here, where it fits, at every width.
        */}
        {p.dataset && !p.progress && (
          <div className="map-status" role="status">
            <IconCheck size={ICON.secondary} />
            <span>
              <strong>
                {p.dataset.counts.routable.toLocaleString()} routable way{p.dataset.counts.routable === 1 ? '' : 's'}
              </strong>
              {p.regionCount > 1
                ? `${SEP}${p.regionCount} regions loaded`
                : `${SEP}ready to route offline`}
            </span>
          </div>
        )}
      </div>
      {dropping && (
        <div className="drop-hint" role="status">
          <div style={T.body1m}>Drop the .osm extract to import it</div>
        </div>
      )}
    </div>
  );
}

function StatusPill({
  online,
  provenance,
  locationMode,
  locationError,
}: {
  online: boolean;
  provenance: RouteProvenance | null;
  locationMode: LocationMode;
  locationError: string | null;
}) {
  /**
   * Name the engine that answered, not the one that was selected.
   *
   * These differ whenever a fallback fires, and the difference is not cosmetic:
   * the offline engine produces no maneuvers, so labelling its route with a
   * hosted provider's name implies turn-by-turn that is not there. When there is
   * no route yet there is nothing to attribute, so connectivity is reported
   * instead — which is the honest thing to say at that moment.
   */
  const label = provenance
    ? describeProvenance(provenance.used, provenance.fellBack)
    : online
      ? 'Online'
      : 'Offline';
  const gps = locationMode === 'device' ? 'GPS'
    : locationMode === 'browser' ? 'Browser GPS'
    : 'Simulated GPS';
  const engineTitle = provenance
    ? `${label} · ${provenance.totalMs} ms${provenance.fellBack ? ' · another engine answered' : ''}`
    : online
      ? 'No route yet — engine unproven'
      : 'No route yet — no network';

  /**
   * The dot is connectivity and nothing else, so it says so out loud.
   *
   * It used to sit, unexplained, immediately left of the engine name — so after
   * an offline-engine route the user saw a green "connected" dot beside the
   * word "Offline" and no way to tell which the colour referred to.
   */
  const dotLabel = online ? 'Connected' : 'No network';

  /**
   * A location failure replaces the GPS mode rather than hiding in `title`.
   *
   * The reason the position is wrong is the most actionable thing this pill can
   * say, and a head unit has no hover, so a `title` is a message nobody reads.
   */
  const gpsText = locationError ?? gps;
  return (
    <div
      className={`status-pill ${online && !locationError ? 'on' : locationError ? 'warn' : 'off'}`}
      title={`${engineTitle}\n${dotLabel} · ${gpsText}`}
    >
      <span className="dot" role="img" aria-label={dotLabel} />
      <span className="pill-label" style={T.sub3}>{label}</span>
      {/*
        The separator is now a real element with a real gap around it, rather
        than an assumption that whitespace between two inline siblings reads as a
        division.

        They were plain inline siblings inside a `display: flex` pill with no gap,
        so "Online" and "No location fix yet" rendered as one run-on string —
        `Online No location fix yet` — which reads as a single malformed word
        rather than two pieces of state. Worse, the green connectivity dot stayed
        green through it, so a location failure looked like a healthy status. The
        dot now reflects whichever of the two is the problem, and the two pieces
        are separated by a bullet with margins, so they stay legible when either
        one is long.
      */}
      {gpsText !== label && (
        <>
          <span className="pill-sep" aria-hidden="true">·</span>
          <span className={`pill-gps ${locationError ? 'bad' : ''}`} style={{ ...T.sub3, color: ink.secondary }}>
            {gpsText}
          </span>
        </>
      )}
    </div>
  );
}

/**
 * A launcher tile.
 *
 * `hint` marks a tile that is present but not yet usable, and it changes the
 * tile's *meaning* rather than just its appearance: the tile stops looking
 * finished. A tile that is silently inert is read as broken, whereas one that
 * admits it is unset is read as a thing to do — so the hint is drawn on the tile
 * and repeated in the accessible name, which is the only thing a screen reader
 * gets.
 */
function QuickTile({
  label,
  icon,
  onClick,
  hint,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  hint?: string;
}) {
  return (
    <button
      className={`quick-tile ${hint ? 'unset' : ''}`}
      onClick={onClick}
      aria-label={hint ? `${label} — ${hint}` : label}
    >
      <span className="quick-icon">{icon}</span>
      {/*
        Label and hint in ONE element, not two siblings.
        `.quick-tile > span:last-child` carries the AAOS single-line truncate —
        `white-space: nowrap` plus `text-overflow: ellipsis` — so adding a hint
        as a third child moved that rule onto the hint, and the *label* silently
        lost its truncation while the hint inherited it. Worse, at two-up phone
        width a row layout left 85px beside the icon and clipped "Search" to
        "S…", "Regions" to "R…" and "Import" to "I…".
        One text element, two lines, one set of rules.
      */}
      <span className="quick-label">
        {label}
        {hint && <span className="quick-hint">{hint}</span>}
      </span>
    </button>
  );
}

/**
 * The import pipeline as three steps: choose the file, read and parse it,
 * build the routing graph.
 *
 * One step per *phase*, not per stage: `Reading PBF`, `Parsing XML`,
 * `Reading file` and `Reading extract` are all "getting the elements out of
 * the file" to a driver, and `buildStageStep` is the engine's answer to which
 * phase a stage belongs to. The run card below shows the live stage verbatim;
 * this is the shape of the whole job.
 *
 * The labels are load-bearing and deliberately bland. The browser gates wait
 * for the strings `Parsing` and `Building graph` to *disappear* to know an
 * import finished, so no persistent label may contain either — the live stage
 * is the only place they are written, and it goes away with the import.
 */
function ImportSteps(props: {
  phase: 'choose' | 'read' | 'build';
  done: boolean;
  failed: boolean;
}) {
  const order = { choose: 0, read: 1, build: 2 } as const;
  const state = (step: keyof typeof order): 'pending' | 'active' | 'done' | 'failed' => {
    if (props.failed && step === props.phase) return 'failed';
    if (props.done) return 'done';
    if (step === props.phase) return 'active';
    return order[step] < order[props.phase] ? 'done' : 'pending';
  };
  const dot = (s: ReturnType<typeof state>, n: number) =>
    s === 'done' ? <IconCheck size={ICON.tertiary} />
      : s === 'failed' ? <IconClose size={ICON.tertiary} />
      : n;

  return (
    <div className="import-steps" aria-hidden="true">
      {(['choose', 'read', 'build'] as const).map((step, i) => (
        <React.Fragment key={step}>
          {i > 0 && (
            <div className={`import-connector ${order[step] <= order[props.phase] || props.done ? 'on' : ''}`} />
          )}
          <div className={`import-step ${state(step)}`}>
            <span className="import-dot">{dot(state(step), i + 1)}</span>
            <span className="import-label">
              {step === 'choose' ? 'Choose file' : step === 'read' ? 'Read & parse' : 'Build graph'}
            </span>
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}

/**
 * A long-running import, and what a driver hears while it runs.
 *
 * ## The two things this gets wrong if done naively
 *
 * **It would be a firehose.** The parser emits `onProgress` from every segment
 * callback and the downloader reports on every stream chunk, so a provincial
 * extract produces thousands of these — several per second. Inside
 * `aria-live="polite"` that is an unbroken queue of "1%. 2%. 2%. 3%…" for the
 * minutes the import takes, which is unusable *and* hides the stage changes,
 * which are the only part worth hearing. So the percentage is exposed as a
 * `progressbar`'s value (queryable, never announced) and the live region carries
 * the **stage** alone, which changes a handful of times per import.
 *
 * **It would be created with its content.** This card mounts already containing
 * "Parsing", so the first thing a screen reader is told about the import is
 * silently dropped by most engines. `announceAfterMount` delays the first render
 * by a frame so the region exists empty and is filled afterwards — the same
 * trick the navigation announcements use, and for the same reason.
 */
function ProgressCard({ progress }: { progress: BuildProgress }) {
  const pct = Math.round(progress.pct * 100);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="progress-card">
      <ImportSteps phase={buildStageStep(progress.stage)} done={false} failed={false} />
      <div className="progress-stage" role="status" aria-live="polite" aria-atomic="true">
        {ready ? progress.stage : ''}
      </div>
      <div
        className="bar"
        role="progressbar"
        aria-label="Importing map"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct} percent — ${progress.stage}`}
      >
        <div className="fill" style={{ width: `${pct}%` }} />
      </div>
      {/* Not in a live region: the number is the progressbar's value, and reading
          it aloud is what made the region a firehose. */}
      <div className="progress-pct" aria-hidden="true">{pct}%</div>
    </div>
  );
}

/**
 * An import message the user can see, read and dismiss.
 *
 * The card it replaces had no dismiss, no ARIA role and no live region, and it
 * stayed on the launcher until the *next* import started — so a failure the user
 * had already understood stayed on screen indefinitely, and a screen reader
 * never learned it had happened at all.
 *
 * `role="alert"` for the error (assertive: the thing they asked for did not
 * happen) and `role="status"` for the warning (polite: it did, with a caveat).
 */
function ImportMessage({
  tone, message, onDismiss,
}: {
  tone: 'error' | 'warn';
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div
      className={`error-card ${tone}`}
      role={tone === 'error' ? 'alert' : 'status'}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: DP.P2 }}
    >
      {tone === 'warn' && <IconInfo size={ICON.secondary} />}
      <span style={{ flex: '1 1 auto', minWidth: 0 }}>{message}</span>
      <button
        type="button"
        className="msg-dismiss"
        onClick={onDismiss}
        aria-label={tone === 'error' ? 'Dismiss this error' : 'Dismiss this message'}
      >
        <IconClose size={ICON.tertiary} />
      </button>
    </div>
  );
}

/* ---------------------------- NavOverlay ---------------------------- */

function NavOverlay(props: {
  /** The screen's heading, focused on arrival so Tab continues from the banner. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  route: Route;
  guidance: GuidanceModel | null;
  localGuidance: LocalGuidanceModel | null;
  location: LatLng;
  speedMps?: number;
  progressAlong: number;
  units: 'metric' | 'imperial';
  audioMode: AudioMode;
  online: boolean;
  degraded: boolean;
  /**
   * Live reroute status, e.g. "122 m off the route" or "finding a new way".
   *
   * Rendered on the navigation screen rather than only in the settings area
   * because it is the one message a driver must see *while* driving. A banner
   * that only exists on a screen they have to navigate away from is not a
   * warning.
   */
  rerouteNotice: string | null;
  locationMode: LocationMode;
  layer: LayerId;
  layerName: string;
  layers: LayerOption[];
  layersOpen: boolean;
  traffic: TrafficVerdict;
  trafficOn: boolean;
  trafficReady: boolean;
  trafficStale: boolean;
  onCycleAudio: () => void;
  onExit: () => void;
  onOverview: () => void;
  /**
   * Re-engage the follow camera. Also the button's state: `following` is what
   * lets the driver see whether the camera is theirs or the trip's — without
   * it the two modes look identical and "why did the map move" has no answer
   * on screen.
   */
  onRecenter: () => void;
  following: boolean;
  onSteps: () => void;
  onToggleLayers: () => void;
  onPickLayer: (id: LayerId) => void;
  onCloseLayers: () => void;
  onCheckTraffic: () => void;
  /** Search along the route, without ending the trip. */
  onSearch: () => void;
  /** The report sheet. */
  reportOpen: boolean;
  onToggleReport: () => void;
  onReport: (kind: string) => void;
  /** How many reports the trip has collected so far. */
  reports: number;
  /** The trip-options menu behind the sheet's route-options button. */
  tripMenuOpen: boolean;
  onToggleTripMenu: () => void;
  /** Map controls: the zoom stepper and the compass. */
  onZoom: (dir: 'in' | 'out') => void;
  onNorth: () => void;
  /** The map's current rotation, for the compass needle. */
  bearing: number;
}) {
  const { route, units, audioMode, online, degraded } = props;
  const muted = audioMode === 'muted';
  const speedRef = useRef(props.speedMps);
  useEffect(() => { speedRef.current = props.speedMps; }, [props.speedMps]);
  const g = props.guidance;
  const lg = props.localGuidance;

  /**
   * The route's own length, in metres, computed once per route.
   *
   * This was `lineLength(route.geometry)` inline in the remaining-time
   * expression, and `NavOverlay` re-renders on every GPS fix. `lineLength` sums
   * `haversine` over every segment, so a provincial geometry meant tens of
   * thousands of `sin`/`cos` pairs per second on the main thread, spent
   * computing a *ratio* whose denominator only changes when the route does.
   */
  const totalLineM = useMemo(() => lineLength(route.geometry), [route]);

  /**
 * The banner's next turn, whichever engine produced it.
 *
 * The offline engine emits no maneuvers, so for an `.osm` route this comes from
 * the bearing-derived `localGuidance` instead. Falling through to it is what
 * stops the largest number on this screen reading "0 m" for an entire offline
 * trip — which it did, because the offline engine is the default.
 */
  const distToTurn = g ? g.distToNext : (lg?.distToNext ?? 0);
  const nextManeuver = g ? g.next : null;
  const localTurn = g ? null : (lg?.nextStep ?? null);

  const icon: LegStep['icon'] = nextManeuver
    ? maneuverIcon(nextManeuver.type)
    : localTurn
      ? localTurn.icon
      : 'continue';
  const major = nextManeuver
    ? isMajorManeuver(nextManeuver.type)
    : (localTurn?.major ?? false);

  const remainingM = g?.remainingM ?? lg?.remainingM ?? 0;

  /**
   * True once the driver has arrived, or is close enough to say so.
   *
   * This used to be `!nextManeuver && !localTurn && remainingM > 0` — "there is
   * no next maneuver". `next` is built as
   * `legs.slice(i + 1).find(...) ?? active`, so the `?? active` makes it
   * non-null *by construction* and the condition was never true for any
   * Valhalla route. Two things silently never happened as a result:
   *
   *   - the spoken "You have arrived at your destination" (the destination
   *     maneuver is type 4, which `isMajorManeuver` excludes), and
   *   - the `role="status"` announcement added specifically to carry arrival.
   *
   * The live region existed, the code was written, and the log said arrival was
   * announced. It was not, and no test would have said otherwise because the
   * *shape* of the check was right and its *inputs* were unreachable.
   *
   * Arrival is a property of the trip's progress, not of a maneuver's absence,
   * so it is derived from progress. The threshold is the same ~30 m Google Maps
   * uses for the last instruction, and `ARRIVED_FRACTION` covers the case where
   * the geometry has run out but the summary still claims kilometres.
   */
  const ARRIVAL_M = 30;
  const ARRIVED_FRACTION = 0.995;
  const arriving =
    props.progressAlong >= ARRIVED_FRACTION || (nextManeuver?.type === 4 && distToTurn <= ARRIVAL_M);

  const remainingSec = remainingM > 0 ? (route.summary.time || 0) * (remainingM / Math.max(1, totalLineM)) : 0;

  // Google Maps dims the instruction once you're within ~30 m.
  const imminent = distToTurn < 40;
  // The true distance. This was `Math.min(distToTurn, 9999)`, which pinned the
  // number at "10 km" / "6 mi" and *said it out loud* — "In 10 km, turn right" —
  // for every leg of a rural route longer than that. A capped distance is not a
  // conservative distance; it is a different, wrong number presented as the
  // real one, and this one is spoken to a driver mid-turn. `formatDistance`
  // already switches to kilometres and miles, and both read correctly at 40 km.
  const laneDist = distToTurn;

  // The compass is the one control whose whole meaning is its own rotation: it
  // shows where north points on the rotated map, and tapping it puts north back
  // up. Drawn rotated *opposite* the map, so the needle tracks real north.
  const compassTitle = Math.abs(props.bearing) < 1
    ? 'Map is north-up'
    : `Map rotated ${Math.round(props.bearing)}° — reset to north-up`;

  // The report sheet's trigger carries what a tap will do and what is already
  // there, because "Report" alone does not say whether anything happens.
  const reportLabel = props.reports > 0
    ? `Report a problem — ${props.reports} marked on the map`
    : 'Report a problem';

  // One honest sentence about the map as it stands, under the buttons that change it.
  const statusDetail = props.trafficOn
    ? (props.trafficStale ? `${props.traffic.note ?? ''} · no signal to refresh` : props.traffic.note ?? '')
    : !props.trafficReady
      ? 'No traffic data'
      : props.locationMode === 'simulated'
        ? 'Simulated GPS'
        : '';

  /**
   * The banner's instruction, resolved from whichever source is driving.
   *
   * Hoisted out of the markup because both the visible banner and the spoken
   * announcement need it, and deriving it twice is how they drift.
   */
  const instructionText = nextManeuver?.instruction
    ?? localTurn?.title
    ?? (arriving ? 'Arriving at your destination' : 'Continue');
  const verbalInstruction = nextManeuver
    ? spokenInstructionOf(nextManeuver)
    : localTurn?.verbalInstruction;
  const shield = nextManeuver ? shieldOf(nextManeuver) : localTurn?.shield;
  const exitTo = nextManeuver ? exitToOf(nextManeuver) : localTurn?.exitTo;

  /**
   * The maneuver *after* next — Google Maps' "Then ←" chip under the banner.
   *
   * The chip is what tells a driver the next turn is followed by another one,
   * which is the difference between "turn left" and "turn left, then get in the
   * right lane". Both engines describe the whole trip as a `steps` list already
   * (it is what the Steps screen renders), so this is the step after the one the
   * banner is showing — found by identity against that same list rather than by
   * a second index to keep in sync.
   *
   * The destination step is excluded: "Then arrive" is not a maneuver, and the
   * arrival state has its own copy in the banner.
   */
  const thenStep: LegStep | null = (() => {
    if (arriving) return null;
    let i = -1;
    if (g && nextManeuver) {
      // For the Valhalla engine the banner shows a maneuver while the list is
      // `LegStep`s — but `g.steps` is `route.maneuvers.map(...)`, so the two are
      // parallel arrays over the same legs and the maneuver's index *is* the
      // step's index.
      i = route.maneuvers.indexOf(nextManeuver);
    } else if (lg?.nextStep) {
      i = lg.steps.indexOf(lg.nextStep);
    }
    const source = g ? g.steps : lg?.steps;
    const nextOne = source && i >= 0 ? source[i + 1] : null;
    return nextOne && nextOne.icon !== 'arrive' ? nextOne : null;
  })();

  /**
   * Whether the platform can speak at all.
   *
   * Subscribed rather than computed once per mount, because the answer can
   * change mid-session: the Android WebView that exposes `speechSynthesis` with
   * no TTS engine installed reports the API truthfully and only fails when
   * something is actually said. `nav/voice` marks that engine dead, and this
   * flips the control to its disabled, explaining form instead of leaving a
   * Mute button for speech that can never happen — the exact lie the module
   * exists to prevent.
   */
  const [voiceAvailable, setVoiceAvailable] = useState(() => isVoiceAvailable());
  useEffect(() => onVoiceAvailabilityChange(() => setVoiceAvailable(isVoiceAvailable())), []);

  /**
   * Speak the guidance as it changes.
   *
   * The prompt itself — its text, its key, whether it interrupts, and how it
   * feels — is built by `nav/prompts`, not here, because the pre-synthesis pass
   * below must build *the same sentences* for the cache to have them ready.
   * Two places computing prompt text was how priming came to synthesize
   * sentences no driver ever heard.
   *
   * `promptFor` bands the distance, so the position updates that arrive several
   * times a second are silent and only a rung crossing or a genuine new step is
   * spoken. Unmounting cancels anything in flight — otherwise leaving the
   * screen mid-sentence leaves the app talking over the home screen.
   */
  const lastSaid = useRef<string | null>(null);
  useEffect(() => {
    if (audioMode === 'muted' || !voiceAvailable || !instructionText) return;
    const changed = lastSaid.current !== instructionText;
    lastSaid.current = instructionText;
    const u = promptFor({
      instruction: instructionText,
      verbalInstruction,
      metres: laneDist,
      units,
      speedMps: props.speedMps,
      arriving,
      fresh: changed,
    });
    // In 'alerts' mode, skip calm distance refreshes and routine announcements;
    // speak only imminent turns ('urgent') and arrival ('warm').
    if (audioMode === 'alerts' && u.emotion !== 'urgent' && u.emotion !== 'warm') return;
    speak(u);
    return () => { /* keep speaking across re-render; cancel only on mute */ };
  }, [audioMode, voiceAvailable, instructionText, verbalInstruction, laneDist, units, props.speedMps, arriving]);

  const lastRerouteSpoken = useRef<string | null>(null);
  useEffect(() => {
    const notice = props.rerouteNotice;
    if (!notice) { lastRerouteSpoken.current = null; return; }
    if (audioMode === 'muted' || !voiceAvailable || lastRerouteSpoken.current === notice) return;
    lastRerouteSpoken.current = notice;
    speak({ text: notice, key: `reroute:${notice}`, priority: 'assertive', emotion: 'urgent' });
  }, [audioMode, voiceAvailable, props.rerouteNotice]);

  /**
   * The sound engine, and the prompts it should make before they are needed.
   *
   * The synthesizer is a neural model running on the same cores as the map: a
   * prompt takes a second or two to make, and "Turn left now" has a second or
   * two of lead time. So every prompt the next few maneuvers will produce —
   * the fresh announcement, each rung crossing, the turn itself, and arrival —
   * is synthesized in the background while the driver is still hundreds of
   * metres away, in the order it will be needed. When a rung is crossed, the
   * sentence is already audio and starts in a frame.
   *
   * Re-run when the step the driver is on changes (the window follows the
   * trip) and when the route or unit system changes (every string in it
   * changes). The engine keeps what it made: re-priming a prompt it already
   * has is a cache hit, not a re-synthesis.
   */
  const primeStart = (() => {
    if (g && nextManeuver) {
      const i = route.maneuvers.indexOf(nextManeuver);
      return i >= 0 ? i : 0;
    }
    if (lg?.nextStep) {
      const i = lg.steps.indexOf(lg.nextStep);
      return i >= 0 ? i : 0;
    }
    return 0;
  })();
  useEffect(() => {
    // The host is imported here rather than at the top of the file: it brings
    // the synthesizer, the phonemizer's wasm and the ONNX Runtime with it, and
    // none of that is work a cold start should do. Navigation is the first
    // moment any of it matters — and it is also the moment that is always a
    // tap, which the audio path needs anyway. Until the import resolves, the
    // policy layer *holds* accepted prompts (`nav/voice`), so the first
    // instruction of the trip is spoken rather than lost.
    const items: PrimeItem[] = [];
    const steps = (g ? g.steps : lg?.steps) ?? [];
    const rungs = units === 'metric' ? ANNOUNCE_RUNGS.metric : ANNOUNCE_RUNGS.imperial;
    // How many maneuvers ahead to prepare. Each is up to ~9 prompts and a
    // prompt is ~2 s of synthesis, so this is minutes of background work —
    // spent on the turns that are minutes away, which is exactly the turns a
    // driver can still be told about.
    const AHEAD = 5;
    for (const step of steps.slice(primeStart, primeStart + AHEAD)) {
      for (const u of stepPrompts({
        instruction: step.title,
        verbalInstruction: step.verbalInstruction,
        legMeters: step.distanceMeters,
        units,
        rungs,
        speedMps: speedRef.current,
      })) {
        items.push({ text: u.text, emotion: u.emotion });
      }
    }
    // Arrival last: it is the last thing the trip will need to say.
    items.push({ text: ARRIVAL_PROMPT, emotion: 'warm' });

    let cancelled = false;
    void (async () => {
      const { installSpeechHost } = await import('./audio/host');
      if (cancelled) return;
      const host = installSpeechHost();
      // The audio path up, now: navigating is always arrived at through a tap,
      // and Android only unfreezes an `AudioContext` inside a user gesture.
      void host.resume();
      host.prime(items);
    })();
    return () => { cancelled = true; };
    // `g` and `lg` are deliberately not dependencies: both are rebuilt on every
    // GPS fix (they carry `progressAlong`), and this pass would restart its
    // queue several times a second — meaning the prompts further out never
    // finished synthesizing, which is the entire point of priming. Their
    // *contents* — the step list — are derived from `route`, which is a
    // dependency, and `primeStart` moves when the driver's step does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primeStart, units, route]);

  /* Stop talking the moment guidance is torn down or unmuted. */
  useEffect(() => {
    if (muted) cancelSpeech();
  }, [muted]);

  useEffect(() => () => cancelSpeech(), []);

  /*
   * Publish the two bars' measured heights, so the banner between them is bounded by
   * what they actually are rather than by the constants the stylesheet assumes.
   *
   * Re-run on mount only: both bars are present for the life of this screen, and a
   * `ResizeObserver` on each already fires whenever their content changes height —
   * which is the case that matters, since the ETA bar's height is a function of how
   * many lines its numbers wrap to.
   */
  useEffect(() => observeChromeHeights()?.stop, []);

  /**
   * What a screen reader is told about the trip.
   *
   * ## The distance is in here, and that is deliberate — but it is banded
   *
   * The comment this replaces claimed "putting the remaining distance in here
   * would rewrite the region several times a second", which was false: the
   * distance was in the template on the very next line. `formatDistance` snaps to
   * 5 m under 20 m and 10 m under 1 km, so at 50 km/h this region was rewritten
   * roughly every 0.7 s through the approach — with `aria-atomic="true"` on a
   * polite region, which queues rather than replaces. A driver using assistive
   * technology got "In 340 metres, turn right. In 330 metres, turn right. In 320
   * metres…" without end, and because the queue is never drained the *next*
   * maneuver was announced late or not at all.
   *
   * So the distance stays — a turn instruction without a distance is not an
   * instruction — and is banded to the same rungs `voiceKey` uses for speech.
   * The band is exact at the moment the text changes (a crossing *is* a rung)
   * and stale — never invented — between changes. The banner's own text is not
   * banded, because a sighted driver *does* want the count, and the two
   * audiences are reading different channels.
   */
  const announceDist = announceBand(laneDist, units);
  const announcement = arriving
    ? 'You have arrived at your destination.'
    : instructionText
      ? `In ${formatDistance(announceDist, units)}, ${instructionText.toLowerCase()}`
      : '';

  /**
   * Whether the live region has outlived its own mount.
   *
   * One frame of delay, for the reason in the JSX: a live region created together
   * with its first content is not reliably announced, so the region exists empty
   * and fills in afterwards. This is the smallest change that makes the first
   * instruction of a trip audible — the one the driver needed to hear to leave
   * the parking lot — without hoisting the region out of a component that only
   * exists while navigating.
   */
  const [announcementReady, setAnnouncementReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setAnnouncementReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  // One sheet at a time means the lane behind it goes away with the sign: a
  // modal dialog that the controls visibly sit *under* is geometrically an
  // overlap of the controls and the dialog's rows — measured as two CRITICAL
  // findings by `tools/ui-audit.mjs` on the layers sheet — and functionally
  // inert chrome the screen no longer has room to show. The sheet and its
  // exit control stay: the trip must remain endable.
  const sheetOpen = props.layersOpen || props.reportOpen || props.tripMenuOpen;

  return (
    <div className="nav-root">
      {/*
        The screen's heading.

        Visually hidden because the maneuver banner is 120px of icon and display3
        type — a word above it would be noise. It exists so heading navigation
        lands on this screen and so focus has somewhere to move when the driver
        taps Start, which is the transition with the most at stake: without it
        focus fell to `<body>` and the next Tab walked the whole navigation screen
        from the top.
      */}
      <h1 ref={props.headingRef} tabIndex={-1} className="visually-hidden">Navigating</h1>
      {/*
        Announcements for the navigation screen.

        A live region nothing ever writes to is not a live region. The reroute
        banner has its own `role="status"`, but arrival never did — measured as
        zero DOM mutations across 56 seconds of navigation, so the event a driver
        most needs to hear was silent to anyone not watching the screen.

        ## The two defects this region has to get right

        **It must exist before its text changes.** `NavOverlay` mounts only while
        the screen is `navigating`, so this region was created *with* "In 240 m,
        turn right" already inside it — and NVDA, JAWS and TalkBack all commonly
        discard content inserted into a live region in the same commit that
        creates the region. The first instruction of every trip, the one needed
        to leave the parking lot, was therefore never announced. It only started
        working from the second maneuver. The screen-name region in `App` is
        mounted once for the life of the process and only its *text* changes;
        this one cannot be, because `NavOverlay` is conditional. What it can do is
        render empty on mount and fill in on the next commit, which is the
        smallest change that makes the first announcement real.

        **It must not rewrite on every distance change.** `voiceKey` bands
        speech to the rungs; this region had no band, so a driver using assistive
        technology heard "In 340 metres, turn right. In 330 metres, turn right."
        queued without end through the whole approach — and because the queue is
        never cleared, the *next* maneuver was announced late or not at all. The
        distance is banded below, using the same rungs as speech.
      */}
      <div
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcementReady ? announcement : ''}
      </div>
      {/*
        The ETA strip that used to live here is gone: in its place is Google
        Maps' arrangement, where the trip's numbers sit in the bottom sheet
        (`.nav-bottom` below) and the top of the screen is the maneuver card
        alone. A driver glancing at a phone-shaped screen reads the sheet first
        and the instruction above it; the old top strip duplicated the sheet's
        numbers at the top and pushed the instruction down by a whole bar.
      */}

      {/*
        The banner stack.

        The maneuver card and the off-route notice were two independent absolutely
        positioned boxes, the second placed at
        `app-bar + inset-top + 24px + 168px` — 168 being a hand-copied
        duplicate of the maneuver tile's height plus its padding. So the two cards
        abutted with **zero** gap, which reads as a rendering mistake rather than
        as two cards, and any future change to the tile's size silently pushed the
        notice up underneath the card instead of moving it.

        A flex column with a real spacing token makes the gap intrinsic: whatever
        the maneuver card's height becomes, the notice stays one `P1` below it.
        Order matters — the instruction is the more urgent of the two, so it comes
        first in the column and the notice follows.
      */}
      <div className="banner-stack">
      {/*
        The off-route notice comes **first**, above the maneuver card, which reverses
        the placement §13.13 chose and recorded. That placement was reasoned: the
        notice sat beneath so it never covered "the maneuver is the one they act on
        immediately". The reasoning assumed both cards fit.

        Measured, they do not, and it was not close. On a 892x412 landscape phone the
        stack has 216px between the bars and the two cards need 264 — so *something*
        is below the fold, and with the notice second the thing below the fold was
        the alert. At 100% text it was invisible outright: the notice ran to y=384
        while the bottom bar began at y=316, so all 56px of "You have left the route"
        sat behind the navigation controls. At 175% and 200% `tools/reflow.mjs`
        reported it as entirely out of view.

        A driver who is not told they have left the route will keep following the road
        they are on, and the instruction they can still see is precisely the wrong
        thing to keep following. So the alert takes the space and the instruction
        scrolls — which §13.15 already established is the acceptable way for an
        instruction to be unavailable: reachable, and first among the non-alerts.
      */}
      {props.rerouteNotice && (
        <div className="offroute-banner" role="status" aria-live="polite">
          {props.rerouteNotice}
        </div>
      )}
      {/* Maneuver banner — the big card Google Maps shows before each turn */}
      <div className="maneuver-banner">
        <div className={`maneuver-icon ${major || arriving ? 'major' : ''}`}>
          <ManeuverIcon kind={arriving ? 'arrive' : icon} size={64} />
        </div>
        <div className="maneuver-text">
          {/*
            The distance block is hidden on arrival rather than shown as "0 m".
            At the end of a route `distToTurn` is 0, so the largest text in the
            app sat at `0 m` in display3 next to the arrival copy — a number that
            is not a distance and answers nothing. The arrival state has its own
            meaningful content; the distance block has nothing left to add.
          */}
          {!arriving && (
            <div className="maneuver-dist" style={T.display2}>{formatDistance(laneDist, units)}</div>
          )}
          {!arriving && (shield || exitTo) ? (
            <div className="maneuver-sign-row">
              {shield ? <div className="shield">{shield}</div> : null}
              {exitTo ? <div className="maneuver-exit-to">{exitTo}</div> : null}
            </div>
          ) : null}
          <div className={`maneuver-instr ${imminent && !arriving ? 'is-imminent' : ''}`} style={T.body1m}>
            {arriving ? 'You have arrived' : instructionText}
          </div>
        </div>
      </div>
      {/*
        The "Then" chip — the maneuver after next, as Google Maps draws it
        under the banner ("Then ←"). It is what tells a driver the turn they
        are making is followed by another one, which is the difference between
        "turn left" and "turn left, then get in the right lane". Shown only
        while there *is* a further turn; `thenStep` excludes the arrival.
      */}
      {thenStep && (
        <div className="then-chip">
          <span style={T.sub3}>Then</span>
          <ManeuverIcon kind={thenStep.icon} size={ICON.tertiary} />
        </div>
      )}
      </div>

      {/*
        Right-hand control lane — Google Maps' arrangement exactly: a single
        column of round controls down the right edge with the Report pill under
        them. Four discs, not six: the old column carried re-centre, overview,
        layers and a zoom stepper as well, and at 892x412 six 76dp targets could
        not fit one column, so they wrapped into the 2x3 grid that made this
        screen read as a control panel rather than as a map. The turn list, the
        route overview, the layers sheet and the zoom stepper moved to the trip
        options menu behind the sheet's route-options button — same reachability,
        one glanceable lane. Traffic is a *layer*, so it is chosen in the layers
        sheet where its availability and its reason are already spelled out.
      */}
      {!sheetOpen && (
      <div className="nav-controls">
        {/*
          The compass. It rotates with the map — the needle tracks real north —
          and tapping it snaps the map back to north-up, which is the whole
          affordance on every map that has one. The map is rotatable, so this is
          a control with something to say rather than a decoration. Google Maps
          puts it at the top of its column; so does this.
        */}
        <button className="round-btn" onClick={props.onNorth} aria-label={compassTitle} title={compassTitle}>
          <span className="compass-needle" style={{ transform: `rotate(${-props.bearing}deg)` }}>
            <IconCompass size={ICON.primary} />
          </span>
        </button>
        {/*
          Recentre shows the follow state, not just its action. `aria-pressed`
          makes the state readable to a screen reader, the `.on` disc to a
          driver: a pressed recentre means "the camera is following you" — and
          its momentary de-pressing after a drag is exactly the feedback that
          the old camera behaviour (snap back on its own) never gave.
        */}
        <button
          className={`round-btn ${props.following ? 'on' : ''}`}
          onClick={props.onRecenter}
          aria-label="Recenter on my position"
          aria-pressed={props.following}
        >
          <IconLocate size={ICON.primary} />
        </button>
        {/* Search along the route, without ending the trip — the magnifier in
            Google Maps' own column. */}
        <button className="round-btn" onClick={props.onSearch} aria-label="Search along the route">
          <IconSearch size={ICON.primary} />
        </button>
        {/*
          The voice control, and it now controls something.

          It previously toggled a boolean whose only consumers were the icon and
          this label, so a driver tapped it, heard no change, and concluded voice
          prompts were off — a lie with a safe-looking answer. It now drives real
          spoken guidance (`nav/voice`).

          Where the WebView has no speech engine at all the control stays
          *visible but disabled*, with the reason in its accessible name. Hiding
          it was the first attempt and it is the worse answer: a missing control
          reads as a missing feature, while a disabled one explains itself.
        */}
        <button
          className={`round-btn ${!voiceAvailable || audioMode === 'muted' ? '' : audioMode === 'alerts' ? 'alerts' : 'on'}`}
          onClick={() => { if (voiceAvailable) props.onCycleAudio(); }}
          // `aria-disabled`, not `disabled`. The whole reason this control exists
          // in its unavailable form is so it "explains itself" — but a `disabled`
          // button is removed from the tab order, so the explanation in its
          // accessible name could never be reached. It had to stay focusable to
          // do the one job it was designed for.
          aria-disabled={!voiceAvailable}
          aria-label={!voiceAvailable
            ? 'Voice guidance unavailable on this device'
            : audioMode === 'muted'
              ? 'Unmute voice guidance'
              : audioMode === 'alerts'
                ? 'Voice guidance: alerts only'
                : 'Mute voice guidance'}
          title={!voiceAvailable
            ? 'Voice guidance unavailable on this device'
            : audioMode === 'on'
              ? 'Voice: on — tap for alerts only'
              : audioMode === 'alerts'
                ? 'Voice: alerts only — tap to mute'
                : 'Voice: muted — tap for all guidance'}
        >
          {muted || !voiceAvailable
            ? <IconMute size={ICON.primary} />
            : audioMode === 'alerts'
              ? <IconWarning size={ICON.primary} />
              : <IconSound size={ICON.primary} />}
        </button>
        {/*
          The Report pill, at the foot of the lane — Google Maps' own floating
          "Report" sits under its column of discs in exactly this spot, and it
          is where a thumb rests on either hand. The amber warning glyph is
          what the badge counts: reports the trip has collected so far.
        */}
        <button
          className={`report-pill ${props.reportOpen ? 'on' : ''}`}
          onClick={props.onToggleReport}
          aria-expanded={props.reportOpen}
          aria-label={reportLabel}
        >
          <IconWarning size={ICON.secondary} />
          <span style={T.body3}>Report</span>
          {props.reports > 0 && <span className="btn-badge" aria-hidden="true">{props.reports}</span>}
        </button>
      </div>
      )}

      {/*
        One small sign at the bottom left, where Google Maps puts the speed
        limit: the connectivity chip, the layer name and the traffic state. It
        is the map's own metadata, and this is the slot a driver already reads
        for "what is the state of the road I am on" — so "what is the state of
        the map I am looking at" belongs beside it rather than in a card in the
        instruction's lane.

        Hidden while the layers panel is open: the panel names every layer, and
        two copies of the same sentence on a phone-sized screen is noise.

        A *sibling* of the control lane, not a child of it — the lane is
        `position: absolute`, so a child would be clipped by it (measured at
        1280x720 when the status line vanished entirely); this is positioned
        against `.nav-root` like every other floating piece on this screen.
      */}
      {!sheetOpen && (
        <div className="nav-status" role="status">
          {!online && <span className="offline-chip">No signal</span>}
          {online && degraded && <span className="offline-chip warn">Local route</span>}
          <span style={T.body3m}>{props.layerName}</span>
          {statusDetail && (
            <span style={{ ...T.body3, color: ink.secondary }}>{statusDetail}</span>
          )}
        </div>
      )}

      {props.layersOpen && (
        <NavPanel
          layer={props.layer}
          options={props.layers}
          onPick={props.onPickLayer}
          onClose={props.onCloseLayers}
          onCheckTraffic={props.onCheckTraffic}
          checking={props.traffic.status === 'probing'}
          canCheckTraffic={props.route.engine === 'valhalla' && props.traffic.status !== 'probing'}
        />
      )}

      {props.reportOpen && (
        <ReportPanel
          reports={props.reports}
          onPick={props.onReport}
          onClose={props.onToggleReport}
        />
      )}

      {props.tripMenuOpen && (
        <TripMenu
          onSteps={() => { props.onToggleTripMenu(); props.onSteps(); }}
          onOverview={() => { props.onToggleTripMenu(); props.onOverview(); }}
          onLayers={props.onToggleLayers}
          onZoom={props.onZoom}
          onClose={props.onToggleTripMenu}
        />
      )}

      {/*
        The bottom sheet — Google Maps' navigation sheet: a grab handle, the
        exit circle on the left, the trip's two numbers in the middle (the
        duration in the accent, the distance and arrival clock under it), and
        the route-options circle on the right. The labelled rail that used to
        live here — Search, Steps, Report, Exit — is what made this screen read
        as an app toolbar; every one of those actions still exists, on the lane
        and in the trip options menu, in the places Google Maps puts them.
      */}
      <div className="nav-bottom">
        <div className="sheet-grab" aria-hidden="true" />
        <button className="sheet-btn" onClick={props.onExit} aria-label="Exit navigation">
          <IconClose size={ICON.primary} />
        </button>
        {/*
          The duration leads and never shrinks: it is the number a driver reads
          first. Under it, one line carrying the distance to the destination and
          the arrival clock, as Google Maps writes it ("25 km • 10:06 AM") —
          the two facts the old strip split into blocks and captions.
        */}
        <div className="sheet-eta">
          <div className="eta-value" style={T.body1m}>{formatDuration(remainingSec)}</div>
          <div className="eta-label" style={T.sub3}>
            {formatDistance(remainingM, units)} • {formatClock(new Date(Date.now() + remainingSec * 1000))}
          </div>
        </div>
        <button
          className={`sheet-btn ${props.tripMenuOpen ? 'on' : ''}`}
          onClick={props.onToggleTripMenu}
          aria-expanded={props.tripMenuOpen}
          aria-label="Trip options"
          title="Trip options — steps, overview, map layers, zoom"
        >
          <IconOverview size={ICON.primary} />
        </button>
      </div>
    </div>
  );
}

/** Valhalla-backed guidance: real maneuvers, instructions and road shields. */
export interface GuidanceModel {
  active: ValhallaManeuver;
  next: ValhallaManeuver;
  distToNext: number;
  remainingM: number;
  totalM: number;
  steps: LegStep[];
  travelled: LatLng[];
}

/** Offline-graph guidance: turn shapes inferred from bearing changes. */
export interface LocalGuidanceModel {
  snap: { index: number; dist: number; point: LatLng };
  remainingM: number;
  totalM: number;
  steps: LegStep[];
  travelled: LatLng[];
  idx: number;
  /**
   * The turn ahead of the driver, and how far along the line to it.
   *
   * Present so the maneuver banner has something real to show on an offline
   * route. `null` at the end of the route, which is correct: there is no next
   * turn, and "arriving" is what the banner should say.
   */
  nextStep: LegStep | null;
  distToNext: number;
  /**
   * The route is too coarse for the inference to look at any window of it.
   *
   * Fewer than 17 vertices, and the sampler needs 8 either side of each candidate.
   * Distinct from "the inference ran and found no turns", and the Steps screen
   * says which happened rather than implying the engine cannot help.
   */
  tooSparseToInfer: boolean;
}

/* ----------------------------- NavPanel ---------------------------- */

/**
 * The layers the map can be showing.
 *
 * Every option states what it is doing and, when it cannot be used, exactly
 * why — a greyed-out row with a reason is the honest alternative to a toggle
 * that silently does nothing, or to an option that lies about what it draws.
 */
function NavPanel(props: {
  layer: LayerId;
  options: LayerOption[];
  onPick: (id: LayerId) => void;
  onClose: () => void;
  onCheckTraffic: () => void;
  checking: boolean;
  canCheckTraffic: boolean;
}) {
  // Only on the mount that follows the sheet being opened, so a re-render does
  // not yank focus back to the top of the list mid-interaction.
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Map layers"
      ref={(el) => {
        // Focus enters the sheet so the arrow keys below have somewhere to start,
        // and so Escape's dismissal is heard by the sheet rather than by whatever
        // was focused behind it. Previously the trigger kept focus, which meant
        // the sheet was never announced as a dialog and Tab walked out of it into
        // the map canvas on the next stop.
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Map layers</h2>
        {/* Re-asking is a header action, not a row: it keeps the panel short
            enough to clear the maneuver banner on a head unit. */}
        {props.canCheckTraffic && (
          <button
            className="icon-btn"
            onClick={props.onCheckTraffic}
            disabled={props.checking}
            aria-label="Ask the routing provider for traffic data again"
          >
            <IconRefresh size={ICON.secondary} />
          </button>
        )}
        <button className="icon-btn" onClick={props.onClose} aria-label="Close map layers">
          <IconClose size={ICON.secondary} />
        </button>
      </div>

      <div className="layer-list" role="radiogroup" aria-label="Map layer">
        {props.options.map((o) => (
          /*
            A radio, not a toggle button.

            The layer list is mutually exclusive — "Default" and "Traffic" are
            alternatives, not switches — and it was exposed as five independent
            `aria-pressed` toggles, which tells a screen-reader user that any
            combination is available and that arrow keys do nothing. The Engines
            screen already got this right with `role="radiogroup"`; this is the
            same problem, on a different screen, in the same codebase.

            `aria-disabled` rather than `disabled`. `disabled` removes a control
            from the tab order and from the focus path, so the sentence explaining
            *why* an option is unavailable — the thing the row was written to
            communicate — is unreachable by keyboard and inaudible to assistive
            technology. `aria-disabled` keeps it focusable and describable while
            the click is refused, which is the behaviour the row's copy promises.
          */
          <button
            key={o.id}
            role="radio"
            aria-checked={o.id === props.layer}
            className={`layer-row ${o.id === props.layer ? 'on' : ''} ${o.available ? '' : 'unavailable'}`}
            onClick={() => { if (o.available) props.onPick(o.id); }}
            aria-disabled={!o.available}
            aria-label={`${o.label} map layer. ${o.detail}`}
          >
            <span className="layer-text">
              <span style={T.body3m}>{o.label}</span>
              <span style={{ ...T.body3, color: o.available ? ink.secondary : ink.tertiary }}>
                {o.detail}
              </span>
            </span>
            <span aria-hidden="true" className={`radio ${o.id === props.layer ? 'on' : ''}`} />
          </button>
        ))}
      </div>
    </div>
  );
}

/* ---------------------------- ReportPanel --------------------------- */

/**
 * What can be reported, and what reporting does.
 *
 * The sheet says out loud that a report is marked **locally**: there is no
 * server in this app, and a "Report" button that implies one is a lie with a
 * safe-looking answer. The mark is real — it lands on the map at the driver's
 * position and stays for the trip — which is the part that is useful without a
 * network: "where was that hazard" answered by the map itself.
 */
const REPORT_KINDS: { kind: string; icon: React.ReactNode; detail: string }[] = [
  { kind: 'Crash', icon: <IconCar size={ICON.secondary} />, detail: 'Collision ahead or on the road' },
  { kind: 'Hazard', icon: <IconWarning size={ICON.secondary} />, detail: 'Debris, an animal, a stalled car' },
  { kind: 'Speed trap', icon: <IconClock size={ICON.secondary} />, detail: 'Enforcement camera or stop' },
  { kind: 'Police', icon: <IconMessage size={ICON.secondary} />, detail: 'An officer or a checkpoint' },
  { kind: 'Road closed', icon: <IconClose size={ICON.secondary} />, detail: 'A block, a detour, roadworks' },
  { kind: 'Bad weather', icon: <IconInfo size={ICON.secondary} />, detail: 'Fog, ice, heavy rain, flooding' },
];

function ReportPanel(props: {
  reports: number;
  onPick: (kind: string) => void;
  onClose: () => void;
}) {
  // Only on the mount that follows the sheet being opened, so a re-render does
  // not yank focus back to the top of the list mid-interaction.
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Report a problem"
      ref={(el) => {
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Report a problem</h2>
        <button className="icon-btn" onClick={props.onClose} aria-label="Close report sheet">
          <IconClose size={ICON.secondary} />
        </button>
      </div>
      <div className="report-note" style={{ ...T.sub3, color: ink.secondary }}>
        Marked on the map at your position, for this trip. Nothing is uploaded —
        this app has no server to upload to.
      </div>
      <div className="layer-list" role="group" aria-label="Problem type">
        {REPORT_KINDS.map((r) => (
          <button
            key={r.kind}
            className="report-row"
            onClick={() => props.onPick(r.kind)}
            aria-label={`Report ${r.kind.toLowerCase()} — ${r.detail}`}
          >
            <span className="report-icon" aria-hidden="true">{r.icon}</span>
            <span className="layer-text">
              <span style={T.body3m}>{r.kind}</span>
              <span style={{ ...T.body3, color: ink.secondary }}>{r.detail}</span>
            </span>
          </button>
        ))}
      </div>
      {props.reports > 0 && (
        <div className="report-count" style={{ ...T.sub3, color: ink.tertiary }} role="status">
          {props.reports} report{props.reports === 1 ? '' : 's'} marked on the map.
        </div>
      )}
    </div>
  );
}

/* ----------------------------- TripMenu ---------------------------- */

/**
 * The trip options menu — what the bottom sheet's route-options button opens.
 *
 * Google Maps' sheet puts a fork button at the right of its ETA block, and what
 * hangs off it is the route-options sheet. This is the same slot. The controls
 * that no longer have room in the right lane — the turn list, the route
 * overview, the layers sheet and the zoom stepper — are its rows, which keeps
 * the lane as clean as Google's four discs while every action stays one tap
 * deeper, not gone.
 *
 * A dialog like the two panels it sits beside: focus enters on open, Escape
 * closes it (the key handler treats it as the topmost sheet), and picking a
 * row either closes the menu or, for the zoom stepper, stays open so a driver
 * can step twice.
 */
function TripMenu(props: {
  onSteps: () => void;
  onOverview: () => void;
  onLayers: () => void;
  onZoom: (dir: 'in' | 'out') => void;
  onClose: () => void;
}) {
  // Only on the mount that follows the menu being opened, so a re-render does
  // not yank focus back to the top of the list mid-interaction.
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel trip-menu"
      role="dialog"
      aria-modal="true"
      aria-label="Trip options"
      ref={(el) => {
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Trip options</h2>
        <button className="icon-btn" onClick={props.onClose} aria-label="Close trip options">
          <IconClose size={ICON.secondary} />
        </button>
      </div>
      <div className="layer-list">
        <button className="report-row" onClick={props.onSteps} aria-label="Route steps">
          <span className="report-icon" aria-hidden="true"><ManeuverIcon kind="continue" size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Steps</span>
            <span style={{ ...T.body3, color: ink.secondary }}>The turn-by-turn list for this trip</span>
          </span>
        </button>
        <button className="report-row" onClick={props.onOverview} aria-label="Route overview">
          <span className="report-icon" aria-hidden="true"><IconOverview size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Route overview</span>
            <span style={{ ...T.body3, color: ink.secondary }}>Frame the whole route on the map</span>
          </span>
        </button>
        {/*
          The label is exactly "Map layers" — `button[aria-label="Map layers"]`
          is an exact attribute selector, and `tools/ui-audit.mjs`,
          `tools/shots.mjs` and `test/screens.mjs` all reach the layers sheet
          through it. The layer's own name stays on screen in the status sign.
        */}
        <button className="report-row" onClick={props.onLayers} aria-label="Map layers">
          <span className="report-icon" aria-hidden="true"><IconLayers size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Map layers</span>
            <span style={{ ...T.body3, color: ink.secondary }}>Map detail and traffic</span>
          </span>
        </button>
        <div className="trip-zoom">
          <button className="pill-btn" onClick={() => props.onZoom('in')} aria-label="Zoom in">
            <IconPlus size={ICON.secondary} />
            <span style={T.body3}>Zoom in</span>
          </button>
          <button className="pill-btn" onClick={() => props.onZoom('out')} aria-label="Zoom out">
            <IconMinus size={ICON.secondary} />
            <span style={T.body3}>Zoom out</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------- PreviewCard --------------------------- */

function PreviewCard(props: {
  route: Route | null;
  destination: { label: string } | null;
  units: 'metric' | 'imperial';
  routing: boolean;
  error: string | null;
  /**
   * The route worked, but something along the way did not — a preferred engine
   * was unavailable and a fallback answered.
   *
   * This is *not* an error and must never be drawn as one. It used to be folded
   * into the same `error` state as a real failure, so every fallback route —
   * which is the common case, because the offline engine is the default and
   * Valhalla is the fallback — put a red card directly above the **Start**
   * button. The codebase already draws this distinction correctly on the import
   * screen (`ImportMessage` has a `tone`), and `PreviewCard` threw it away.
   */
  degraded?: string | null;
  /** Offers to save this destination as a Home/Work slot. */
  places?: Partial<Record<PlaceSlot, SavedPlace>>;
  onSetPlace?: (slot: PlaceSlot) => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
  onGo: () => void;
  onBack: () => void;
  onProvider: () => void;
}) {
  const { route, units, routing, error, degraded } = props;
  return (
    <div
      className="preview-root"
      role="dialog"
      aria-modal="true"
      aria-label="Route preview"
      aria-busy={routing}
    >
      {/*
        `aria-modal` was missing. Without it a dialog is advisory: assistive
        technology is free to treat the rest of the page as available, and it is —
        the launcher underneath is still mounted and still in the tab order, so
        Tab walked straight out of the preview and into the home screen's five
        tiles behind it. `aria-modal` is what makes the *intent* explicit; the
        inertness behind it is real because only one screen is rendered at a time.

        The heading is visually hidden because the preview card already says what
        the route is — this exists so heading navigation lands somewhere and so
        focus has an element to move to, since the card's only other control is
        the floating Back.
      */}
      <h1 ref={props.headingRef} tabIndex={-1} className="visually-hidden">Route preview</h1>
      <button className="floating-back" onClick={props.onBack} aria-label="Back">
        <IconBack size={ICON.primary} />
      </button>

      <div className="preview-card">
        {routing && (
          <div
            className="bar"
            role="progressbar"
            aria-label="Calculating route"
            aria-busy="true"
          >
            <div className="fill anim" />
          </div>
        )}
        {/*
          * `role="alert"` on the failure so it is announced, `role="status"` on
          * the fallback so it is announced without interrupting — a warning the
          * driver can still act on should not cut across whatever is being read.
        */}
        {error && <div className="error-card" role="alert">{error}</div>}
        {!error && degraded && (
          <div className="error-card warn" role="status">
            <span className="warn-dot" aria-hidden="true" />
            <span>{degraded}</span>
          </div>
        )}

        {routing && props.destination && (
          <div className="preview-dest" style={T.body1m}>{props.destination.label}</div>
        )}
        {route && !routing && (
          <>
            <div className="preview-dest" style={T.body1m}>{props.destination?.label ?? 'Destination'}</div>
            <div className="preview-rows" role="status">
              <PreviewRow label="Time" value={formatDuration(route.summary.time)} icon={<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>} />
              <PreviewRow label="Distance" value={formatDistance(route.summary.length, units)} />
              <PreviewRow
                label="Engine"
                value={
                  route.engine === 'valhalla'
                    ? 'Valhalla'
                    : route.engine === 'valhalla-local'
                      ? 'Valhalla (offline)'
                      : 'Offline .osm'
                }
              />
            </div>
            {/*
              * Saving a place is a secondary action, so it sits *below* the
              * primary pair rather than competing with it — and it only appears
              * where it means something: a route has a destination, and the
              * destination is not already that slot.
            */}
            {props.onSetPlace && (
              <div className="save-places">
                {!props.places?.home && (
                  <button className="text-btn" onClick={() => props.onSetPlace?.('home')}>
                    <IconHome size={ICON.secondary} />
                    Set as Home
                  </button>
                )}
                {!props.places?.work && (
                  <button className="text-btn" onClick={() => props.onSetPlace?.('work')}>
                    <IconGoto size={ICON.secondary} />
                    Set as Work
                  </button>
                )}
              </div>
            )}
            <div className="preview-actions">
              <button className="secondary-btn" onClick={props.onProvider}>Options</button>
              <button className="primary-btn" onClick={props.onGo}>Start</button>
            </div>
          </>
        )}
        {!route && !routing && !error && <div style={T.body3}>Choose a destination.</div>}
      </div>
    </div>
  );
}

/**
 * A label/value row on the preview card.
 *
 * `icon` was declared here and passed by a caller, but never destructured and so
 * never rendered -- the glyph the caller paid for was silently dropped. Now it
 * renders, and it is optional, so the rows that pass nothing are unaffected.
 */
function PreviewRow({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return (
    <div className="preview-row">
      {icon ? <span className="preview-row-icon">{icon}</span> : null}
      <span style={{ ...T.body3, color: ink.secondary }}>{label}</span>
      <span style={T.body3m}>{value}</span>
    </div>
  );
}

/* ---------------------------- SearchScreen -------------------------- */

/** Categories to offer, derived from what the downloaded map actually contains. */
function categoriesFor(regions: ReturnType<typeof useRegions>, dataset: OsmDataset | null) {
  const counts = new Map<string, number>();
  const gaz = regions.length ? regions.flatMap((r) => r.dataset.gaz) : (dataset?.gaz ?? []);
  for (const g of gaz) {
    if (g.cat === 'street' || g.cat === 'address' || g.cat === 'place') continue;
    counts.set(g.cat, (counts.get(g.cat) ?? 0) + 1);
  }
  const label: Record<string, string> = {
    amenity: 'Amenities', shop: 'Shops', tourism: 'Attractions', leisure: 'Leisure',
    office: 'Offices', healthcare: 'Healthcare', historic: 'Historic', craft: 'Craft',
  };
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([cat, n]) => ({ key: cat, label: label[cat] ?? cat, count: n }));
}

/* ---------------------------- search hits --------------------------- */

/**
 * One search result, and where it came from — see `search/merge.ts`.
 *
 * `source` is shown on the row as a badge. Offline hits are built from the
 * imported OSM data and cost nothing and no privacy; an online hit has been
 * round-tripped through a third-party server; a saved hit is the driver's own
 * Home/Work. Rendering them identically made provenance invisible, which
 * matters most to a user who believed they were offline — and with sources now
 * ranked against each other rather than stacked, the badge is the only thing
 * telling the driver why one row is above another.
 */
type SearchHit = RankedHit;

/**
 * A gazetteer name as the driver would write it.
 *
 * House-number entries are stored as "Main Street 123" (street first, matching
 * how OSM tags them) and nobody writes an address that way; the row should say
 * "123 Main Street". Only reformatted when the name is exactly the stored
 * street-plus-number shape, so a POI called "Studio 54" is left alone.
 */
function displayGazName(e: GazEntry): string {
  if (e.house != null && e.street && e.name === `${e.street} ${e.house}`) {
    return `${e.house} ${e.street}`;
  }
  return e.name;
}

/**
 * The row label with its matched parts emphasised.
 *
 * Ranges come from `highlightRanges` (word-boundary, abbreviation-aware).
 * Rendering them as `<mark>` means a screen reader still reads one label, and
 * the CSS gives the mark a tinted background with `color: inherit`, so the
 * emphasis cannot cost contrast.
 */
function HighlightedLabel({ label, q }: { label: string; q: string }) {
  const ranges = useMemo(() => highlightRanges(label, q), [label, q]);
  if (!ranges.length) return <>{label}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) out.push(label.slice(at, s));
    out.push(<mark className="match-hl" key={i}>{label.slice(s, e)}</mark>);
    at = e;
  });
  if (at < label.length) out.push(label.slice(at));
  return <>{out}</>;
}

/** The badge text for a source. */
const SOURCE_LABEL: Record<HitSource, string> = {
  offline: 'Offline', online: 'Online', saved: 'Saved',
};

function SearchScreen(props: {
  dataset: OsmDataset | null;
  regions: ReturnType<typeof useRegions>;
  /** Seed query from a hardware keyboard shortcut. */
  initialQuery?: string;
  onInitialQueryConsumed?: () => void;
  online: boolean;
  location: LatLng;
  mapCenter?: LatLng;
  /** Unit system, for the distance shown on every row. */
  units: 'metric' | 'imperial';
  /** Saved Home/Work: a search source of its own, and listed before typing. */
  places: Partial<Record<PlaceSlot, SavedPlace>>;
  recents: RecentSearch[];
  onClearRecents: () => void;
  onClearPlace: (slot: PlaceSlot) => void;
  /**
   * What picking a result will *do*, when it is not the usual thing.
   *
   * Arriving here from an unset Home or Work tile means the next result becomes
   * a saved place rather than a route. That is a different action with different
   * consequences, and it has to be said before the tap — the alternative is a
   * driver who saves their home and is then surprised not to be routed there.
   */
  pickHint?: string | null;
  /** This screen's heading, so a screen change can move focus onto it. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  onPick: (pos: LatLng, label: string) => void;
  onBack: () => void;
}) {
  const categories = useMemo(
    () => categoriesFor(props.regions, props.dataset),
    [props.regions, props.dataset],
  );
  const [q, setQ] = useState(props.initialQuery ?? '');
  const [bias,setBias] = useState<'me' | 'map'>('me');
  // Adopt a keyboard-seeded query whenever the screen is reopened.
  //
  // `onInitialQueryConsumed` is read through a ref rather than listed as a
  // dependency. `App` passes it as an inline arrow, so it is a new function on
  // every one of App's 1 Hz re-renders; as a dependency it re-ran this effect
  // every second, calling `setQ` with the value already in the box. React
  // bails out of an identical `setState`, so it never looped — but the effect
  // was doing nothing except re-queuing itself, which is exactly the shape that
  // becomes a real bug the moment the body grows a line.
  const consumedRef = useRef(props.onInitialQueryConsumed);
  consumedRef.current = props.onInitialQueryConsumed;
  const { initialQuery } = props;

  /**
   * Where the driver is, as a *stable* dependency.
   *
   * `props.location` is a fresh `[lon, lat]` array on every GPS fix — about
   * once a second, and with `maximumAge: 0` even while stationary. It was a
   * dependency of the search effect below, so every fix ran that effect's
   * cleanup, which is `clearTimeout(t)`, and re-armed the 250 ms debounce.
   *
   * The visible result: a search that re-armed roughly every second while
   * searching, so up to a second of every keystroke was discarded, "Searching…"
   * flickered back on, and the in-flight Nominatim request was repeatedly
   * cancelled and restarted. Results were also re-sorted against a moving
   * reference point mid-list.
   *
   * Rounding to three decimals is ~110 m at the equator — finer than the search
   * result ranking cares about, and coarse enough that GPS jitter under a
   * stopped car does not re-arm anything. The value itself is read from a ref so
   * the ranking uses the real current position rather than the rounded one.
   */
  const biasPoint = bias === 'map' ? props.mapCenter ?? props.location : props.location;
  const locationRef = useRef(biasPoint);
  locationRef.current = biasPoint;
  const locationKey = `${biasPoint[0].toFixed(3)},${biasPoint[1].toFixed(3)}`;
  useEffect(() => {
    if (initialQuery) {
      setQ(initialQuery);
      consumedRef.current?.();
    }
  }, [initialQuery]);
  // A category chip filters the gazetteer by tag category. It is deliberately
  // not a text query: searching the literal word "city" matches no place names.
  const [cat, setCat] = useState<string | null>(null);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /**
   * The term that was actually searched for, as opposed to what is in the box.
   *
   * The empty state needs the difference: with only `q` to go on, typing a
   * single character would claim "no matches for 'c'" before a search had run
   * at all.
   */
  const [searchedTerm, setSearchedTerm] = useState('');

  /** Enter picks the top result, which is what every other map app does. */
  const onSubmitFirstResult = () => {
    const top = results[0];
    if (top) props.onPick(top.pos, top.label);
  };

  /**
   * The correction for a query that found nothing: one bounded-edit scan of
   * the gazetteer names, run only on the zero-result path — which used to be a
   * dead end with a hint card on it.
   *
   * State rather than `useMemo` because the scan comes with the search engine,
   * which loads on demand — and a render must not wait for either.
   */
  const [suggestion, setSuggestion] = useState<string | null>(null);
  useEffect(() => {
    if (!searchedTerm || busy || results.length) {
      setSuggestion(null);
      return;
    }
    let cancelled = false;
    void import('./search/gaz').then(({ suggestName }) => {
      const gaz = props.regions.length
        ? props.regions.flatMap((r) => r.dataset.gaz)
        : (props.dataset?.gaz ?? []);
      const s = suggestName(gaz, searchedTerm);
      if (!cancelled) setSuggestion(s);
    });
    return () => {
      cancelled = true;
    };
    // `props.location` is deliberately absent: a suggestion that re-scanned the
    // gazetteer on every GPS fix is a scan a second, forever.
  }, [searchedTerm, busy, results.length, props.regions, props.dataset]);

  /**
   * Saved Home/Work. A search source in its own right (see the effect above)
   * and listed before typing: half of all searches are for somewhere the
   * driver has already been, and two of those are one tap away.
   */
  const savedRows = useMemo(() =>
    (Object.entries(props.places) as [PlaceSlot, SavedPlace][]).map(([slot, p]) => ({
      slot,
      label: p.label,
      sub: slot === 'home' ? 'Home' : 'Work',
      pos: p.pos as LatLng,
      source: 'saved' as const,
      score: 0,
    })), [props.places]);

  /**
   * Arrow keys walk the result rows; ArrowUp past the first returns to the
   * search box. Rows are real buttons, so Enter and Tab already work — this
   * only supplies the arrow movement a list implies (WAI-ARIA's listbox
   * pattern), without taking focus management away from the platform.
   */
  const rowKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    const rows = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('button.result-row'),
    );
    if (!rows.length) return;
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      (rows[at + 1] ?? rows[rows.length - 1]).focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (at > 0) rows[at - 1].focus();
      else document.querySelector<HTMLInputElement>('.inline-search input')?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      rows[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      rows[rows.length - 1].focus();
    }
  };

  useEffect(() => {
    // Category browse: every entry with that tag, nearest first.
    if (cat) {
      const gaz = props.regions.length
        ? props.regions.flatMap((r) => r.dataset.gaz)
        : (props.dataset?.gaz ?? []);
      const near = locationRef.current;
      const hits: SearchHit[] = gaz
        .filter((g) => g.cat === cat)
        .map((g) => ({
          label: displayGazName(g),
          identity: g.id,
          sub: searchContext(g),
          typeIcon: searchType(g).icon,
          pos: [g.lon, g.lat] as LatLng,
          source: 'offline' as const,
          score: 0,
        }))
        .sort((a, b) =>
          haversineM(a.pos[0], a.pos[1], near[0], near[1]) -
          haversineM(b.pos[0], b.pos[1], near[0], near[1]))
        .slice(0, 20);
      setResults(mergeHits(hits));
      setBusy(false);
      return;
    }
    const term = q.trim();
    // Every early return below has to clear `busy`. It used to return without
    // doing so, so backing out of a query mid-flight — "Ca" then "C" — left the
    // screen saying "Searching…" with no results and no way out but typing a new
    // two-character query.
    if (term.length < 2) { setResults([]); setBusy(false); setErr(null); setSearchedTerm(''); return; }
    let cancelled = false;
    // The in-flight Nominatim request, aborted when the query is superseded.
    // The `cancelled` flag kept stale *answers* off the screen, but the request
    // itself ran to completion — costing the shared 1 req/s throttle budget on
    // answers nobody would see. Aborting is also what keeps a fast typist from
    // queueing four dead requests behind one live one.
    const aborted = new AbortController();
    const here = locationRef.current;
    const t = setTimeout(async () => {
      setBusy(true); setErr(null);
      setSearchedTerm(term);

      // The search engine — matcher, token index, cross-source scoring — loads
      // here, not at boot. Nothing searches until someone types, and the entry
      // bundle (parsed on the main thread before the app is interactive) should
      // not carry a matcher for a query that may never come. First use pays one
      // module load; after that it is the same instance.
      const [gaz, merge, all] = await Promise.all([
        import('./search/gaz'),
        import('./search/merge'),
        import('./search/all'),
      ]);
      if (cancelled) return;
      const query = gaz.parseQuery(term);

      // Distance on every row, in the driver's units: "1.2 km · street" answers
      // "which of these two Fifth Avenues" before the tap, not after.
      const dist = (pos: LatLng) =>
        formatDistance(haversineM(here[0], here[1], pos[0], pos[1]), props.units);

      // Offline gazetteer first — instant, no network. Matching, fuzzy
      // tolerance and ranking all live in `search/gaz.ts`, one engine shared
      // with the multi-region search.
      // With more than one region loaded, search every gazetteer and label the
      // result with its region, otherwise a hit in the "other" province looks
      // identical to one underfoot.
      const multi = props.regions.length > 1;
      const localHits: SearchHit[] = multi
        ? all.searchAll(regionLib, term, here, 20).map((h) => ({
            label: displayGazName(h.entry),
            identity: h.entry.id,
            sub: `${searchContext(h.entry,h.regionName)}${SEP}${dist([h.entry.lon,h.entry.lat])}`,
            typeIcon: searchType(h.entry).icon,
            pos: [h.entry.lon, h.entry.lat] as LatLng,
            source: 'offline' as const,
            score: h.score,
          }))
        : gaz.scoreGazetteer(props.dataset?.gaz ?? [], term, here, 12).map((h) => ({
            label: displayGazName(h.entry),
            identity: h.entry.id,
            sub: `${searchContext(h.entry,props.regions[0]?.name)}${SEP}${dist([h.entry.lon, h.entry.lat])}`,
            typeIcon: searchType(h.entry).icon,
            pos: [h.entry.lon, h.entry.lat] as LatLng,
            source: 'offline' as const,
            score: h.score,
          }));

      // The driver's own saved places rank on the same scale, with an intent
      // boost (see `search/merge.ts`): searching "home" is their home before it
      // is a furniture shop across town — and when the query does not touch a
      // saved label at all, it is not in the list.
      const savedHits: SearchHit[] = [];
      if (query) {
        for (const [slot, p] of Object.entries(props.places) as [PlaceSlot, SavedPlace][]) {
          const s = merge.scoreSavedHit(query, p.label, p.pos, here);
          if (s != null) {
            savedHits.push({
              label: p.label,
              sub: slot === 'home' ? 'Home' : 'Work',
              pos: p.pos,
              source: 'saved' as const,
              score: s,
            });
          }
        }
      }

      // One ranked list across sources, duplicates collapsed (`search/results.ts`).
      if (!cancelled) setResults(mergeHits(localHits, savedHits));

      // Enrich with Nominatim when there's a network. Online hits are scored on
      // the same scale and *merged*, not appended — the two lists used to be
      // concatenated offline-first, so an exact online match could never
      // surface above a weak offline one. The row's badge still says which
      // server the hit came from; only the ordering is unified.
      if (props.online) {
        try {
          const places = await searchPlaces(term, { near: here, limit: 8, signal: aborted.signal });
          if (!cancelled && query) {
            const extra = places.map((p: Place) => ({
              label: p.name,
              sub: [p.displayName.split(',').slice(1, 3).join(',').trim(), dist([p.lon, p.lat])]
                .filter(Boolean).join(SEP),
              pos: [p.lon, p.lat] as LatLng,
              source: 'online' as const,
              score: merge.scoreOnlineHit(query, p.name, p.importance, [p.lon, p.lat], here),
            }));
            setResults(mergeHits(localHits, savedHits, extra));
          }
        } catch (e) {
          // A superseded request is not a failure to apologise for: the newer
          // query is already on screen, and the card would describe a problem
          // the driver cannot see and did not cause.
          if (!cancelled && (e as Error).name !== 'AbortError') {
            setErr('Online search unavailable — showing offline results only.');
          }
        }
      }
      if (!cancelled) setBusy(false);
    }, 250);
    return () => { cancelled = true; aborted.abort(); clearTimeout(t); };
    // `props.location` is intentionally NOT a dependency and `locationKey` is
    // its stand-in; the body reads the live value from `locationRef`. Adding
    // `props.location` here is exactly the bug this note exists to prevent — see
    // `locationKey` above — and `test/audit-regressions.spec.ts` asserts the raw
    // array stays out of this dependency list. (The list is complete without a
    // lint suppression now, which is itself worth keeping true.)
  }, [q, cat, props.dataset, props.online, locationKey, props.regions, props.places, props.units, locationRef, bias]);

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={props.onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        {/*
          * The screen's heading.

          * The app bar here held a back button and the search field and nothing
          * else, so navigating by heading skipped this screen entirely — and the
          * field carries `autoFocus`, which meant focus arrived somewhere the
          * user had not chosen. It is `visually-hidden` because a visible
          * "Search" above a search box is noise; it is still the name of the
          * screen, the first thing heading navigation lands on, and what focus
          * moves to.
        */}
        <h1 ref={props.headingRef} tabIndex={-1} className="visually-hidden">Search</h1>
        {/*
         * A real form, so Enter submits. It was a div, which made Enter a
         * complete no-op: typing a full street name and pressing the keyboard's
         * search key did nothing at all.
         */}
        <form
          className="inline-search"
          role="search"
          onSubmit={(e) => { e.preventDefault(); onSubmitFirstResult(); }}
        >
          <IconSearch size={ICON.secondary} color={ink.secondary} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              // ArrowDown leaves the box for the first row: the list of
              // results is what the arrows are *for*, and the alternative —
              // ArrowDown moving the caret to the end of the query — is never
              // what a driver pressing it wants.
              if (e.key === 'ArrowDown') {
                const first =
                  document.querySelector<HTMLButtonElement>('.search-results button.result-row');
                if (first) {
                  e.preventDefault();
                  first.focus();
                }
              }
            }}
            placeholder="Search places, streets, addresses"
            aria-label="Search places, streets and addresses"
            enterKeyHint="search"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            style={{ ...T.body1, background: 'transparent', border: 'none', outline: 'none', color: ink.primary }}
          />
          {q && (
            <button
              type="button"
              className="search-clear"
              onClick={() => {
                setQ('');
                setResults([]);
                setBusy(false);
                // The empty state keys off `searchedTerm`, not `q`: without
                // this, clearing the box re-answered the query that was just
                // erased — "No matches for 'xy'", with an empty box.
                setSearchedTerm('');
                setErr(null);
              }}
              aria-label="Clear search"
            >
              <IconClose size={ICON.secondary} />
            </button>
          )}
        </form>
      </div>

      <div className="search-results">
        <div className="seg" aria-label="Search location bias">
          <button className={bias === 'me' ? 'on' : ''} aria-pressed={bias === 'me'} onClick={() => setBias('me')}>Search near me</button>
          <button className={bias === 'map' ? 'on' : ''} aria-pressed={bias === 'map'} onClick={() => setBias('map')}>Near map</button>
        </div>
        {err && <div className="hint-card" role="status">{err}</div>}
        {props.pickHint && (
          <div className="hint-card pick-hint" role="status">
            <IconInfo size={ICON.secondary} />
            <span>{props.pickHint}</span>
          </div>
        )}
        {!props.regions.length && (
          <div className="hint-card">No offline map loaded — import an .osm file for offline search.</div>
        )}
        {props.regions.length > 1 && (
          <div className="hint-card">
            Searching {props.regions.length} downloaded regions. Results show which region each is in.
          </div>
        )}
        {cat && (
          <div className="result-row">
            <span className="result-text">
              <span style={T.body3m}>Browsing {categories.find((c) => c.key === cat)?.label ?? cat}</span>
              <span style={{ ...T.sub3, color: ink.secondary }}>{results.length} nearby</span>
            </span>
            <button className="chip" onClick={() => setCat(null)}>Clear</button>
          </div>
        )}
        {/*
         * The three states have to be told apart, or the screen is lying:
         * still searching, searched and found nothing, and not searching at all.
         * Previously only the first rendered, so ten of twenty-four query shapes
         * — a typo, a house number, a category word — produced a completely blank
         * black screen indistinguishable from a hang.
         *
         * The empty state now *does* something: when the query is close to a
         * real name ("calgry" -> "Calgary") it offers it, because the most
         * common cause of zero results is one dropped letter and the fix
         * should not require the driver to see it.
         */}
        <div aria-live="polite" aria-busy={busy}>
          {busy && !results.length && !cat && (
            <div style={{ ...T.body3, color: ink.secondary }} role="status">Searching…</div>
          )}
          {busy && results.length > 0 && !cat && (
            <div style={{ ...T.body3, color: ink.secondary }} role="status">Searching…</div>
          )}
          {!busy && !results.length && !cat && searchedTerm && (
            <div className="empty-state" role="status">
              <div style={T.body3m}>No matches for “{searchedTerm}”</div>
              {suggestion && (
                <button
                  type="button"
                  className="chip suggestion-chip"
                  onClick={() => { setQ(suggestion); setSearchedTerm(''); }}
                >
                  Did you mean “{suggestion}”?
                </button>
              )}
              <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
                {props.regions.length || props.dataset
                  ? 'Try fewer words, a street name without the house number, or a nearby category.'
                  : 'Search needs an imported .osm map. Import one to search offline.'}
              </div>
            </div>
          )}
        </div>
        {/*
          A real list, for the same reason the turn list is one: these rows were
          bare buttons, so a screen-reader user heard an unnumbered run of hits
          and could not ask how many there were or jump to the fifth. Search is
          the app's primary interaction and this is its result count — the one
          number a driver reads to decide whether to keep typing.

          It wraps only the rows: the cards above it are status and guidance, not
          results, and a `<ul>` containing them would report a count that includes
          them.
        */}
        {results.length > 0 && (
        <ul
          className="result-list"
          aria-label={`${results.length} search result${results.length === 1 ? '' : 's'}`}
          onKeyDown={rowKeys}
        >
        {results.map((r, i) => (
          <li key={`${r.source}-${r.label}-${i}`}>
          <button className="result-row" onClick={() => props.onPick(r.pos, r.label)}>
            <span className="result-icon"><SearchTypeIcon kind={r.typeIcon} size={ICON.secondary} /></span>
            <span className="result-text">
              <span style={T.body3m}><HighlightedLabel label={r.label} q={searchedTerm} /></span>
              <span style={{ ...T.sub3, color: ink.secondary }}>{r.sub}</span>
            </span>
            {/*
              The badge and the chevron travel together, as one trailing cluster.

              Where the row came from matters, and with sources now ranked
              against each other it matters more than before: the badge is the
              only thing saying why this row is above that one — an online hit
              has been round-tripped through a third-party geocoder, a saved hit
              is the driver's own, a local one is neither.

              They were two independent flex children, each holding its share of
              the row for ever, which at 412px left the title about 108px wide and
              forced every result name onto two lines. One wrapper lets the pair
              drop to its own line as a unit at narrow widths -- `.result-row` is
              already `flex-wrap: wrap` for exactly this -- so the title keeps the
              full width of the row instead of paying rent to two small glyphs.
            */}
            <span className="result-tail">
              <span className={`source-tag ${r.source}`}>{SOURCE_LABEL[r.source]}</span>
              <IconChevronRight size={ICON.secondary} color={ink.tertiary} />
            </span>
          </button>
          </li>
        ))}
        </ul>
        )}
        {/*
          Saved places, before typing. They are also a search source (the
          effect above ranks them with the rest), but half of all searches are
          for somewhere the driver has already been — Home and Work should not
          need a query at all.
        */}
        {!q && !cat && savedRows.length > 0 && (
          <>
            <div className="section-head" style={{ ...T.body3m, marginTop: DP.P4 }}>Saved</div>
            <ul className="result-list" aria-label="Saved places" onKeyDown={rowKeys}>
              {savedRows.map((r) => (
                <li key={r.slot} className="saved-row-wrap">
                  <button className="result-row" onClick={() => props.onPick(r.pos, r.label)}>
                    <span className="result-icon"><IconPin size={ICON.secondary} /></span>
                    <span className="result-text">
                      <span style={T.body3m}>{r.label}</span>
                      <span style={{ ...T.sub3, color: ink.secondary }}>{r.sub}</span>
                    </span>
                    <span className="result-tail">
                      <span className={`source-tag ${r.source}`}>{SOURCE_LABEL[r.source]}</span>
                      <IconChevronRight size={ICON.secondary} color={ink.tertiary} />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => props.onClearPlace(r.slot)}
                    aria-label={`Clear ${r.sub}`}
                    title={`Clear ${r.sub}`}
                  >
                    <IconClose size={ICON.secondary} />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {!q && !cat && props.recents.length > 0 && (
          <>
            <div className="section-head-row">
              <div style={T.body3m}>Recent</div>
              <button type="button" className="recents-clear" onClick={props.onClearRecents} aria-label="Clear recent searches">Clear</button>
            </div>
            <ul className="result-list" aria-label="Recent searches" onKeyDown={rowKeys}>
              {props.recents.map((r) => (
                <li key={`${r.label}-${r.pos[0].toFixed(4)}-${r.pos[1].toFixed(4)}`}>
                  <button className="result-row" onClick={() => props.onPick(r.pos, r.label)}>
                    <span className="result-icon"><IconClock size={ICON.secondary} /></span>
                    <span className="result-text">
                      <span style={T.body3m}>{r.label}</span>
                      <span style={{ ...T.sub3, color: ink.secondary }}>
                        {formatDistance(haversineM(props.location[0], props.location[1], r.pos[0], r.pos[1]), props.units)}
                      </span>
                    </span>
                    <span className="result-tail">
                      <IconChevronRight size={ICON.secondary} color={ink.tertiary} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {!q && !cat && categories.length > 0 && (
          <>
            <div className="section-head" style={{ ...T.body3m, marginTop: DP.P4 }}>Browse</div>
            <div className="chip-row">
              {categories.map((c) => (
                <button key={c.key} className="chip" onClick={() => { setCat(cat === c.key ? null : c.key); setQ(''); }}>
                  {c.label}
                  <span style={{ ...T.sub3, color: ink.secondary, marginLeft: 8 }}>{c.count}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {!q && (
          <div className="hint-card" style={{ marginTop: DP.P4 }}>
            <div style={T.body3m}>Try</div>
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              street names, “123 Main St”, park or shop names
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------- StepsScreen --------------------------- */

function StepsScreen({
    steps, onBack, inferred, engineLabel, tooSparseToInfer, destination, headingRef,
}: {
  steps: LegStep[];
  onBack: () => void;
  /**
   * True when these steps were inferred from bearing changes rather than
   * supplied by a routing engine. That is a materially weaker instruction set,
   * and the list says so rather than presenting it as authoritative.
   */
  inferred?: boolean;
  /** The engine that produced the route, for the same reason. */
  engineLabel?: string | null;
  /**
   * The offline route was too coarse to infer any turns from.
   *
   * §3.19's deferred item: the empty state was correct but for the wrong stated
   * reason, telling the driver their engine cannot supply guidance when what
   * actually happened is that this route has too few points to read turns from.
   */
  tooSparseToInfer?: boolean;
  /** Names the final row, which is the one a driver scans for. */
  destination?: { label: string } | null;
  /** This screen's heading, focused on arrival. */
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Route steps</h1>
      </div>
      {/*
        An ordered list, so the count and the position are reported. These rows
        were bare `<div>`s in a `<div>`, so a screen-reader user heard an
        unnumbered run of instructions with no way to ask "how many are left?" or
        jump to the fourth — which is the entire way a turn list is navigated.
        A real `<ol>`/`<li>` is used rather than `role="list"`, because it is what
        a browser's own list-navigation keys act on.
      */}
      <ol className="search-results" aria-label="Turn-by-turn instructions">
        {/*
          The empty-state copy used to say "Import an .osm file or use a Valhalla
          provider" — advice for a user who had just imported a map and was
          navigating with the offline engine. The reason it is empty is the
          *engine*, not a missing map, so that is what it now says.
        */}
        {steps.length === 0 && (
          <div className="hint-card">
            <div style={T.body3m}>No turn-by-turn instructions for this route</div>
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {stepsEmptyReason({ inferred: !!inferred, tooSparseToInfer: !!tooSparseToInfer, engineLabel })}
            </div>
          </div>
        )}
        {/*
          Inferred guidance is labelled. Comparing an offline route against
          Valhalla over the same origin and destination found three of seven real
          maneuvers missed, one invented, and one direction reversed — so an
          unlabelled list of inferred turns reads as authoritative when it is
          guesswork. `aria-live` is deliberately absent: the list does not change
          while it is open.
        */}
        {steps.length > 0 && inferred && (
          <div className="hint-card warn" role="note">
            <div style={T.body3m}>Estimated from the road shape</div>
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {engineLabel
                ? `${engineLabel} does not supply turn-by-turn guidance, so these steps are inferred from where the road bends. `
                : 'These steps are inferred from where the road bends rather than from real instructions. '}
              Treat them as a rough guide, not as directions.
            </div>
          </div>
        )}
        {steps.map((s, i) => (
          <li key={i} className="result-row">
            <span className="result-icon"><ManeuverIcon kind={s.icon} size={ICON.secondary} /></span>
            <span className="result-text">
              <span style={T.body3m}>{s.title}</span>
              <span style={{ ...T.sub3, color: ink.secondary }}>
                {s.shield ? `Exit ${s.shield}${SEP}` : ''}{s.distanceLabel}
              </span>
            </span>
          </li>
        ))}
        {/*
          * The trip's end, as a row.
          *
          * Every other list of directions in the world ends with "You have
          * arrived" — Google Maps, Apple Maps, every paper route card. This one
          * stopped at the last turn, so the list gave no way to confirm where
          * the trip was *going*, only how to drive the part before it. The
          * destination is already known here (`props` below), so the last row is
          * free and it is the row a driver scans for.
        */}
        {destination && steps.length > 0 && (
          <li className="result-row arrival-row">
            <span className="result-icon"><IconPin size={ICON.secondary} /></span>
            <span className="result-text">
              <span style={T.body3m}>Arrive at {destination.label}</span>
              <span style={{ ...T.sub3, color: ink.secondary }}>Destination</span>
            </span>
          </li>
        )}
      </ol>
    </div>
  );
}

/* --------------------------- EnginesScreen -------------------------- */

/**
 * The engine control and trace surface.
 *
 * Two jobs, deliberately on one screen. Choosing an engine is a setting, but the
 * consequence of that choice — which engine actually answered the last route, and
 * what became of the others — is a fact about a past event, and a driver
 * debugging "why was this route slow" needs both without navigating between them.
 */
function EnginesScreen(props: {
  selection: EngineSelection;
  setSelection: (s: EngineSelection) => void;
  online: boolean;
  hasMap: boolean;
  /** At least one routing pack is installed — the pack engine's readiness fact. */
  hasPacks: boolean;
  apiKey: string; setApiKey: (v: string) => void;
  endpoint: string; setEndpoint: (v: string) => void;
  provenance: RouteProvenance | null;
  /**
   * A storage refusal for the settings written *here*.
   *
   * The API key and endpoint are saved on every change, and a refusal used to
   * surface only on the Settings screen — where the driver is not, having just
   * typed the key on this one. It is the same message in both places, because
   * it is the same failure.
   */
  storageNotice?: string | null;
  /** This screen's heading, focused on arrival. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  onBack: () => void;
}) {
  const statuses = engineStatuses(
    { endpoint: props.endpoint, apiKey: props.apiKey },
    props.hasMap,
    props.hasPacks,
  );
  const [probes, setProbes] = useState<Record<string, EngineProbe>>({});
  const [probing, setProbing] = useState<string | null>(null);
  /** The key is masked until asked for, and cleared in one deliberate tap. */
  const [showKey, setShowKey] = useState(false);
  /**
   * Endpoint validation runs *after* the field is left, not on every keystroke.
   *
   * Live validation on a URL field reports "not a valid URL" for every
   * intermediate state of typing one — `h`, `ht`, `http`, `http:/` — so the
   * field scolds the driver from the first character. The address is checked
   * when it is finished with, which is also when it is read.
   */
  const [endpointTouched, setEndpointTouched] = useState(false);

  /**
   * Run one probe and record its verdict.
   *
   * `finally` clears the spinner: the probe path is written never to throw, but
   * a spinner that depends on that promise settling is one unforeseen error
   * away from a row stuck on "Testing…" forever.
   */
  const test = async (id: EngineId) => {
    setProbing(id);
    try {
      // Probes are deliberately not cached: a stale "reachable" is worse than no
      // answer at all when the question is "is it up right now".
      const r = await probeEngine(id, { endpoint: props.endpoint, apiKey: props.apiKey }, props.hasMap, props.hasPacks);
      setProbes((p) => ({ ...p, [id]: r }));
    } finally {
      setProbing(null);
    }
  };

  const chosen = props.selection.preferred;
  const servedNow = props.provenance?.used;
  /** The chosen engine's own readiness, for the summary line above the list. */
  const chosenStatus = statuses.find((s) => s.id === chosen) ?? statuses[0];
  const readyNow = chosenStatus.ready;
  /**
   * The sentence the summary card leads with: not "which button is pressed" but
   * "what happens when you ask for a route", which is the question the selection
   * is the answer to.
   */
  const summaryLine = !readyNow
    ? `${chosenStatus.reason} — ${
        props.selection.allowFallback
          ? 'another engine will answer instead.'
          : 'routing will fail until that is fixed.'
      }`
    : props.selection.allowFallback
      ? 'If it cannot answer, another engine is tried in order, and the route is labelled with whichever one actually served it.'
      : 'If it cannot answer, the request fails — no other engine will be substituted.';
  /** `null` when the address is fine, or empty, or not the one being edited. */
  const endpointProblem =
    chosen === 'valhalla-custom' || chosen === ANY_ONLINE ? validateEndpoint(props.endpoint) : null;

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={props.onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={props.headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Engines</h1>
      </div>

        <div className="settings-body">
        {/*
          What will actually happen, in one sentence, at the top.

          The screen below is a set of controls; this is their consequence. It
          was derivable only by reading the selection and the readiness list and
          holding both in your head — and the two disagree whenever the chosen
          engine is not ready, which is exactly when the answer matters.
        */}
        <div className="engine-summary" role="status">
          <span className="engine-summary-dot" aria-hidden="true"
            style={{ background: readyNow ? semantic.ok : semantic.danger }} />
          <div>
            <div style={T.body3m}>
              {readyNow ? 'Routing with ' : 'Preferred: '}
              {chosenStatus.label}
              {!readyNow ? '' : props.selection.allowFallback ? '' : ' only'}
            </div>
            <div style={{ ...T.sub3, color: ink.secondary }}>
              {summaryLine}
            </div>
          </div>
        </div>

        {/*
          A storage refusal belongs where the write happened — see the prop.
        */}
        {props.storageNotice && (
          <div className="hint-card warn" role="status" style={{ marginTop: DP.P2 }}>
            {props.storageNotice}
          </div>
        )}

        <div className="section-head" style={T.body3m}>Route with</div>
        {/* A single-select list, exposed as such. It rendered buttons with a radio
            circle drawn in CSS and state carried in `aria-pressed`, so a screen
            reader heard a row of independent toggle-buttons rather than a group of
            mutually exclusive options. */}
        <div role="radiogroup" aria-label="Route with">
        {statuses.map((s) => (
          <button
            key={s.id}
            role="radio"
            className={`provider-row ${chosen === s.id ? 'selected' : ''}`}
            // An engine that cannot route must not be selectable. It was fully
            // live — `disabled=false`, `cursor:pointer`, full opacity — so a row
            // reading "Unavailable — no offline map loaded" could still be chosen
            // and then fail every request. The activation is refused.
            //
            // With one exception, `s.fixable`: a row that is unready only
            // because it is missing *this screen's* configuration — an API key,
            // an endpoint — must be choosable, because choosing it is what
            // reveals the fields that fix it. Without that exception the
            // Simplerouting key was unreachable: the row was disabled until the
            // key existed, and the key field existed only once the row was
            // chosen.
            //
            // `aria-disabled`, not `disabled`. `disabled` would also solve that,
            // and then throw away the row's whole purpose: it removes the control
            // from the tab order, so the sentence explaining *why* the engine is
            // unavailable — the only thing the row has to say — becomes
            // unreachable by keyboard and inaudible to assistive technology. The
            // screen read as "here are some engines, pick one", with the chosen
            // one impossible to explore.
            aria-disabled={!s.ready && !s.fixable}
            aria-checked={chosen === s.id}
            onClick={() => {
              if (!s.ready && !s.fixable) return;
              props.setSelection({ ...props.selection, preferred: s.id });
            }}
          >
            <span className={`result-icon ${s.ready ? 'ok' : ''}`}>
              {s.online ? <IconTraffic size={ICON.secondary} /> : <IconFile size={ICON.secondary} />}
            </span>
            <span className="result-text">
              <span style={T.body3m}>{s.label}</span>
              {/* State the verdict explicitly rather than leaving it to be
                  inferred from the subtitle. "Ready" and the reason it is not are
                  the two things a driver needs before choosing, and a subtitle
                  that merely describes the engine answers neither. The verdict
                  carries the colour and the reason carries the sentence. */}
              <span style={{ ...T.sub3, color: s.ready ? semantic.ok : semantic.danger }}>
                {s.ready ? `Ready — ${s.subtitle}` : `Unavailable — ${s.reason}`}
              </span>
              {servedNow === s.id && props.provenance && (
                <span style={{ ...T.sub3, color: accentNight }}>served the current route</span>
              )}
            </span>
            <span className={`radio ${chosen === s.id ? 'on' : ''}`} />
          </button>
        ))}
        </div>

        <div className="section-head" style={T.body3m}>If it cannot route</div>
        <div className="seg" role="radiogroup" aria-label="If it cannot route">
          <button
            role="radio"
            aria-checked={props.selection.allowFallback}
            className={props.selection.allowFallback ? 'on' : ''}
            onClick={() => props.setSelection({ ...props.selection, allowFallback: true })}
          >
            Use another engine
          </button>
          <button
            role="radio"
            aria-checked={!props.selection.allowFallback}
            className={!props.selection.allowFallback ? 'on' : ''}
            onClick={() => props.setSelection({ ...props.selection, allowFallback: false })}
          >
            Fail instead
          </button>
        </div>
        <div className="hint-card" style={{ marginTop: DP.P2 }}>
          <div style={{ ...T.sub3, color: ink.secondary }}>
            {props.selection.allowFallback
              ? 'Engines are tried in order and the first one that can route wins. The route is labelled with whichever engine actually answered.'
              : 'Only the engine above may answer. If it cannot route, the request fails instead of quietly using another one.'}
          </div>
        </div>

        {(chosen === 'valhalla-simplerouting' || chosen === ANY_ONLINE) && (
          <div className="field">
            <label htmlFor="api-key-input" style={{ ...T.sub2, color: ink.secondary }}>API key (Simplerouting.io)</label>
            {/*
              Masked by default. It was `type="text"`, so the secret sat in the
              DOM in plain sight — readable in a screenshot, in a screen share,
              and by anything inspecting the page — and a `password` field with
              no way to look at it is how a key gets saved with a typo in it and
              then fails at the first route. So: masked, but visible on request,
              and removable in one tap rather than by selecting and deleting.
              `autocomplete="off"` keeps it out of the browser's saved-password
              list, which is not what this is.
            */}
            <div className="field-row">
              <input
                id="api-key-input"
                type={showKey ? 'text' : 'password'}
                value={props.apiKey}
                onChange={(e) => props.setApiKey(e.target.value)}
                placeholder="sk-…"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                aria-label="API key for Simplerouting.io"
              />
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => setShowKey((s) => !s)}
                aria-pressed={showKey}
                aria-label={showKey ? 'Hide the API key' : 'Show the API key'}
              >
                {showKey ? 'Hide' : 'Show'}
              </button>
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => props.setApiKey('')}
                disabled={!props.apiKey}
                aria-label="Remove the saved API key"
              >
                Remove
              </button>
            </div>
            {/*
              Whether the key is *saved*, not merely typed. The distinction is
              real: a storage refusal happens silently to the value in the
              field, and the only place that ever said so was a different
              screen.
            */}
            <span style={{ ...T.sub3, color: props.apiKey ? semantic.ok : ink.tertiary }}>
              {props.apiKey
                ? 'Saved on this device. It is sent to Simplerouting.io and nowhere else.'
                : 'Stored on this device only. It is sent to Simplerouting.io and nowhere else.'}
            </span>
          </div>
        )}
        {(chosen === 'valhalla-custom' || chosen === ANY_ONLINE) && (
          <div className="field">
            <label htmlFor="endpoint-input" style={{ ...T.sub2, color: ink.secondary }}>Custom endpoint</label>
            <div className="field-row">
              <input
                id="endpoint-input"
                value={props.endpoint}
                onChange={(e) => props.setEndpoint(e.target.value)}
                onBlur={() => setEndpointTouched(true)}
                placeholder="http://192.168.1.10:8002"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                inputMode="url"
                aria-label="Custom Valhalla endpoint URL"
                aria-invalid={endpointTouched && endpointProblem ? true : undefined}
                aria-describedby={endpointTouched && endpointProblem ? 'endpoint-error' : undefined}
              />
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => props.setEndpoint('')}
                disabled={!props.endpoint}
                aria-label="Remove the custom endpoint"
              >
                Remove
              </button>
            </div>
            {endpointTouched && endpointProblem && (
              <span id="endpoint-error" role="alert" style={{ ...T.sub3, color: semantic.danger }}>
                {endpointProblem}
              </span>
            )}
            {endpointTouched && !endpointProblem && props.endpoint && (
              <span style={{ ...T.sub3, color: semantic.ok }}>
                Saved on this device.
              </span>
            )}
          </div>
        )}

        <div className="section-head" style={T.body3m}>Last route request</div>
        {props.provenance ? (
          <div className="hint-card">
            <div style={T.body3m}>
              Answered by {describeProvenance(props.provenance.used, props.provenance.fellBack)}
            </div>
            <div style={{ ...T.sub3, color: ink.secondary, marginBottom: DP.P2 }}>
              {props.provenance.totalMs} ms total ·{' '}
              {hasManeuvers(props.provenance.used)
                ? 'turn-by-turn available'
                : 'no turn-by-turn from this engine'}
            </div>
            {props.provenance.attempts.map((a) => (
              <div key={a.engine} style={{ ...T.sub3, color: ink.secondary, marginBottom: DP.P1 / 2 }}>
                <span
                  style={{
                    color: a.outcome === 'served'
                      ? semantic.ok
                      : a.outcome === 'not-tried'
                        ? ink.secondary
                        : a.outcome === 'skipped'
                          ? ink.secondary
                          : semantic.danger,
                  }}
                >
                  {describeAttempt(a)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="hint-card">
            <div style={{ ...T.sub3, color: ink.secondary }}>
              No route requested yet, so no engine has proven itself.
            </div>
          </div>
        )}

        <div className="section-head" style={T.body3m}>Test engines</div>
        {/*
          Each engine gets a *named* test control and its own live result.

          It was one bare "Test" button per row — six buttons with the same
          accessible name, differing only in position, which is unusable with a
          screen reader and indistinguishable in a voice-control list. And the
          result was a plain span, so the answer arrived silently.
        */}
        {statuses.map((s) => {
          const probe = probes[s.id];
          return (
            <div key={s.id} className="test-row">
              <span className="test-name" style={T.body3}>{s.label}</span>
              <span
                className="test-result"
                role="status"
                style={{
                  ...T.sub3,
                  color: !probe ? ink.tertiary : probe.ok ? semantic.ok : semantic.danger,
                }}
              >
                {!probe
                  ? 'Not tested yet'
                  : `${probe.detail}${probe.ms != null ? ` — ${probe.ms} ms` : ''}`}
              </span>
              <button
                className="pill-btn"
                onClick={() => test(s.id)}
                disabled={probing === s.id}
                aria-label={`Test ${s.label}`}
                aria-busy={probing === s.id}
              >
                {probing === s.id ? 'Testing…' : 'Test'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* --------------------------- SettingsScreen ------------------------- */

function SettingsScreen(props: {
  selection: EngineSelection; setSelection: (s: EngineSelection) => void;
  online: boolean;
  dataset: OsmDataset | null;
  regionCount: number;
  apiKey: string; setApiKey: (v: string) => void;
  endpoint: string; setEndpoint: (v: string) => void;
  units: 'metric' | 'imperial'; setUnits: (u: 'metric' | 'imperial') => void;
  avoidances: StoredAvoidances; setAvoidances: (a: StoredAvoidances) => void;
  provenance: RouteProvenance | null;
  /** Set when the browser refused to persist a setting. */
  storageNotice?: string | null;
  onBack: () => void; onImport: () => void; onRegions: () => void;
  onEngines: () => void;
  /** This screen's heading, focused on arrival. */
  headingRef?: React.Ref<HTMLHeadingElement>;
  /**
   * The position the **app** last received, so the panel can show it.
   *
   * Not a convenience. The first two versions of the simulator's browser check tried to prove
   * delivery by watching the navigation screen's distance readout move, and had to navigate
   * back and forth through three screens to do it -- brittle, and twice wrong for reasons
   * that had nothing to do with the simulator (`progressAlong` is monotonic, and
   * `placeOnRoute` ignores a position further off route than the threshold, both by design).
   *
   * A driver whose simulator "is not working" needs to know whether the simulator is producing
   * positions or the app is discarding them, and this is the line that tells them which.
   */
  simAppFix?: Fix | null;
  /**
   * The offline guidance, with the trace of how it was derived. `null` when the route came
   * from an engine that supplied its own maneuvers, because then there is nothing inferred
   * and nothing to trace.
   */
  guidanceTrace?: GuidanceTraceEntry[];
  /**
   * The route the simulator should drive, or `null` when there is none.
   *
   * `null` rather than an empty array: a simulator pointed at nothing would emit a position
   * the app tries to route to, and the resulting failure would look like a product bug.
   */
  simRoute?: LatLng[] | null;
}) {
  /**
   * Simulator state, held here rather than in the simulator module.
   *
   * A debug control that owns its own state would not re-render when the car moves, so the
   * number on screen would be the one it started at. This is the whole of the reason the
   * panel needs a subscription.
   */
  const [, setSimTick] = useState(0);
  const [simState, setSimState] = useState<SimulatorState | null>(simulatorState());
  useEffect(() => onSimulatorChange((s) => { setSimState(s); setSimTick((n) => n + 1); }), []);
  const simRunning = simulatorInstalled();
  /**
   * Whether the app has received a position *since this panel was opened*.
   *
   * `useLocation` cannot answer this — its `fix` is always populated, with a simulated
   * placeholder — so the panel does the comparison itself and holds the mount time in a ref
   * that does not move on re-render.
   */
  const simMountedAt = useRef(Date.now());
  const [, forceSimRender] = useState(0);
  useEffect(() => {
    if (!simRunning) return;
    const id = setInterval(() => forceSimRender((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [simRunning]);
  const simReceivedFix = !!props.simAppFix && props.simAppFix.ts >= simMountedAt.current;
  /**
   * The route to drive, or `null` when there is nothing to drive.
   *
   * `null` for an **empty** geometry too, not just an absent one. The guard used to be
   * `=== null`, so a route with `geometry: []` rendered a working-looking "Start" button that
   * started nothing — `startSimulator` returns `null` for a route under two points and the
   * button reads "Start" forever. §4.6's shape, in a debug control.
   *
   * `simRoute[0]!` is reached by the teleport button, which is the same case, so the guard
   * is the only thing standing between it and a crash.
   */
  const simRoute = (props.simRoute ?? []).length >= 2 ? props.simRoute! : null;

  /**
   * The route, in a ref the panel refreshes on every render.
   *
   * The simulator asks for the route on every fix, and a closure built at click time keeps
   * serving that render's array for the rest of the session — so a reroute replaced
   * `route.geometry` and the simulator went on driving the old one while the app followed the
   * new one. A ref is the only thing that is current without being rebuilt.
   */
  const simRouteRef = useRef(simRoute);
  simRouteRef.current = simRoute;
  const simFrac = simRoute && simState ? progressFraction(simState, simRoute) : 0;
  const simEmitted = simState?.emitted ?? 0;
  const simActive = simState?.active ?? [];
  const serving = props.provenance
    ? describeProvenance(props.provenance.used, props.provenance.fellBack)
    : null;
  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={props.onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={props.headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Settings</h1>
      </div>

      <div className="settings-body">
        {props.storageNotice && (
          // Only rendered when storage actually refused. A permanent warning
          // about settings not persisting would be noise in the normal case,
          // and a silent one would be a lie in the private-window case.
          <div className="hint-card warn" role="status">{props.storageNotice}</div>
        )}
        <div className="section-head" style={T.body3m}>Routing</div>
        {/*
          A *row that navigates*, not a card.

          This has always been a button and it read as a heading, because
          everything about it was static text: no chevron, no hover, nothing that
          distinguishes it from the read-only "Offline map" card directly below it
          which is a `<div>`. The subtitle says "choose an engine", so a driver
          reasonably reads it as a label and never taps it.

          A chevron and a hover state are the two cues Google Maps uses on every
          row that opens something, and they cost one element and one rule. The
          `result-tail` cluster is reused so the chevron sits on the row's right
          padding rather than wherever the text happens to end.
        */}
        <button className="hint-card settings-row" onClick={props.onEngines} style={{ textAlign: 'left', width: '100%' }}>
          <span className="settings-row-text">
            <span style={T.body3m}>
              {props.selection.preferred === ANY_ONLINE
                ? ANY_ONLINE_LABEL
                : PROVIDERS.find((p) => p.id === props.selection.preferred)?.label ?? 'Engine'}
            </span>
            <span style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {serving
                ? `Last route answered by ${serving}`
                : 'No route requested yet — choose an engine'}
            </span>
            <span style={{ ...T.sub3, color: ink.secondary }}>
              {props.selection.allowFallback
                ? 'May substitute another engine if this one cannot route'
                : 'Fails rather than substituting'}
            </span>
          </span>
          <span className="result-tail">
            <IconChevronRight size={ICON.secondary} color={ink.tertiary} />
          </span>
        </button>

        <div className="choice-row" style={{ marginTop: DP.P2 }} role="group" aria-label="Route avoidances">
          {([
            ['avoidTolls', 'Avoid tolls'],
            ['avoidHighways', 'Avoid highways'],
            ['avoidFerries', 'Avoid ferries'],
          ] as const).map(([key, label]) => {
            const on = props.avoidances[key];
            return (
              <button
                key={key}
                type="button"
                className={`choice ${on ? 'on' : ''}`}
                aria-pressed={on}
                onClick={() => props.setAvoidances({ ...props.avoidances, [key]: !on })}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* ---------------------------- drive simulator ---------------------------- */}
        {/*
          A debug control, and the reason it is here rather than buried is that it has to be
          findable by whoever is trying to reproduce a turn bug — §7 gap 6, where the
          inference is measurably wrong. It replaces the position source and is off by
          default; nothing about it is safe on a real road, so it is labelled as much.

          `installSimulator` feeds `navigator.geolocation.watchPosition`, the same seam
          Playwright's `setGeolocation` uses, so the positions travel the real
          watchPosition -> offroute -> progress -> guidance chain. Nothing in the app is
          stubbed, which is the only reason this can find reroute bugs at all.
        */}
        <div className="section-head" style={T.body3m}>Drive simulator (debug)</div>
        <div className="hint-card">
          <div style={T.body3m}>
            Replaces the GPS with a car driving a chosen route, so a turn instruction can be
            checked without going there. Off by default.
          </div>
          {simRoute === null ? (
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P2 }}>
              No route to drive yet — plan one, or preview a route, then come back.
            </div>
          ) : (
            <>
              <div className="seg" style={{ marginTop: DP.P2 }}>
                <button
                  className={simRunning ? 'on' : ''}
                  data-testid="sim-toggle"
                  onClick={() => {
                    if (simRunning) { stopSimulator(); return; }
                    startSimulator({ route: simRoute, speed: 13, jitter: 2, seed: 1 },
                      () => simRouteRef.current ?? []);
                  }}
                >
                  {simRunning ? 'Driving' : 'Start'}
                </button>
              </div>
              {simRunning && (
                <div data-testid="sim-panel" style={{ marginTop: DP.P2 }}>
                  <label style={{ ...T.sub3, display: 'block' }}>
                    {`Position along the route: ${Math.round(simFrac * 100)}%`}
                    <input
                      type="range" min={0} max={1000} value={Math.round(simFrac * 1000)}
                      data-testid="sim-scrub"
                      onChange={(e) => currentSimulator()?.scrubTo(Number(e.target.value) / 1000)}
                      style={{ width: '100%' }}
                    />
                  </label>
                  <div style={{ display: 'flex', gap: DP.P1, flexWrap: 'wrap', marginTop: DP.P2 }}>
                    <button className="pill-btn" data-testid="sim-offroute"
                      onClick={() => currentSimulator()?.fault({ kind: 'off-route', metres: 120 })}>
                      Wrong exit
                    </button>
                    <button className="pill-btn" data-testid="sim-freeze"
                      onClick={() => currentSimulator()?.fault({ kind: 'freeze', ms: 15_000 })}>
                      Lose the fix
                    </button>
                    <button className="pill-btn" data-testid="sim-stop"
                      onClick={() => currentSimulator()?.fault({ kind: 'stop', ms: 10_000 })}>
                      Stop at a light
                    </button>
                    <button className="pill-btn" data-testid="sim-teleport"
                      onClick={() => currentSimulator()?.fault({
                        kind: 'teleport',
                        to: [simRoute[0]![0] + 0.5, simRoute[0]![1] + 0.5],
                      })}>
                      Wrong side of town
                    </button>
                  </div>
                </div>
              )}
                  {/*
            The fix the app last received — and *only* once it has received one.

            `useLocation` types its `fix` as non-optional and seeds it with
            `simulatedFix()`, so this was always truthy and the "no position" branch was
            unreachable: with the simulator delivering nothing, the panel cheerfully reported
            the Calgary placeholder at 0 km/h as though it had been received from somewhere.
            An adversarial review found it, and it is exactly the failure this panel exists to
            diagnose — it was reporting a receipt that had not happened.

            So the claim is `fix.ts` newer than the panel mounted. A device fix that arrives
            independently would also satisfy it, which is honest: the panel says what the app
            has, not where it came from.
          */}
          <div data-testid="sim-app-fix" style={{ ...T.sub3, color: ink.secondary }}>
            {simReceivedFix
              ? `App received ${props.simAppFix!.pos[1].toFixed(4)}, `
                + `${props.simAppFix!.pos[0].toFixed(4)} at `
                + `${Math.round(props.simAppFix!.speed * 3.6)} km/h`
              : 'App has received no position yet'}
          </div>
          <div data-testid="sim-state" style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P2 }}>
            {`${simEmitted} fixes · ${Math.round(simFrac * 100)}% along · `}
            {`${simActive.length} active fault${simActive.length === 1 ? '' : 's'}`}
          </div>
            </>
          )}
        </div>

        {/* --------------------------- guidance trace --------------------------- */}
        {/*
          §15.5 item 38, and the thing §7 gap 6 has needed for four passes.

          The offline engine supplies no maneuvers, so every turn this app shows is
          *inferred* — and the inference missed three of seven real ones, invented one and
          reversed a direction. That was diagnosable only by reimplementing it, because a
          window it looked at and rejected left no record at all. A missing turn and a
          spurious turn look identical in the output and are opposite defects.

          So this lists every window, with the two bearings, the signed turn, what was
          chosen, and for the rejected ones what the number was against. A reviewer asking
          "why did it miss the roundabout" gets an answer rather than an argument.
        */}
        {props.guidanceTrace && (
          <div className="hint-card" style={{ marginTop: DP.P2 }}>
            <div style={T.body3m}>
              {props.guidanceTrace.length > 0
                ? `Guidance trace — ${summariseTrace(props.guidanceTrace)}`
                : 'Guidance trace — this route is too short to read turns from'}
            </div>
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {props.guidanceTrace.length > 0
                ? 'Every window the inference looked at, in route order. A window with no '
                  + 'step is one it considered and rejected.'
                : 'The inference samples every eighth point and needs eight either side, so '
                  + 'a route with fewer than 17 points has no window at all. That is a '
                  + 'different thing from looking and finding nothing, and the Steps screen '
                  + 'tells the two apart.'}
            </div>
            <div data-testid="guidance-trace" style={{ ...T.sub3, marginTop: DP.P2, maxHeight: 220, overflowY: 'auto' }}>
              {props.guidanceTrace.map((e) => (
                <div key={e.index} style={{ display: 'flex', gap: DP.P2, paddingBottom: 2 }}>
                  <span style={{ color: e.kind ? ink.primary : ink.tertiary, minWidth: 116 }}>
                    {e.kind ?? '— no step —'}
                  </span>
                  <span style={{ color: ink.secondary, minWidth: 68 }}>
                    {`${e.turn > 0 ? '+' : ''}${e.turn.toFixed(1)}°`}
                  </span>
                  <span style={{ color: ink.tertiary, flex: 1 }}>
                    {e.reason ?? `index ${e.index} · ${formatDistance(e.legMetres, props.units)}`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="section-head" style={T.body3m}>Units</div>
        <div className="seg">
          <button className={props.units === 'metric' ? 'on' : ''} onClick={() => props.setUnits('metric')}>Metric</button>
          <button className={props.units === 'imperial' ? 'on' : ''} onClick={() => props.setUnits('imperial')}>Imperial</button>
        </div>

        <div className="section-head" style={T.body3m}>Offline map</div>
        <div className="hint-card">
          <div style={T.body3m}>
            {props.dataset ? `${props.dataset.counts.ways.toLocaleString()} ways, ${props.dataset.gaz.length.toLocaleString()} places indexed` : 'No map loaded'}
          </div>
          <div style={{ ...T.sub3, color: ink.secondary, margin: `${DP.P1}px 0 ${DP.P3}px` }}>
            {props.dataset
              ? `Bounds ${props.dataset.bbox.map((v) => v.toFixed(3)).join(', ')}`
              : 'Import a .osm extract to enable offline routing and search.'}
          </div>
          <div className="region-actions">
            <button className="text-btn" onClick={props.onImport}>Import .osm or pack</button>
            <button className="pill-btn" onClick={props.onRegions}>
              Regions ({props.regionCount})
            </button>
          </div>
        </div>
        <Suspense fallback={null}><PackServiceSettings /></Suspense>
      </div>
    </div>
  );
}

/* ---------------------------- ImportScreen -------------------------- */

/**
 * The import hub — the answer to "I have a map to bring in", in the order the
 * app wants drivers to use it:
 *
 * 1. **Import a pack** — a finished pack (`.tar.gz` bundle or Valhalla `.tar`)
 *    from a file on this device, or from a pack server's completed builds.
 * 2. **Create a pack** — upload `.osm.pbf` extracts to a pack server and
 *    install the pack it builds, with the setup wizard when no server is
 *    configured yet.
 * 3. **Raw map data (deprecated)** — direct `.osm`/`.osm.pbf` import, which
 *    builds an offline graph with the deprecated router. Kept working and
 *    kept reachable, but de-emphasised and labelled for what it is.
 *
 * The hub is a view stack inside one screen rather than three screens, so the
 * back button means "up one choice" while in a sub-view and "back to the map"
 * only at the top — the same contract as before, one level deeper.
 */
function ImportScreen(props: {
  progress: BuildProgress | null;
  error: string | null;
  /** Non-fatal: the import succeeded, with a caveat worth reading. */
  warn?: string | null;
  onDismissError?: () => void;
  onDismissWarn?: () => void;
  onFile: (f: File) => void;
  /** A finished pack flow: land on the map with the region installed. */
  onInstalled: (r: Region) => void;
  onBack: () => void;
  /** This screen's heading, focused on arrival. */
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  const [view, setView] = useState<'hub' | 'import' | 'create' | 'raw'>('hub');
  const [dragging, setDragging] = useState(false);
  /**
   * A pack flow reports itself busy with the abort that would stop it. Back
   * while busy must ask first: one mis-tap used to silently cancel a
   * multi-hundred-megabyte upload with nothing on screen to say so.
   */
  const busyAbort = useRef<(() => void) | null>(null);
  const [flowBusy, setFlowBusy] = useState(false);
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  const onBusyChange = useCallback((abort: (() => void) | null) => {
    busyAbort.current = abort;
    setFlowBusy(!!abort);
  }, []);
  /** The file the user picked, named back at them while it is worked through. */
  const [pickedName, setPickedName] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /**
   * The title is focused when the view changes (the same contract `headingRef`
   * has on screen arrival), so a keyboard or screen-reader user is placed at
   * the top of the new choice rather than left where the click happened. One
   * element, two owners: the callback ref forwards to `headingRef` as well.
   */
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const setTitleRef = (el: HTMLHeadingElement | null) => {
    titleRef.current = el;
    const r = props.headingRef;
    if (typeof r === 'function') r(el);
    else if (r && typeof r === 'object') (r as React.MutableRefObject<HTMLHeadingElement | null>).current = el;
  };
  useEffect(() => { focusQuietly(titleRef.current); }, [view]);
  /**
   * The last stage reported, kept after the report stops.
   *
   * A failed import clears its progress like a finished one, and the step that
   * failed is the one that was running when it did — without this the pipeline
   * would collapse back to "Choose file" and blame the wrong step for the
   * refusal.
   */
  const [lastStage, setLastStage] = useState<string | null>(null);
  useEffect(() => {
    if (props.progress) setLastStage(props.progress.stage);
  }, [props.progress]);

  const running = !!props.progress;
  const phase = running && props.progress
    ? buildStageStep(props.progress.stage)
    : lastStage
      ? buildStageStep(lastStage)
      : 'choose';

  const pick = (f: File) => {
    setPickedName(f.name);
    props.onFile(f);
  };

  const title = view === 'import' ? 'Import a pack'
    : view === 'create' ? 'Create a pack'
    : view === 'raw' ? 'Raw map data'
    : 'Import a map';

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button
          className="icon-btn"
          onClick={() => {
            if (view === 'hub') { props.onBack(); return; }
            // A run in progress is not abandoned by a stray tap on Back.
            if (flowBusy) { setLeaveConfirm(true); return; }
            setView('hub');
          }}
          aria-label="Back"
        ><IconBack size={ICON.primary} /></button>
        <h1 ref={setTitleRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>{title}</h1>
      </div>

      <div className="settings-body">
        {leaveConfirm && (
          <div className="error-card warn" role="alert">
            <div>
              A build is in progress. Leaving cancels it on this device — the
              pack server may still finish the build, and it can be retrieved
              later from Import a pack.
            </div>
            <div className="region-actions">
              <button className="pill-btn" onClick={() => setLeaveConfirm(false)}>Keep building</button>
              <button
                className="pill-btn danger"
                onClick={() => {
                  busyAbort.current?.();
                  busyAbort.current = null;
                  setFlowBusy(false);
                  setLeaveConfirm(false);
                  setView('hub');
                }}
              >Leave and cancel</button>
            </div>
          </div>
        )}
        {/*
          The hub: two first-class choices as full-width tappable rows (the
          home screen's `.continue-card` language — icon, title, one line of
          what happens, chevron), and the deprecated third visibly receded into
          a muted row rather than a third equal card. The buttons are real
          buttons for the accessibility reason the old dropzone comment spells
          out — operable controls with names, in the tab order, that the browser
          gates also click by their text.
        */}
        {view === 'hub' && (
          <>
            {running && props.progress && <ImportRunCard progress={props.progress} pickedName={pickedName} />}
            <button
              type="button"
              className="continue-card"
              style={{ width: '100%', marginBottom: DP.P3 }}
              aria-label="Import a pack"
              onClick={() => setView('import')}
            >
              <IconFile size={ICON.primary} />
              <div className="continue-left">
                <div style={T.body3m}>Import a pack</div>
                <div style={{ ...T.sub3, color: ink.secondary }}>
                  A finished pack from this device or a completed build on your
                  pack server — turn-by-turn routing, real search, offline tiles.
                </div>
              </div>
              <IconChevronRight size={ICON.primary} />
            </button>
            <button
              type="button"
              className="continue-card"
              style={{ width: '100%', marginBottom: DP.P3 }}
              aria-label="Create a pack"
              onClick={() => setView('create')}
            >
              <IconPlus size={ICON.primary} />
              <div className="continue-left">
                <div style={T.body3m}>Create a pack</div>
                <div style={{ ...T.sub3, color: ink.secondary }}>
                  Upload <code>.osm.pbf</code> extracts to a pack server and
                  install the pack it builds. The server and its API key are
                  checked first — and set up here if you have none.
                </div>
              </div>
              <IconChevronRight size={ICON.primary} />
            </button>
            <div className="hint-card">
              <div style={{ display: 'flex', gap: DP.P2, alignItems: 'flex-start' }}>
                <IconWarning size={ICON.secondary} color="#F0B45A" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={T.body3m}>Raw map data — deprecated</div>
                  <p style={{ ...T.sub3, color: ink.secondary, margin: `${DP.P1}px 0 ${DP.P2}px` }}>
                    Direct <code>.osm</code> and <code>.osm.pbf</code> imports
                    build an offline graph with the deprecated router: no
                    turn-by-turn, no real search, no offline tiles.
                  </p>
                  <button className="text-btn" onClick={() => setView('raw')}>Import raw .osm or .osm.pbf</button>
                </div>
              </div>
            </div>
          </>
        )}

        {view === 'import' && (
          <Suspense fallback={null}>
            <ImportPackView onFile={props.onFile} onInstalled={props.onInstalled} onBusyChange={onBusyChange} />
          </Suspense>
        )}

        {view === 'create' && (
          <Suspense fallback={null}>
            <CreatePackFlow onInstalled={props.onInstalled} onExit={() => setView('hub')} onBusyChange={onBusyChange} />
          </Suspense>
        )}

        {view === 'raw' && (
          <>
            <ImportSteps phase={phase} done={false} failed={!!props.error} />

            {/*
              The picker is a real button, not a styled `<label>` wrapped around a
              `hidden` input.

              A `hidden` input is removed from the accessibility tree entirely, so
              the whole dropzone exposed *zero* controls: tab order ran from the four
              attribution links to Back to the map canvas with no way to open a file
              dialog at all. A visually-hidden input driven by a real button is
              operable by keyboard, announced with a name, and still styled as the
              large drop target.

              The button carries the drop handlers too, so both gestures land on one
              element rather than two overlapping ones.

              While a file is being worked through, the target is replaced by the
              run card: picking a second extract mid-parse would queue behind the
              first with nothing on screen to say so.
            */}
            {running && props.progress ? (
              <ImportRunCard progress={props.progress} pickedName={pickedName} />
            ) : (
              <button
                type="button"
                className={`dropzone ${dragging ? 'over' : ''}`}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files[0];
                  if (f) pick(f);
                }}
              >
                <span className="dropzone-icon"><IconFile size={64} color={ink.secondary} /></span>
                <span style={{ ...T.body1m, marginTop: DP.P3 }}>Choose or drop an .osm file</span>
                <span style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1, textAlign: 'center' }}>
                  Read directly and routed with the deprecated graph router.<br />
                  For turn-by-turn, real search and offline tiles, create a pack instead.
                </span>
              </button>
            )}
            {/* Present for the programmatic `.click()` above and for automation;
                taken out of the layout and out of the tab order so the visible
                button is the only stop. */}
            <input
              ref={fileRef}
              type="file"
              accept=".osm,.pbf,.xml,application/octet-stream"
              className="visually-hidden-input"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); }}
            />
          </>
        )}

        {props.error && (
          <ImportMessage tone="error" message={props.error} onDismiss={() => props.onDismissError?.()} />
        )}
        {props.warn && (
          <ImportMessage tone="warn" message={props.warn} onDismiss={() => props.onDismissWarn?.()} />
        )}
      </div>
    </div>
  );
}

/**
 * What is on screen while a file is being worked through: the live stage, the
 * percentage, the bar and the file named back at the driver.
 *
 * Its own component so the `announceAfterMount` trick below is scoped to the
 * *run*: the live region must be created empty and filled afterwards, which
 * only works if "afterwards" is a mount of its own. Lifted into `ImportScreen`
 * the frame would already have passed by the time the import started, and the
 * first thing a screen reader heard would be silently dropped — which is the
 * whole thing this avoids. The same reason `ProgressCard` carries its own.
 *
 * The live region and the number are separate elements for the firehose
 * reason spelled out on `ProgressCard`: the stage changes a handful of times
 * and is announced; the percentage changes hundreds of times and is not. The
 * file name rides with the stage — one message, in order — rather than
 * becoming a second announcement after it.
 */
function ImportRunCard({ progress, pickedName }: { progress: BuildProgress; pickedName: string | null }) {
  const pct = Math.round(progress.pct * 100);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="import-run">
      <div className="import-run-head">
        <div className="import-run-stage" role="status" aria-live="polite" aria-atomic="true">
          {ready ? (pickedName ? `${progress.stage} — ${pickedName}` : progress.stage) : ''}
        </div>
        <div className="import-run-pct" aria-hidden="true">{pct}%</div>
      </div>
      <div
        className="bar"
        role="progressbar"
        aria-label="Importing map"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct} percent — ${progress.stage}`}
      >
        <div className="fill" style={{ width: `${pct}%` }} />
      </div>
      {pickedName && (
        <div className="import-run-file">
          <IconFile size={ICON.tertiary} />
          <span>{pickedName}</span>
        </div>
      )}
    </div>
  );
}
