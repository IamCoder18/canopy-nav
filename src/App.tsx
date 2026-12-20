import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SavedPin, TrafficOverlay } from './map/overlays';
import type { BasemapMode } from './map/style';
import type { BuildProgress } from './osm/engine';
import type { OsmDataset } from './osm/engine.worker';
import type { GazEntry } from './search/gaz';
import { searchContext, searchType } from './search/types';
import {
  mergeHits, highlightRanges,
  type RankedHit, type HitSource,
} from './search/results';
import type { Place } from './nav/geocode';
import {
  resolveRoute, isOnline, watchConnectivity, PROVIDERS, localToRoute,
  NoRouteError, type ProviderId, type EngineAttempt,
} from './nav/providers';
import {
  DEFAULT_SELECTION, planRoute, describeProvenance, isOnlineEngine,
  type EngineSelection, type EngineId,
} from './nav/engines';
import { speedLimitAt, type Route, type ValhallaManeuver, type Costing } from './nav/valhalla';
import type {
  IncidentKind, IncidentReport, IncidentServer,
} from './nav/incidents';
import { maneuverIcon, isMajorManeuver, shieldOf, exitToOf, spokenInstructionOf, parseLanes, type LegStep } from './nav/maneuver';
import {
  describeTraffic, routeWithTraffic, type TrafficLevel,
} from './nav/traffic';
import { offRouteThreshold } from './nav/offroute';
import {
  observeFix, beginReroute, finishReroute, resetReroute, rerouteBanner,
  createRerouteState, type RerouteState,
} from './nav/reroute';
import { RequestGate, isSuperseded } from './nav/requests';
import { getLocalValhalla } from './nav/valhalla-local';
import { inferSteps } from './nav/guidance';
import { observeChromeHeights } from './nav/chrome';
import {
  formatDistance, formatDuration, formatClock, lineLength, headingAlong,
  snapAlong, snapToPolyline, vertexAt, haversineM, cumulativeDistances, type LatLng,
} from './geo';
import { placeOnRoute, startPosition, fractionAlong, type RoutePosition } from './nav/progress';
import { applyThemeTokens, resolveTheme, type as T, DP, ICON, SEP, type ThemeMode, type ResolvedTheme } from './theme';
import { useLocation, NO_FIX_POSITION, type LocationMode } from './nav/location';
import {
  readSelection, writeSelection, readUnits, writeUnits,
  readApiKey, writeApiKey, readEndpoint, writeEndpoint,
  readPlaces, writePlace, readRecents, pushRecent, clearRecents,
  readAvoidances, writeAvoidances, readAudioMode, writeAudioMode, nextAudioMode,
  readOobeDone, writeOobeDone,
  readThemeMode, writeThemeMode, readBasemapMode, writeBasemapMode,
  readBluetoothSco, writeBluetoothSco,
  readSavedLists, savePlaceToListChecked, removePlaceFromList, createSavedList, importSavedPlacesJson,
  readPackServers, readActivePackServerId,
  readSearchSettings, writeSearchSettings,
  type PlaceSlot, type SavedPlace, type SavedList, type RecentSearch, type StoredAvoidances, type AudioMode,
  type SearchSettings,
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
  IconLayers, IconSettings, IconHome, IconGoto, IconChevronRight,
  IconFile, IconLocate,
  IconInfo, IconPin, IconCheck, IconCompass,
  IconWarning, IconClock, SearchTypeIcon,
} from './icons';
import { focusQuietly, resetScroll } from './ui/focus';
import { ProgressCard, ImportMessage } from './ui/ImportStatus';
import type { LayerId, LayerOption } from './ui/NavPanel';

export { focusQuietly };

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
const OobeFlow = lazy(() => import('./ui/OobeFlow'));
const PlaceSheet = lazy(() => import('./ui/PlaceSheet'));
const EnginesScreen = lazy(() => import('./ui/EnginesScreen'));
const SettingsScreen = lazy(() => import('./ui/SettingsScreen'));
const StepsScreen = lazy(() => import('./ui/StepsScreen'));
const ImportScreen = lazy(() => import('./ui/ImportScreen'));
const SavedPlacesModal = lazy(() => import('./ui/SavedPlacesModal'));
const PreviewCard = lazy(() => import('./ui/PreviewCard'));
const ReportPanel = lazy(() => import('./ui/ReportPanel'));
const TripMenu = lazy(() => import('./ui/TripMenu'));
const NavPanel = lazy(() => import('./ui/NavPanel'));

interface CanopyWindow extends Window {
  CanopyNative?: {
    setKeepScreenOn?: (on: boolean) => void;
    startNavService?: (title: string, body: string) => boolean;
    updateNavNotification?: (title: string, body: string) => void;
    stopNavService?: () => void;
  };
  __canopyBack?: () => boolean;
  __canopyPendingUrl?: string;
}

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

/** Screen names for the landmark label. */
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
  const [searchSettings, setSearchSettings] = useState<SearchSettings>(() => readSearchSettings());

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
  const [travelMode, setTravelMode] = useState<Costing>('auto');
  const [waypoints, setWaypoints] = useState<{ pos: LatLng; label: string }[]>([]);
  const [customOrigin, setCustomOrigin] = useState<{ pos: LatLng; label: string } | null>(null);
  const [selectedAlt, setSelectedAlt] = useState(0);
  const [addingStop, setAddingStop] = useState(false);
  const addingStopRef = useRef(false);
  useEffect(() => { addingStopRef.current = addingStop; }, [addingStop]);
  const [oobeOpen, setOobeOpen] = useState(() => !readOobeDone());
  const oobeOpenRef = useRef(oobeOpen);
  useEffect(() => { oobeOpenRef.current = oobeOpen; }, [oobeOpen]);
  const [selectedPin, setSelectedPin] = useState<LatLng | null>(null);
  const selectedPinRef = useRef<LatLng | null>(null);
  useEffect(() => { selectedPinRef.current = selectedPin; }, [selectedPin]);
  const [pinPlace, setPinPlace] = useState<{ label: string; detail?: string; category?: string } | null>(null);
  const [pinLoading, setPinLoading] = useState(false);
  const pinReqSeq = useRef(0);
  const allRoutes = useMemo(() => (route ? [route, ...(route.alternates ?? [])] : []), [route]);
  const activeRoute = allRoutes[selectedAlt] ?? route;
  const alternateGeometries = useMemo<LatLng[][] | null>(() => {
    if (allRoutes.length <= 1) return null;
    return allRoutes.filter((_, i) => i !== selectedAlt).map((r) => r.geometry);
  }, [allRoutes, selectedAlt]);
  const routeRef = useRef<Route | null>(null);
  useEffect(() => { routeRef.current = activeRoute; }, [activeRoute]);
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
  const [focus, setFocus] = useState<{ center: LatLng; zoom: number; bearing?: number; pitch?: number; nonce?: number } | null>(null);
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

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readThemeMode());
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => resolveTheme(themeMode));
  const [basemapMode, setBasemapMode] = useState<BasemapMode>(() => readBasemapMode());
  const [bluetoothSco, setBluetoothSco] = useState<boolean>(() => readBluetoothSco());
  const [savedLists, setSavedLists] = useState<SavedList[]>(() => readSavedLists());
  const [savedModalOpen, setSavedModalOpen] = useState(false);
  const savedModalOpenRef = useRef(false);
  useEffect(() => { savedModalOpenRef.current = savedModalOpen; }, [savedModalOpen]);
  const importBackRef = useRef<(() => boolean) | null>(null);
  const savedPins = useMemo<SavedPin[]>(
    () => savedLists.flatMap((list) =>
      list.places.map((p) => ({ pos: p.pos, label: p.label, listId: list.id }))),
    [savedLists],
  );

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
  /**
   * Stop the drive simulator, if it is running. Dynamic import: the
   * simulator is a dev-only affordance and should not weigh down the
   * production navigation path. Leaving a trip must never leave a synthetic
   * car driving the position source.
   */
  const stopSimulatorIfRunning = useCallback(() => {
    void import('./nav/simulate').then((m) => { m.stopSimulator(); }).catch(() => undefined);
  }, []);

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
  const [reports, setReports] = useState<IncidentReport[]>([]);
  const reportPoints = useMemo<LatLng[]>(() => reports.map((r) => [r.lon, r.lat]), [reports]);

  useEffect(() => {
    if (!reports.length) return;
    const id = setInterval(() => {
      void import('./nav/incidents').then(({ pruneExpiredIncidents }) => {
        setReports((prev) => {
          const next = pruneExpiredIncidents(prev);
          return next.length === prev.length ? prev : next;
        });
      });
    }, 60_000);
    return () => clearInterval(id);
  }, [reports.length]);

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

  // Returns success so callers can gate their "saved" toast on it:
  // `writePlace` reports problems as a string, and toasting success anyway
  // told the driver a place was saved when storage had refused it.
  const savePlace = useCallback((slot: PlaceSlot, value: SavedPlace | null): boolean => {
    const problem = writePlace(slot, value);
    if (problem) { setSettingsNotice(problem); return false; }
    setPlaces(readPlaces());
    setPlacePending(null);
    return true;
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
      writeThemeMode(themeMode),
      writeBasemapMode(basemapMode),
      writeBluetoothSco(bluetoothSco),
      writeSearchSettings(searchSettings),
    ].filter((p): p is string => p !== null);
    setSettingsNotice(problems.length ? problems[0] : null);
  }, [
    selection.preferred, selection.allowFallback, units, apiKey, endpoint,
    avoidances, audioMode, themeMode, basemapMode, bluetoothSco, searchSettings,
  ]);
  // Valhalla expects km/miles; our formatters expect metric/imperial.
  const valhallaUnits: 'km' | 'miles' = units === 'imperial' ? 'miles' : 'km';

  // Real GPS on device, Geolocation API in a browser, simulated as a last resort.
  const { fix, mode: locationMode, error: locationError, stale: fixStale } = useLocation(true);
  const location = fix.pos;
  // Speed as derived/smoothed in `nav/location.ts` (native speed, else a
  // position-derived estimate, else the last native speed): this — not the
  // raw nullable receiver field — drives the off-route band and the
  // speed-adaptive prompt thresholds.
  const effectiveSpeed = fix.speed;
  // True while the position is the no-fix placeholder rather than a fix:
  // routing or reporting from it would plan a trip from Calgary for everyone.
  const simulatedPlaceholder = locationMode === 'simulated'
    && location[0] === NO_FIX_POSITION[0] && location[1] === NO_FIX_POSITION[1];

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
  const clearPin = useCallback(() => {
    pinReqSeq.current += 1;
    setSelectedPin(null);
    setPinLoading(false);
  }, []);

  /** Navigates to a screen, remembering where focus came from. */
  const go = useCallback((next: Screen) => {
    if (screenRef.current === 'home' && next !== 'home') {
      clearPin();
    }
    // Central reset for the search *modes*: entering home/regions/preview
    // from anywhere else must not leak a stale placePending/addingStop into
    // an unrelated flow. Flows that mean them set them *before* `go('search')`
    // (which is not a clearing target) and consume them in the search screen.
    if (next === 'home' || next === 'regions' || next === 'preview') {
      setPlacePending(null);
      setAddingStop(false);
    }
    if (next === 'home') setSearchFrom('home');
    setScreen(next);
  }, [clearPin]);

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
    resetScroll();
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
      // 'now' is what makes the provider send `date_time`, without which
      // there is no live traffic in the answer to label 'live'.
      mode: 'now',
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
    // Adopt the faster route the probe proved — but only before the trip is
    // under way. Mid-navigation, geometry is replaced by rerouting, never by
    // a traffic probe; there the verdict is reported without claiming a
    // selection was made.
    const faster = Number.isFinite(res.route.summary.time)
      && (!Number.isFinite(r.summary.time) || res.route.summary.time < r.summary.time);
    const adopt = faster && screenRef.current !== 'navigating' && res.route !== r;
    if (adopt) {
      setSelectedAlt(0);
      setRoute(res.route);
      beginRouteProgress(res.route.geometry);
    }
    setTraffic({
      status: 'ready',
      confidence: res.confidence,
      secondsSaved: adopt ? res.secondsSaved : 0,
      note: adopt
        ? (res.note ?? describeTraffic(res, true))
        : 'Live traffic checked — current route kept',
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
    () => (layer === 'traffic' && trafficReady && activeRoute ? congestionSpans(activeRoute) : []),
    [layer, trafficReady, activeRoute],
  );


  useEffect(() => watchConnectivity(setOnline), []);

  useEffect(() => {
    const syncTheme = () => {
      const next = resolveTheme(themeMode);
      setResolvedTheme(next);
      applyThemeTokens(document.documentElement, next);
    };
    syncTheme();
    if (themeMode !== 'auto' || typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => syncTheme();
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [themeMode]);

  const activeIncidentServer = useCallback((): IncidentServer | null => {
    const servers = readPackServers();
    if (!servers.length) return null;
    const activeId = readActivePackServerId();
    const chosen = (activeId && servers.find((s) => s.id === activeId)) || servers[0];
    return chosen && chosen.url ? { url: chosen.url, apiKey: chosen.apiKey } : null;
  }, []);

  const refreshSharedIncidents = useCallback((center: LatLng, signal?: AbortSignal) => {
    if (!online) return;
    const srv = activeIncidentServer();
    if (!srv) return;
    const d = 0.15;
    const bbox: [number, number, number, number] = [
      Math.max(-180, center[0] - d),
      Math.max(-90, center[1] - d),
      Math.min(180, center[0] + d),
      Math.min(90, center[1] + d),
    ];
    void import('./nav/incidents')
      .then(({ fetchSharedIncidents, pruneExpiredIncidents }) =>
        fetchSharedIncidents(srv, bbox, signal).then((incoming) => {
          setReports((prev) => {
            const byId = new Map<string, IncidentReport>();
            for (const item of pruneExpiredIncidents(prev)) byId.set(item.id, item);
            for (const item of incoming) byId.set(item.id, item);
            return pruneExpiredIncidents([...byId.values()]);
          });
        }))
      .catch(() => undefined);
  }, [online, activeIncidentServer]);

  const incidentCenterKey = mapCenter ? `${mapCenter[0].toFixed(2)},${mapCenter[1].toFixed(2)}` : '';
  const incidentCenterRef = useRef<LatLng | undefined>(mapCenter);
  useEffect(() => { incidentCenterRef.current = mapCenter; }, [mapCenter]);
  useEffect(() => {
    if (!online || !incidentCenterRef.current) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      if (incidentCenterRef.current) refreshSharedIncidents(incidentCenterRef.current, ctrl.signal);
    }, 600);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [online, incidentCenterKey, refreshSharedIncidents]);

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
        if (screenRef.current === 'home' && savedModalOpenRef.current) {
          setSavedModalOpen(false);
          return;
        }
        if (screenRef.current === 'home' && selectedPinRef.current) {
          clearPin();
          return;
        }
        if (screenRef.current === 'home' && oobeOpenRef.current) {
          writeOobeDone(true);
          setOobeOpen(false);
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
          if (s === 'import' && importBackRef.current?.()) return null;
          if (s === 'search') {
            setPlacePending(null);
            if (addingStopRef.current) {
              setAddingStop(false);
              return routeRef.current ? 'preview' : 'home';
            }
          }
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
      if (oobeOpenRef.current) return;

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
    // `go` and `clearPin` have stable deps, so listing them documents the
    // dependency without re-registering the listener.
  }, [go, clearPin]);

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
      setImportError(null);
      setProgress({ stage: 'Opening bundle…', pct: 0 });
      await new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      try {
        const r = await (await import('./regions/bundle')).importBundle(file, (p) => setProgress(p));
        setDataset(r.dataset);
        setFocus({ center: [(r.bbox[0] + r.bbox[2]) / 2, (r.bbox[1] + r.bbox[3]) / 2], zoom: 12 });
        showToast(`${r.name} installed — Valhalla routing, real search and offline tiles.`);
        go('home');
      } catch (e) { setImportError(describeError(e)); }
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

  const doRoute = useCallback(async (
    dest: { pos: LatLng; label: string },
    opts?: {
      mode?: Costing;
      stops?: { pos: LatLng; label: string }[];
      fromOverride?: { pos: LatLng; label: string } | null;
      autoStart?: boolean;
    },
  ) => {
    setDestination(dest);
    setRouteError(null);
    setRouting(true);
    setDegraded([]);
    // Reports belong to the trip that produced them: a new route starts
    // clean (the pack-preview path already cleared them all).
    setReports([]);
    const costing = opts?.mode ?? travelMode;
    const stops = opts?.stops ?? waypoints;
    const fromObj = opts?.fromOverride !== undefined ? opts.fromOverride : customOrigin;
    const from = fromObj?.pos ?? origin ?? location;
    // Never route from the simulated/no-fix placeholder: there is no
    // position to route *from*, and the placeholder is a published constant
    // (Calgary), not the driver. Awaiting a real fix is the honest answer.
    if (!opts?.fromOverride && !customOrigin && !origin && simulatedPlaceholder) {
      setRouting(false);
      setRouteError('Waiting for your position before routing.');
      return;
    }
    const packBacked = regionLib.packsCover(from, dest.pos);
    const requestedPlan = planRoute(selection, { endpoint, apiKey, packBacked });
    const t0 = Date.now();
    const gate = routeGate.current!;
    const { token, signal } = gate.begin();
    try {
      const outcome = await resolveRoute(
        {
          from,
          to: dest.pos,
          waypoints: stops.length ? stops.map((w) => w.pos) : undefined,
          costing,
          alternates: stops.length === 0 ? 2 : 0,
          provider: requestedPlan[0] ?? 'local',
          plan: requestedPlan,
          strict: !selection.allowFallback,
          units: valhallaUnits,
          avoid: [],
          avoidTolls: avoidances.avoidTolls,
          avoidHighways: avoidances.avoidHighways,
          avoidFerries: avoidances.avoidFerries,
          trafficMode: layer === 'traffic' ? 'now' : 'free',
        },
        regionLib.bestFor(from)?.dataset ?? dataset,
        { apiKey, endpoint, packBacked, packWarning: regionLib.packWarning(from, dest.pos) },
        signal,
        getLocalValhalla(),
      );
      gate.assertLive(token);
      setSelectedAlt(0);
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
      refreshSharedIncidents(from);
      if (opts?.autoStart) {
        setFollow(true);
        go('navigating');
      } else {
        go('preview');
        setFitNonce((n) => n + 1);
      }
    } catch (e) {
      if (isSuperseded(e) || gate.isStale(token)) return;
      const rawOnly = !packBacked;
      const multi = selection.allowFallback && rawOnly && regions.length > 1 ? regionLib.route(from, dest.pos) : null;
      if (multi) {
        const next = localToRoute(multi.result, valhallaUnits);
        setSelectedAlt(0);
        setRoute(next);
        setDegraded([`Region library: ${multi.regions.map((id) => regionLib.get(id)?.name ?? id).join(' → ')}`]);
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
        if (opts?.autoStart) {
          setFollow(true);
          go('navigating');
        } else {
          go('preview');
          setFitNonce((n) => n + 1);
        }
      } else {
        gate.assertLive(token);
        setSelectedAlt(0);
        setRoute(null);
        setRouteError(regionLib.lastRefusal ?? describeError(e));
        resetTraffic(null);
        go('preview');
        setProvenance(null);
      }
    } finally {
      if (!gate.isStale(token)) setRouting(false);
    }
  }, [dataset, origin, customOrigin, location, travelMode, waypoints, selection, valhallaUnits, apiKey, endpoint, avoidances, layer, regions.length, resetTraffic, refreshSharedIncidents, go, simulatedPlaceholder]);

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
    if (!activeRoute) return;
    routePos.current = placeOnRoute(
      activeRoute.geometry, location, routePos.current,
      offRouteThreshold(effectiveSpeed, fix.accuracy),
      Math.max(150, effectiveSpeed * 10),
    );
    setProgressAlong((prev) => Math.max(prev, fractionAlong(activeRoute.geometry, routePos.current.along)));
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
    if (!activeRoute || activeRoute.engine === 'osm-local') return null;
    const geometry = activeRoute.geometry;
    if (geometry.length < 2) return null;
    const legs = activeRoute.maneuvers;
    const totalM = lineLength(geometry);

    // Progress is a *metres* fraction (`fractionAlong` over
    // `routePos.along`); every derivation below converts through cumulative
    // metres, never through vertex counts — the old index-fraction made the
    // travelled slice, leg selection and remaining distance all depend on
    // how finely the geometry happened to be tessellated.
    const cum = cumulativeDistances(geometry);
    const alongM = progressAlong * totalM;
    const hereIdx = Math.max(0, Math.min(geometry.length - 1, vertexAt(geometry, alongM)));
    const travelled = geometry.slice(0, Math.max(2, hereIdx + 1));
    const here = travelled.length - 1;
    const remainingM = Math.max(0, totalM - alongM);

    let activeIdx = 0;
    for (let i = 0; i < legs.length; i++) {
      const beginIdx = Math.max(0, Math.min(geometry.length - 1, legs[i].begin_shape_index));
      if (totalM > 0 && alongM >= (cum[beginIdx] ?? 0)) activeIdx = i;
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
    // The immediate next maneuver, *including* a type-4 leg destination:
    // skipping it jumped the banner straight to the next leg's first turn
    // and a waypoint arrival was never surfaced. NavOverlay distinguishes a
    // waypoint type-4 ("Arriving at stop") from the final one (arrival).
    const next = legs.slice(activeIdx + 1)[0]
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
      // Clamped to the geometry's end: a maneuver index from a malformed response
      // would otherwise silently measure from a point that does not exist.
      const turn = Math.min(
        Math.max(here, next.begin_shape_index),
        geometry.length - 1,
      );
      return Math.max(0, (cum[turn] ?? totalM) - alongM);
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
      lanes: parseLanes(m.lanes).length ? parseLanes(m.lanes) : undefined,
      speedLimitKph: m.speedLimitKph,
    }));

    return { active, next, distToNext, remainingM, totalM, steps, travelled };
  }, [activeRoute, progressAlong, units]);

  /* --------------------- local-engine guidance -------------------- */

  const localGuidance = useMemo(() => {
    if (!activeRoute || activeRoute.engine !== 'osm-local' || !dataset) return null;
    const geometry = activeRoute.geometry;
    if (geometry.length < 2) return null;
    const idx = vertexAt(geometry, routePos.current.along);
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
  }, [activeRoute, dataset, progressAlong, location]);

  /* -------------------- position-driven progress -------------------- */

  const navActive = screen === 'navigating' && activeRoute !== null;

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
    if (!navActive || !follow || !activeRoute || activeRoute.geometry.length < 2) return null;
    const cameraAlong = snapAlong(location, activeRoute.geometry).along;
    return {
      center: location,
      bearing: headingAlong(activeRoute.geometry, cameraAlong),
      pitch: 55,
      speed: effectiveSpeed,
      route: activeRoute.geometry,
      along: cameraAlong,
    };
  }, [navActive, follow, activeRoute, location, effectiveSpeed]);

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
    if (!navActive || !activeRoute) {
      rerouteState.current = resetReroute();
      setRerouteNotice(null);
      rerouteGate.current?.cancel();
      return;
    }
    const geometry = activeRoute.geometry;
    // A stale position is not evidence of a deviation. `watchPosition` keeps its
    // last value when signal drops, so without this a frozen fix re-confirms
    // after every settle window and the app requests a new route every 30 s for
    // as long as the driver is stuck. The reroute guard also checks progress
    // (see `madeProgress`); this is the cheaper, earlier signal.
    const { state, trigger, origin } = fixStale || simulatedPlaceholder
      ? { state: rerouteState.current, trigger: false, origin: null }
      : observeFix(
          rerouteState.current,
          geometry,
          location,
          effectiveSpeed,
          Date.now(),
          fix.accuracy,
          fix.heading,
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

    // Drop stops already passed: routing a reroute through every original
    // waypoint dragged the replacement route backwards to stops behind the
    // car. A waypoint counts as passed when its place on the *old* route is
    // behind the car's current along-distance (50 m tolerance for snap noise).
    const remainingWaypoints = waypoints.filter((w) => {
      const wpAlong = snapAlong(w.pos, geometry).along;
      return wpAlong >= routePos.current.along - 50;
    });
    if (remainingWaypoints.length !== waypoints.length) setWaypoints(remainingWaypoints);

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
            waypoints: remainingWaypoints.length ? remainingWaypoints.map((w) => w.pos) : undefined,
            costing: travelMode,
            provider: requestedPlan[0] ?? 'local',
            plan: requestedPlan,
            strict: !selection.allowFallback,
            units: valhallaUnits,
            avoid: [],
            avoidTolls: avoidances.avoidTolls,
            avoidHighways: avoidances.avoidHighways,
            avoidFerries: avoidances.avoidFerries,
            trafficMode: layer === 'traffic' ? 'now' : 'free',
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
        setSelectedAlt(0);
        setRoute(outcome.route);
        // The old route's sentence is meaningless now: cut it rather than
        // letting it finish over the new guidance.
        cancelSpeech();
        {
          const dg = outcome.degraded.map((d) => `${d.provider}: ${d.reason}`);
          if (outcome.fellBack && outcome.route.engine === 'osm-local') {
            dg.push(`${outcome.used}: offline route — no turn-by-turn`);
          }
          setDegraded(dg);
        }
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
  }, [navActive, activeRoute, location]);

  useEffect(() => {
    if (!navActive || !activeRoute) return;
    const geometry = activeRoute.geometry;
    if (geometry.length < 2) {
      positionDrives.current = false;
      return;
    }
    const snap = snapToPolyline(location, geometry);
    if (snap.dist > offRouteThreshold(effectiveSpeed, fix.accuracy)) {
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
    routePos.current = placeOnRoute(
      geometry, location, routePos.current,
      offRouteThreshold(effectiveSpeed, fix.accuracy),
      Math.max(150, effectiveSpeed * 10),
    );
    setProgressAlong((prev) => Math.max(prev, fractionAlong(geometry, routePos.current.along)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navActive, activeRoute, location]);

  /**
   * Clock tick while navigating.
   *
   * Progress is *never* advanced by a timer: when no fix is placing the car
   * (off-route, stale, simulated) the readouts freeze at their last honest
   * values — the same freeze `remainingM` already had — and arrival can only
   * come from a real position. The old tick advanced `progressAlong` at
   * summary-time speed and wrapped `>= 1` back to 0, so a parked car slowly
   * "drove" its route and then teleported to the start. This tick exists
   * only so the ETA clock face stays current.
   */
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!navActive || !activeRoute) return;
    const id = setInterval(() => setClockTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [navActive, activeRoute]);

  /* -------- Android WakeLock, Hardware Back, geo: URI & Pin Drop -------- */

  useEffect(() => {
    (window as CanopyWindow).CanopyNative?.setKeepScreenOn?.(navActive);
    return () => { (window as CanopyWindow).CanopyNative?.setKeepScreenOn?.(false); };
  }, [navActive]);

  const navNotif = useMemo(() => {
    if (!navActive || !activeRoute) return null;
    const distToTurn = guidance ? guidance.distToNext : (localGuidance?.distToNext ?? 0);
    const nextManeuver = guidance ? guidance.next : null;
    const localTurn = guidance ? null : (localGuidance?.nextStep ?? null);
    const remainingM = guidance?.remainingM ?? localGuidance?.remainingM ?? 0;
    const title = nextManeuver?.instruction ?? localTurn?.title ?? destination?.label ?? 'Navigating';
    const parts: string[] = [];
    if (distToTurn > 0) parts.push(`In ${formatDistance(distToTurn, units)}`);
    if (remainingM > 0) parts.push(`${formatDistance(remainingM, units)} left`);
    return { title, body: parts.join(' · ') || 'Follow the route' };
  }, [navActive, activeRoute, guidance, localGuidance, destination?.label, units]);

  const navServiceActiveRef = useRef(false);
  const navServiceWarnedRef = useRef(false);
  useEffect(() => {
    const native = (window as CanopyWindow).CanopyNative;
    if (!navActive || !navNotif) {
      if (navServiceActiveRef.current) {
        navServiceActiveRef.current = false;
        native?.stopNavService?.();
      }
      return;
    }
    if (!navServiceActiveRef.current) {
      // The Java bridge returns whether the foreground service actually started
      // (false = the platform refused, e.g. backgrounded on Android 12+). Only
      // mark active on success (or on web, where there is no bridge and no
      // service to run); on refusal warn once and retry on the next update.
      const started = native?.startNavService?.(navNotif.title, navNotif.body);
      if (started === false) {
        if (!navServiceWarnedRef.current) {
          navServiceWarnedRef.current = true;
          showToast('Background navigation could not start — keep the app open while driving.');
        }
        return;
      }
      navServiceActiveRef.current = true;
      navServiceWarnedRef.current = false;
    } else {
      native?.updateNavNotification?.(navNotif.title, navNotif.body);
    }
  }, [navActive, navNotif, showToast]);

  useEffect(() => () => {
    if (navServiceActiveRef.current) {
      navServiceActiveRef.current = false;
      (window as CanopyWindow).CanopyNative?.stopNavService?.();
    }
  }, []);

  const dropPin = useCallback((pos: LatLng, presetLabel?: string) => {
    const seq = ++pinReqSeq.current;
    setSelectedPin(pos);
    setPinPlace(presetLabel ? { label: presetLabel } : null);
    let onlineSettled = false;
    void import('./search/client')
      .then(({ getSearchClient }) => getSearchClient().reverseGeocode(regions, dataset, pos))
      .then((asyncOff) => {
        if (seq !== pinReqSeq.current || onlineSettled || !asyncOff) return;
        setPinPlace(
          presetLabel
            ? { label: presetLabel, detail: asyncOff.detail, category: asyncOff.category }
            : { label: asyncOff.label, detail: asyncOff.detail, category: asyncOff.category },
        );
      })
      .catch(() => { /* keep coords fallback */ });
    if (!online) {
      setPinLoading(false);
      return;
    }
    setPinLoading(true);
    void import('./nav/geocode')
      .then(({ reverseGeocode }) => reverseGeocode(pos))
      .then((res) => {
        if (seq !== pinReqSeq.current || !res[0]) return;
        onlineSettled = true;
        const p = res[0];
        setPinPlace({
          label: presetLabel || p.name || p.displayName.split(',')[0],
          detail: p.displayName,
          category: p.type || p.category,
        });
      })
      .catch(() => { /* keep offline / coords fallback */ })
      .finally(() => {
        if (seq === pinReqSeq.current) setPinLoading(false);
      });
  }, [dataset, online, regions]);

  const handleOpenUrl = useCallback((raw: string) => {
    void import('./nav/geoUri').then(({ parseGeoUri }) => {
      const parsed = parseGeoUri(raw);
      if (!parsed) return;
      if (parsed.pos) {
        setFocus({ center: parsed.pos, zoom: 15, nonce: Date.now() });
        go('home');
        dropPin(parsed.pos, parsed.label ?? parsed.query);
      } else if (parsed.query) {
        setPendingInitialQuery(parsed.query);
        setSearchFrom('home');
        go('search');
      }
    });
  }, [go, dropPin]);

  useEffect(() => {
    const w = window as CanopyWindow;
    if (w.__canopyPendingUrl) {
      const url = w.__canopyPendingUrl;
      delete w.__canopyPendingUrl;
      handleOpenUrl(url);
    }
    const onOpen = (e: Event) => {
      delete w.__canopyPendingUrl;
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail === 'string') handleOpenUrl(detail);
    };
    window.addEventListener('canopy:openurl', onOpen);
    return () => window.removeEventListener('canopy:openurl', onOpen);
  }, [handleOpenUrl]);

  useEffect(() => {
    const w = window as CanopyWindow;
    w.__canopyBack = () => {
      if (screenRef.current === 'home' && savedModalOpenRef.current) { setSavedModalOpen(false); return true; }
      if (screenRef.current === 'home' && selectedPinRef.current) { clearPin(); return true; }
      if (screenRef.current === 'home' && oobeOpenRef.current) { writeOobeDone(true); setOobeOpen(false); return true; }
      if (tripMenuOpenRef.current || layersOpenRef.current || reportOpenRef.current) {
        setTripMenuOpen(false);
        setLayersOpen(false);
        setReportOpen(false);
        return true;
      }
      const s = screenRef.current;
      if (s === 'navigating') return true;
      if (s === 'home') return false;
      if (s === 'import' && importBackRef.current?.()) return true;
      if (s === 'search') {
        setPlacePending(null);
        if (addingStopRef.current) {
          setAddingStop(false);
          go(routeRef.current ? 'preview' : 'home');
          return true;
        }
      }
      if (s === 'preview' && routingRef.current) {
        routeGate.current?.cancel();
        setRouting(false);
      }
      const target = (s === 'search' || s === 'preview') && searchFromRef.current === 'nav'
        ? (routeRef.current ? 'navigating' : 'home')
        : (BACK_FROM[s] ?? 'home');
      go(target);
      return true;
    };
    return () => { delete w.__canopyBack; };
  }, [go, clearPin]);

  const selectAlternateByMapIdx = useCallback((altIdx: number) => {
    const indices = allRoutes.map((_, i) => i).filter((i) => i !== selectedAlt);
    const nextIdx = indices[altIdx];
    if (nextIdx !== undefined) {
      setSelectedAlt(nextIdx);
      const nextR = allRoutes[nextIdx];
      if (nextR) beginRouteProgress(nextR.geometry);
    }
  }, [allRoutes, selectedAlt]);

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
    if (!activeRoute || (activeRoute.engine !== 'valhalla' && activeRoute.engine !== 'valhalla-local') || activeRoute.geometry.length === 0) return [];
    const out: LatLng[] = [];
    for (const m of activeRoute.maneuvers) {
      const i = m.begin_shape_index;
      if (!Number.isFinite(i)) continue;
      const pt = activeRoute.geometry[Math.min(Math.max(0, i), activeRoute.geometry.length - 1)];
      if (pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) out.push(pt);
    }
    return out;
  }, [activeRoute]);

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
        theme={resolvedTheme}
        basemapMode={basemapMode}
        route={activeRoute?.geometry ?? null}
        alternateRoutes={screen === 'preview' ? alternateGeometries : null}
        onSelectAlternate={screen === 'preview' ? selectAlternateByMapIdx : undefined}
        travelled={guidance?.travelled ?? localGuidance?.travelled ?? null}
        traffic={trafficSpans}
        origin={customOrigin?.pos ?? origin ?? location}
        destination={destination?.pos ?? null}
        selectedPin={screen === 'home' ? selectedPin : null}
        savedPins={savedPins}
        onSelectSavedPin={screen === 'home' && !oobeOpen ? (pin) => dropPin(pin.pos, pin.label) : undefined}
        onMapClick={screen === 'home' && !oobeOpen ? (p) => dropPin(p) : undefined}
        onMapLongPress={screen === 'home' && !oobeOpen ? (p) => dropPin(p) : undefined}
        location={location}
        locationAccuracy={fix?.accuracy ?? null}
        locationHeading={fix?.heading ?? null}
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

      {screen === 'navigating' && activeRoute && (
        <NavOverlay
          headingRef={headingRef}
          route={activeRoute}
          guidance={guidance}
          localGuidance={localGuidance}
          rerouteNotice={rerouteNotice}
          location={location}
          speedMps={effectiveSpeed}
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
          basemapMode={basemapMode}
          basemapsOnline={basemap !== 'offline'}
          onPickBasemap={setBasemapMode}
          traffic={traffic}
          trafficOn={layer === 'traffic'}
          trafficReady={trafficReady}
          trafficStale={trafficStale}
          onCycleAudio={() => setAudioMode((m) => nextAudioMode(m))}
          onExit={() => {
            stopSimulatorIfRunning();
            setSearchFrom('home');
            setPlacePending(null);
            setAddingStop(false);
            setReportOpen(false);
            setTripMenuOpen(false);
            setLayersOpen(false);
            // End of trip: the tilt and the forward view were the trip's. The
            // map is left where the driver last had it — `flat` changes only
            // the angle — because "exit" is not "go to overview".
            setFollow(false);
            sendMapCmd('flat');
            go('home');
            beginRouteProgress(activeRoute.geometry);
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
            // A report is pinned at the car's position; from the no-fix
            // placeholder that position is a published constant in another
            // city, and posting it would misreport a hazard there.
            if (simulatedPlaceholder) {
              showToast('Waiting for your position before reporting.');
              return;
            }
            const incidentKind: IncidentKind =
              kind === 'Crash' ? 'crash'
              : kind === 'Hazard' ? 'hazard'
              : kind === 'Speed trap' ? 'speed_trap'
              : kind === 'Police' ? 'police'
              : kind === 'Road closed' ? 'closure'
              : kind === 'Bad weather' ? 'weather'
              : 'other';
            const localReport: IncidentReport = {
              id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              kind: incidentKind,
              lat: location[1],
              lon: location[0],
              createdAt: Date.now(),
            };
            setReportOpen(false);
            const srv = online ? activeIncidentServer() : null;
            void import('./nav/incidents').then(({ postSharedIncident, pruneExpiredIncidents }) => {
              setReports((prev) => pruneExpiredIncidents([...prev, localReport]));
              if (!srv) return;
              void postSharedIncident(srv, { kind: incidentKind, lat: location[1], lon: location[0] })
                .then((saved) => {
                  setReports((prev) => pruneExpiredIncidents([...prev.filter((r) => r.id !== localReport.id), saved]));
                })
                .catch(() => undefined);
            });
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
        <Suspense fallback={null}>
        <PreviewCard
          route={activeRoute}
          allRoutes={allRoutes}
          selectedAlt={selectedAlt}
          onSelectAlt={(i) => {
            setSelectedAlt(i);
            const nextR = allRoutes[i];
            if (nextR) beginRouteProgress(nextR.geometry);
          }}
          travelMode={travelMode}
          onChangeMode={(mode) => {
            setTravelMode(mode);
            if (destination) void doRoute(destination, { mode });
          }}
          originLabel={customOrigin?.label ?? 'Current location'}
          waypoints={waypoints}
          onSwapEnds={() => {
            if (!destination) return;
            const prevFrom = customOrigin ?? { pos: location, label: 'Current location' };
            const nextFrom = destination;
            const nextTo = prevFrom;
            const nextStops = [...waypoints].reverse();
            setCustomOrigin(nextFrom);
            setWaypoints(nextStops);
            void doRoute(nextTo, { fromOverride: nextFrom, stops: nextStops });
          }}
          onAddStop={() => {
            setAddingStop(true);
            setPendingInitialQuery('');
            setSearchFrom('home');
            go('search');
          }}
          onRemoveStop={(idx) => {
            const next = waypoints.filter((_, i) => i !== idx);
            setWaypoints(next);
            if (destination) void doRoute(destination, { stops: next });
          }}
          destination={destination}
          units={units}
          routing={routing}
          transitAvailable={online && planRoute(selection, { endpoint, apiKey }).some((id) => isOnlineEngine(id))}
          walkBikeAvailable={planRoute(selection, { endpoint, apiKey }).some((id) => (online && isOnlineEngine(id)) || id === 'local-valhalla')}
          error={banner}
          degraded={degraded[0] ?? null}
          headingRef={headingRef}
          places={places}
          onSetPlace={(slot) => {
            if (!destination) return;
            if (!savePlace(slot, { pos: destination.pos, label: destination.label })) return;
            const msg = `Saved "${destination.label}" as ${slot === 'home' ? 'Home' : 'Work'}.`;
            setImportWarn(msg);
            showToast(msg);
          }}
          onGo={() => {
            resyncRoutePos();
            setFollow(true);
            go('navigating');
          }}
          onBack={() => {
            if (routing) {
              routeGate.current?.cancel();
              setRouting(false);
            }
            go(searchFrom === 'nav' && activeRoute ? 'navigating' : 'home');
          }}
          onProvider={() => go('settings')}
        />
        </Suspense>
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
          onDismissDegraded={() => setDegraded([])}
          route={activeRoute}
          onImport={() => go('import')}
          onImportFile={onFile}
          onRegions={() => go('regions')}
          onSaved={() => setSavedModalOpen(true)}
          onSearch={() => { setSearchFrom('home'); go('search'); }}
          onContinue={() => {
            if (!activeRoute) return;
            resyncRoutePos();
            setFollow(true);
            go('navigating');
          }}
          onSettings={() => go('settings')}
          onRoute={(pos, label) => {
            setCustomOrigin(null);
            setWaypoints([]);
            setSelectedAlt(0);
            void doRoute({ pos, label }, { fromOverride: null, stops: [] });
          }}
          places={places}
          headingRef={headingRef}
          bearing={mapBearing}
          onNorth={() => sendMapCmd('north')}
          onLocate={() => setFocus({ center: location, zoom: 15, nonce: Date.now() })}
          layer={layer}
          layers={layers}
          layersOpen={layersOpen}
          basemapMode={basemapMode}
          basemapsOnline={basemap !== 'offline'}
          onPickBasemap={setBasemapMode}
          trafficChecking={traffic.status === 'probing'}
          canCheckTraffic={activeRoute?.engine === 'valhalla' && traffic.status !== 'probing'}
          onToggleLayers={() => setLayersOpen((o) => !o)}
          onPickLayer={(id) => { setLayer(id); setLayersOpen(false); }}
          onCloseLayers={() => setLayersOpen(false)}
          onCheckTraffic={() => { void probeTraffic(); }}
          onPickPlace={(slot) => {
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
            if (!savePlace(slot, { pos: destination.pos, label: destination.label })) return;
            const msg = `Saved "${destination.label}" as ${slot === 'home' ? 'Home' : 'Work'}.`;
            setImportWarn(msg);
            showToast(msg);
          }}
          onClear={() => {
            stopSimulatorIfRunning();
            setRoute(null);
            setDestination(null);
            setOrigin(null);
            setCustomOrigin(null);
            setWaypoints([]);
            setSelectedAlt(0);
            setProvenance(null);
            setDegraded([]);
            setPlacePending(null);
            setAddingStop(false);
            setSearchFrom('home');
            setReportOpen(false);
            setTripMenuOpen(false);
            setReports([]);
            resetTraffic(null);
          }}
          destination={destination}
          units={units}
        />
      )}

      {screen === 'home' && selectedPin && !oobeOpen && (
        <Suspense fallback={null}>
          <PlaceSheet
            pin={selectedPin}
            loading={pinLoading}
            place={pinPlace}
            distanceM={haversineM(location[0], location[1], selectedPin[0], selectedPin[1])}
            units={units}
            hasActiveRoute={!!activeRoute}
            savedLists={savedLists}
            onSaveToList={(listId) => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              const result = savePlaceToListChecked(listId, { pos, label }, undefined, savedLists);
              setSavedLists(result.lists);
              if (result.ok) {
                const listName = result.lists.find((l) => l.id === listId)?.name ?? 'list';
                showToast(`Saved "${label}" to ${listName}.`);
              } else {
                showToast(result.error ?? 'Could not save that place.');
              }
            }}
            onDirections={() => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              clearPin();
              setCustomOrigin(null);
              setWaypoints([]);
              setSelectedAlt(0);
              void doRoute({ pos, label }, { fromOverride: null, stops: [] });
            }}
            onStart={() => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              clearPin();
              setCustomOrigin(null);
              setWaypoints([]);
              setSelectedAlt(0);
              void doRoute({ pos, label }, { fromOverride: null, stops: [], autoStart: true });
            }}
            onAddStop={() => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              const nextStops = [...waypoints, { pos, label }];
              setWaypoints(nextStops);
              clearPin();
              if (destination) void doRoute(destination, { stops: nextStops });
            }}
            onSaveHome={() => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              if (!savePlace('home', { pos, label })) return;
              showToast(`Saved "${label}" as Home.`);
              clearPin();
            }}
            onSaveWork={() => {
              const pos = selectedPin;
              const label = pinPlace?.label?.trim() || `${pos[1].toFixed(5)}, ${pos[0].toFixed(5)}`;
              if (!savePlace('work', { pos, label })) return;
              showToast(`Saved "${label}" as Work.`);
              clearPin();
            }}
            onClose={clearPin}
          />
        </Suspense>
      )}

      {screen === 'home' && savedModalOpen && !oobeOpen && (
        <Suspense fallback={null}>
          <SavedPlacesModal
            lists={savedLists}
            onRoutePlace={(pos, label) => {
              setSavedModalOpen(false);
              clearPin();
              setCustomOrigin(null);
              setWaypoints([]);
              setSelectedAlt(0);
              void doRoute({ pos, label }, { fromOverride: null, stops: [] });
            }}
            onRemovePlace={(listId, placeId) => {
              setSavedLists(removePlaceFromList(listId, placeId, undefined, savedLists));
            }}
            onCreateList={(name) => {
              const prevIds = new Set(savedLists.map((l) => l.id));
              let storageError: string | undefined;
              const next = createSavedList(name, undefined, savedLists, (msg) => {
                storageError = msg;
              });
              setSavedLists(next);
              const created = next.find((l) => !prevIds.has(l.id));
              if (!created) {
                return { error: `A list named “${name.trim()}” already exists.` };
              }
              return storageError ? { list: created, error: storageError } : { list: created };
            }}
            onImportJson={(json) => {
              const res = importSavedPlacesJson(json, undefined, savedLists);
              setSavedLists(res.lists);
              return { added: res.added, error: res.error };
            }}
            onClose={() => setSavedModalOpen(false)}
          />
        </Suspense>
      )}

      {screen === 'home' && oobeOpen && (
        <Suspense fallback={null}>
          <OobeFlow
            units={units}
            onChangeUnits={setUnits}
            places={places}
            locationStatus={locationError ?? (locationMode === 'device' ? 'Device GPS active' : locationMode === 'browser' ? 'Browser location active' : 'Using map center')}
            onRequestLocation={() => {
              if (typeof navigator !== 'undefined' && navigator.geolocation) {
                navigator.geolocation.getCurrentPosition(
                  (pos) => setFocus({ center: [pos.coords.longitude, pos.coords.latitude], zoom: 15, nonce: Date.now() }),
                  () => undefined,
                );
              }
            }}
            onOpenImport={() => { writeOobeDone(true); setOobeOpen(false); go('import'); }}
            onOpenRegions={() => { writeOobeDone(true); setOobeOpen(false); go('regions'); }}
            onTestVoice={() => {
              void (async () => {
                const { installSpeechHost } = await import('./audio/host');
                const host = installSpeechHost();
                await host.resume();
                speak({ text: 'Voice guidance is ready.', key: `oobe:${Date.now()}`, priority: 'assertive', emotion: 'calm' });
              })();
            }}
            onComplete={() => { writeOobeDone(true); setOobeOpen(false); }}
            onSkip={() => { writeOobeDone(true); setOobeOpen(false); }}
          />
        </Suspense>
      )}

      {screen === 'search' && (
        <SearchScreen
          dataset={dataset}
          regions={regions}
          online={online}
          location={location}
          units={units}
          searchSettings={searchSettings}
          places={places}
          recents={recents}
          onClearRecents={onClearRecents}
          onClearPlace={(slot) => {
            if (!savePlace(slot, null)) return;
            showToast(`Cleared ${slot === 'home' ? 'Home' : 'Work'}.`);
          }}
          mapCenter={mapCenter}
          initialQuery={pendingInitialQuery}
          headingRef={headingRef}
          onInitialQueryConsumed={() => setPendingInitialQuery('')}
          pickHint={addingStop
            ? 'Choose a stop to add to your route'
            : placePending ? `Saved as ${placePending === 'home' ? 'Home' : 'Work'} once you pick a destination` : null}
          onPick={(pos, label) => {
            if (addingStop) {
              const nextStops = [...waypoints, { pos, label }];
              setWaypoints(nextStops);
              setAddingStop(false);
              if (destination) {
                go('preview');
                void doRoute(destination, { stops: nextStops });
              } else {
                go('home');
              }
              return;
            }
            if (placePending) {
              const slotName = placePending === 'home' ? 'Home' : 'Work';
              if (!savePlace(placePending, { pos, label })) return;
              const msg = `Saved "${label}" as ${slotName}.`;
              setImportWarn(msg);
              showToast(msg);
              go(searchFrom === 'nav' && activeRoute ? 'navigating' : 'home');
              return;
            }
            recordRecent(pos, label);
            setCustomOrigin(null);
            setWaypoints([]);
            setSelectedAlt(0);
            go('preview');
            void doRoute({ pos, label }, { fromOverride: null, stops: [] });
          }}
          onBack={() => {
            const wasAddingStop = addingStop;
            setPlacePending(null);
            setAddingStop(false);
            if (wasAddingStop && activeRoute) {
              go('preview');
              return;
            }
            go(searchFrom === 'nav' && activeRoute ? 'navigating' : 'home');
          }}
        />
      )}

      {screen === 'steps' && (
        <Suspense fallback={null}>
        <StepsScreen
          steps={guidance?.steps ?? localGuidance?.steps ?? []}
          headingRef={headingRef}
          onBack={() => go('navigating')}
          inferred={!guidance && !!localGuidance}
          engineLabel={provenance ? describeProvenance(provenance.used, provenance.fellBack) : null}
          destination={destination}
          tooSparseToInfer={!guidance && !!localGuidance?.tooSparseToInfer}
        />
        </Suspense>
      )}

      {screen === 'settings' && (
        <Suspense fallback={null}>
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
          themeMode={themeMode}
          setThemeMode={setThemeMode}
          bluetoothSco={bluetoothSco}
          setBluetoothSco={setBluetoothSco}
          avoidances={avoidances}
          setAvoidances={setAvoidances}
          searchSettings={searchSettings}
          setSearchSettings={setSearchSettings}
          provenance={provenance}
          storageNotice={settingsNotice}
          headingRef={headingRef}
          simAppFix={fix}
          guidanceTrace={localGuidance?.guidance.trace}
          simRoute={activeRoute?.geometry ?? null}
          onBack={() => go('home')}
          onImport={() => go('import')}
          onRegions={() => go('regions')}
          onEngines={() => go('engines')}
        />
        </Suspense>
      )}

      {screen === 'engines' && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {screen === 'import' && (
        <Suspense fallback={null}>
        <ImportScreen
          progress={progress}
          error={importError}
          warn={importWarn}
          headingRef={headingRef}
          backRef={importBackRef}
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
        </Suspense>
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
            setDestination({ pos: to,label }); setRoute(next); setRouteError(null); setDegraded([]); setReports([]);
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
  restoring: boolean;
  dataset: OsmDataset | null;
  regionCount: number;
  online: boolean;
  provenance: RouteProvenance | null;
  locationMode: LocationMode;
  locationError: string | null;
  progress: BuildProgress | null;
  places: Partial<Record<PlaceSlot, SavedPlace>>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  bearing: number;
  onNorth: () => void;
  onLocate: () => void;
  layer: LayerId;
  layers: LayerOption[];
  layersOpen: boolean;
  basemapMode: BasemapMode;
  basemapsOnline?: boolean;
  onPickBasemap: (mode: BasemapMode) => void;
  trafficChecking: boolean;
  canCheckTraffic: boolean;
  onToggleLayers: () => void;
  onPickLayer: (id: LayerId) => void;
  onCloseLayers: () => void;
  onCheckTraffic: () => void;
  onPickPlace: (slot: PlaceSlot) => void;
  onSetPlace: (slot: PlaceSlot) => void;
  error: string | null;
  warn?: string | null;
  degraded?: string | null;
  onDismissError?: () => void;
  onDismissWarn?: () => void;
  onDismissDegraded?: () => void;
  route: Route | null;
  onImport: () => void;
  onImportFile: (f: File) => void;
  onRegions: () => void;
  onSaved: () => void;
  onSearch: () => void;
  onContinue: () => void;
  onSettings: () => void;
  onRoute: (pos: LatLng, label: string) => void;
  onClear: () => void;
  destination?: { pos: LatLng; label: string } | null;
  units: 'metric' | 'imperial';
}

function HomeScreen(p: HomeProps) {
  const [dropping, setDropping] = useState(false);
  const { onImportFile } = p;

  // `.home-root` is pointer-events: none so the map underneath is 100%
  // interactive, so drag-and-drop import listens on window instead.
  useEffect(() => {
    const onOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      setDropping(true);
    };
    const onLeave = (e: DragEvent) => { if (!e.relatedTarget) setDropping(false); };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      setDropping(false);
      const f = e.dataTransfer?.files?.[0];
      if (f) onImportFile(f);
    };
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [onImportFile]);

  const hasTray = !!(p.route || p.progress || p.error || p.warn || p.degraded || p.locationError || (p.dataset && !p.progress));

  return (
    <div className={`home-root ${dropping ? 'dropping' : ''}`}>
      <div className="visually-hidden">
        <h1 ref={p.headingRef} tabIndex={-1} className="brand-title">
          Canopy<span className="brand-tail"> Nav</span>
        </h1>
      </div>

      {p.restoring && (
        <div className="restoring-bar" role="status">
          <span style={T.sub3}>Restoring saved maps…</span>
        </div>
      )}

      <div className="home-top">
        <div className="home-top-row" role="search">
          <button className="search-field home-search-pill" onClick={p.onSearch}>
            <IconSearch size={ICON.secondary} color="var(--ink-secondary)" />
            <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>Where to?</span>
          </button>
          <StatusPill
            online={p.online}
            provenance={p.provenance}
            locationMode={p.locationMode}
            locationError={p.locationError}
          />
          <button className="round-btn home-corner-btn" onClick={p.onSettings} aria-label="Settings">
            <IconSettings size={ICON.secondary} />
          </button>
        </div>

        <div className="home-chips">
          <button
            className={`home-chip ${p.places.home ? '' : 'unset'}`}
            onClick={() => {
              const home = p.places.home;
              if (home) p.onRoute(home.pos, home.label);
              else p.onPickPlace('home');
            }}
          >
            <IconHome size={18} />
            <span>{p.places.home?.label ?? 'Home'}</span>
          </button>
          <button
            className={`home-chip ${p.places.work ? '' : 'unset'}`}
            onClick={() => {
              const work = p.places.work;
              if (work) p.onRoute(work.pos, work.label);
              else p.onPickPlace('work');
            }}
          >
            <IconGoto size={18} />
            <span>{p.places.work?.label ?? 'Work'}</span>
          </button>
          <button className="home-chip" onClick={p.onSaved}>
            <IconPin size={18} />
            <span>Saved</span>
          </button>
          <button className="home-chip" onClick={p.onRegions}>
            <IconLayers size={18} />
            <span>Regions</span>
          </button>
          <button className="home-chip" onClick={p.onImport}>
            <IconFile size={18} />
            <span>Import</span>
          </button>
        </div>
      </div>

      <div className="home-map-ctrls">
        {Math.abs(p.bearing) > 1 && (
          <button className="round-btn" onClick={p.onNorth} aria-label="Reset map north">
            <span className="compass-needle" style={{ transform: `rotate(${-p.bearing}deg)` }}>
              <IconCompass size={ICON.secondary} />
            </span>
          </button>
        )}
        <button className="round-btn" onClick={p.onLocate} aria-label="My location">
          <IconLocate size={ICON.secondary} />
        </button>
        <button
          className={`round-btn ${p.layersOpen || p.layer === 'traffic' ? 'on' : ''}`}
          onClick={p.onToggleLayers}
          aria-label="Map layers"
          aria-expanded={p.layersOpen}
        >
          <IconLayers size={ICON.secondary} />
        </button>
      </div>

      {p.layersOpen && (
        <Suspense fallback={null}>
        <NavPanel
          layer={p.layer}
          options={p.layers}
          onPick={p.onPickLayer}
          basemapMode={p.basemapMode}
          basemapsOnline={p.basemapsOnline}
          onPickBasemap={p.onPickBasemap}
          onClose={p.onCloseLayers}
          onCheckTraffic={p.onCheckTraffic}
          checking={p.trafficChecking}
          canCheckTraffic={p.canCheckTraffic}
        />
        </Suspense>
      )}

      {hasTray && (
        <div className="home-tray">
          {p.route && (
            <div className="continue-row">
              <button className="continue-card" onClick={p.onContinue}>
                <div className="continue-left">
                  <div style={T.body3m}>Continue navigation</div>
                  <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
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
            <ImportMessage tone="error" message={p.error} onDismiss={() => p.onDismissError?.()} />
          )}
          {p.warn && (
            <ImportMessage tone="warn" message={p.warn} onDismiss={() => p.onDismissWarn?.()} />
          )}
          {p.degraded && !p.error && (
            <ImportMessage tone="warn" message={p.degraded} onDismiss={() => p.onDismissDegraded?.()} />
          )}
          {p.locationError && (
            <div className="hint-card warn location-card" role="status">
              <IconInfo size={ICON.secondary} />
              <div>
                <div style={T.body3m}>Position unavailable</div>
                <div style={{ ...T.sub3, color: 'var(--ink-on-warn, #EFE0B4)', marginTop: DP.P1 }}>
                  {p.locationError}
                </div>
              </div>
            </div>
          )}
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
      )}

      {dropping && (
        <div className="drop-hint" role="status">
          <div style={T.body1m}>Drop a map pack or .osm extract to import</div>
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
          <span className={`pill-gps ${locationError ? 'bad' : ''}`} style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
            {gpsText}
          </span>
        </>
      )}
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
  basemapMode: BasemapMode;
  basemapsOnline?: boolean;
  onPickBasemap: (mode: BasemapMode) => void;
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
  // Recent average speed (exponentially smoothed), for a speed-based ETA:
  // remaining distance divided by the pace the car is actually keeping beats
  // scaling the provider's whole-trip estimate, and unlike the instantaneous
  // speed it does not collapse at every red light for a single tick.
  const avgSpeedRef = useRef(0);
  useEffect(() => {
    const v = props.speedMps;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      avgSpeedRef.current = avgSpeedRef.current > 0 ? avgSpeedRef.current * 0.7 + v * 0.3 : v;
    }
  }, [props.speedMps]);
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
  // A type-4 maneuver that is not the last one is a waypoint stop, not the
  // destination: surface it as an arrival-at-stop rather than skipping to
  // the next leg's instruction (the old `type !== 4` filter did exactly that).
  const nextManeuverIdx = nextManeuver ? route.maneuvers.indexOf(nextManeuver) : -1;
  const atWaypointStop = nextManeuver?.type === 4
    && nextManeuverIdx >= 0
    && nextManeuverIdx < route.maneuvers.length - 1;
  const stopSoon = atWaypointStop && distToTurn <= ARRIVAL_M;
  // Arrival is a *distance* fact (metres left), not a fraction: 99.5% of a
  // 100 km route is still 500 m out. The progress guard only stops a trivial
  // sub-30 m route reading as arrived before it has moved at all.
  const arriving = !atWaypointStop && (
    (nextManeuver?.type === 4 && distToTurn <= ARRIVAL_M)
    || (remainingM <= ARRIVAL_M && props.progressAlong >= 0.9)
  );

  // ETA from the pace being kept when there is one; else the provider's
  // whole-trip time scaled by the fraction left; else unknown (`NaN` →
  // `formatDuration` prints `—`, never a fabricated "<1 min"/"now").
  const remainingSec = remainingM <= 0
    ? 0
    : avgSpeedRef.current > 1.5
      ? remainingM / avgSpeedRef.current
      : Number.isFinite(route.summary.time) && totalLineM > 0
        ? route.summary.time * (remainingM / totalLineM)
        : NaN;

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
  const instructionText = stopSoon
    ? 'Arriving at stop'
    : nextManeuver?.instruction
      ?? localTurn?.title
      ?? (arriving ? 'Arriving at your destination' : 'Continue');
  const verbalInstruction = nextManeuver
    ? spokenInstructionOf(nextManeuver)
    : localTurn?.verbalInstruction;
  const shield = nextManeuver ? shieldOf(nextManeuver) : localTurn?.shield;
  const exitTo = nextManeuver ? exitToOf(nextManeuver) : localTurn?.exitTo;
  const lanes = useMemo(() => parseLanes(nextManeuver?.lanes), [nextManeuver]);
  const shapeIndex = g ? Math.max(0, g.travelled.length - 1) : (lg?.idx ?? 0);
  const limitKph = speedLimitAt(route, shapeIndex);
  const limitVal = limitKph !== undefined
    ? Math.round(units === 'imperial' ? limitKph * 0.621371 : limitKph)
    : null;
  const speedVal = typeof props.speedMps === 'number' && Number.isFinite(props.speedMps) && props.speedMps >= 0
    ? Math.round(units === 'imperial' ? props.speedMps * 2.23694 : props.speedMps * 3.6)
    : null;
  const speedUnit = units === 'imperial' ? 'mph' : 'km/h';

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
  // Maneuver identity for the voice key: the same instruction text later in
  // the route must not be deduped against its first occurrence.
  const maneuverKey = (() => {
    if (g && nextManeuver) {
      const i = route.maneuvers.indexOf(nextManeuver);
      return i >= 0 ? `r${route.geometry.length}:${i}` : undefined;
    }
    if (lg?.nextStep) {
      const i = lg.steps.indexOf(lg.nextStep);
      return i >= 0 ? `l${i}` : undefined;
    }
    return undefined;
  })();
  const lastSaid = useRef<string | null>(null);
  const spokenNowFor = useRef<string | null>(null);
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
      maneuverKey,
    });
    // In 'alerts' mode, skip calm distance refreshes and routine announcements;
    // speak only imminent turns ('urgent') and arrival ('warm').
    if (audioMode === 'alerts' && u.emotion !== 'urgent' && u.emotion !== 'warm') return;
    // Once the "now" rung has been spoken for this maneuver, do not speak a
    // later distance rung for it again. The now-threshold is speed-adaptive,
    // so slowing down widened the distance band back over the car and the
    // driver heard "Turn right" then "In 75 metres, turn right" — a flip-flop
    // the band key alone cannot prevent (each band is a different key).
    const identity = maneuverKey ?? instructionText;
    if (u.emotion === 'urgent') {
      spokenNowFor.current = identity;
    } else if (spokenNowFor.current === identity) {
      return;
    }
    speak(u);
    return () => { /* keep speaking across re-render; cancel only on mute */ };
  }, [audioMode, voiceAvailable, instructionText, verbalInstruction, laneDist, units, props.speedMps, arriving, maneuverKey]);

  const lastRerouteSpoken = useRef<string | null>(null);
  useEffect(() => {
    const notice = props.rerouteNotice;
    if (!notice) { lastRerouteSpoken.current = null; return; }
    if (audioMode === 'muted' || !voiceAvailable) return;
    // The banner keeps counting down visually, but speech is deduped on the
    // notice *without* its seconds: the backoff message changes every second
    // ("retrying in 29 s", "…28 s"), and speaking each change assertively
    // cancelled real guidance every second of the wait.
    const spokenKey = notice.replace(/\s*·?\s*retrying in \d+\s*s\b.*$/i, '').trim();
    if (lastRerouteSpoken.current === spokenKey) return;
    lastRerouteSpoken.current = spokenKey;
    speak({ text: notice, key: `reroute:${spokenKey}`, priority: 'assertive', emotion: 'urgent' });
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
    const primeSteps = steps.slice(primeStart, primeStart + AHEAD);
    for (let k = 0; k < primeSteps.length; k++) {
      const step = primeSteps[k];
      const gi = primeStart + k;
      // Prompts prime with the *approach* distance — previous maneuver (or
      // route start) to this one — because that is the distance the driver
      // is at when the step becomes the next one. Valhalla steps carry the
      // outgoing maneuver length in `distanceMeters`, so for them the
      // approach is measured here from cumulative shape indices; inferred
      // steps already carry approach distances.
      let legMeters = step.distanceMeters;
      if (g) {
        const prevShape = gi > 0 ? (steps[gi - 1]?.shapeIndex ?? 0) : 0;
        legMeters = lineLength(route.geometry.slice(prevShape, step.shapeIndex + 1));
      }
      for (const u of stepPrompts({
        instruction: step.title,
        verbalInstruction: step.verbalInstruction,
        legMeters,
        units,
        rungs,
        speedMps: speedRef.current,
        maneuverKey: g ? `r${route.geometry.length}:${gi}` : `l${gi}`,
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
  const [sheetExpanded, setSheetExpanded] = useState(false);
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
        Lane guidance strip — shown directly below the maneuver banner when
        the next maneuver includes turn-lane metadata.
      */}
      {!arriving && lanes.length > 0 && (
        <div className="lane-strip" aria-label="Lane guidance">
          {lanes.map((lane, idx) => (
            <span key={idx} className={`lane-cell ${lane.active ? 'active' : ''}`}>
              {laneArrow(lane)}
            </span>
          ))}
        </div>
      )}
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
          {(speedVal !== null || limitVal !== null) && (
            <span className="speed-hud">
              {limitVal !== null && (
                <span className="speed-limit" aria-label={`Speed limit ${limitVal} ${speedUnit}`}>
                  {limitVal}
                </span>
              )}
              {speedVal !== null && (
                <span className={`speed-now ${limitVal !== null && speedVal > limitVal ? 'over' : ''}`}>
                  {speedVal} <small>{speedUnit}</small>
                </span>
              )}
            </span>
          )}
          {!online && <span className="offline-chip">No signal</span>}
          {online && degraded && <span className="offline-chip warn">Local route</span>}
          <span style={T.body3m}>{props.layerName}</span>
          {statusDetail && (
            <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>{statusDetail}</span>
          )}
        </div>
      )}

      {props.layersOpen && (
        <Suspense fallback={null}>
        <NavPanel
          layer={props.layer}
          options={props.layers}
          onPick={props.onPickLayer}
          basemapMode={props.basemapMode}
          basemapsOnline={props.basemapsOnline}
          onPickBasemap={props.onPickBasemap}
          onClose={props.onCloseLayers}
          onCheckTraffic={props.onCheckTraffic}
          checking={props.traffic.status === 'probing'}
          canCheckTraffic={props.route.engine === 'valhalla' && props.traffic.status !== 'probing'}
        />
        </Suspense>
      )}

      {props.reportOpen && (
        <Suspense fallback={null}>
        <ReportPanel
          reports={props.reports}
          onPick={props.onReport}
          onClose={props.onToggleReport}
        />
        </Suspense>
      )}

      {props.tripMenuOpen && (
        <Suspense fallback={null}>
        <TripMenu
          onSteps={() => { props.onToggleTripMenu(); props.onSteps(); }}
          onOverview={() => { props.onToggleTripMenu(); props.onOverview(); }}
          onLayers={props.onToggleLayers}
          onZoom={props.onZoom}
          onClose={props.onToggleTripMenu}
        />
        </Suspense>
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
      <div className={`nav-bottom${sheetExpanded ? ' expanded' : ''}`}>
        <button
          type="button"
          className="sheet-grab"
          aria-expanded={sheetExpanded}
          aria-label={sheetExpanded ? 'Collapse trip details' : 'Expand trip details'}
          onClick={() => setSheetExpanded((o) => !o)}
        >
          <span aria-hidden="true" className="sheet-grab-pill" />
        </button>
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
            {formatDistance(remainingM, units)}
            {Number.isFinite(remainingSec) && remainingM > 0
              ? ` • ${formatClock(new Date(Date.now() + remainingSec * 1000))}`
              : ''}
          </div>
        </div>
        {sheetExpanded && (
          <div className="sheet-extra" style={T.sub3}>
            {instructionText}
            {distToTurn > 0 ? ` · ${formatDistance(distToTurn, units)}` : ''}
            {remainingM > 0 ? ` · ${formatDistance(remainingM, units)} left` : ''}
          </div>
        )}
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

/* ----------------------------- laneArrow ---------------------------- */

function laneArrow(lane: { directions: string[]; activeDirection?: string }): string {
  // The maneuver's own direction in this lane wins over the lane's first
  // permitted direction: a [through, right] lane valid for `right` here
  // must arrow right, not straight.
  const d = (lane.activeDirection ?? lane.directions[0] ?? '').toLowerCase();
  if (d.includes('sharp_left')) return '↰';
  if (d.includes('slight_left')) return '↖';
  if (d.includes('left')) return '←';
  if (d.includes('sharp_right')) return '↱';
  if (d.includes('slight_right')) return '↗';
  if (d.includes('right')) return '→';
  if (d.includes('reverse') || d.includes('uturn')) return '↶';
  return '↑';
}

/* ---------------------------- SearchScreen -------------------------- */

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

function formatOnlineSub(p: Place, distStr: string): string {
  const streetLine = [p.house, p.street].filter(Boolean).join(' ').trim();
  const placeLine = [streetLine, p.city ?? p.suburb ?? p.state].filter(Boolean).join(', ');
  const fallback = p.displayName.split(',').slice(1, 3).join(',').trim();
  const addr = placeLine || fallback;
  return [addr, distStr].filter(Boolean).join(SEP);
}

/** The badge text for a source. */
const SOURCE_LABEL: Record<HitSource, string> = {
  offline: 'Offline', online: 'Online', saved: 'Saved',
};

const QUICK_CATEGORIES: { key: string; label: string }[] = [
  { key: 'fuel', label: 'Gas' },
  { key: 'restaurant', label: 'Food' },
  { key: 'cafe', label: 'Coffee' },
  { key: 'parking', label: 'Parking' },
  { key: 'supermarket', label: 'Groceries' },
  { key: 'hospital', label: 'Hospitals' },
];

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
  searchSettings: SearchSettings;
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
  const [categories, setCategories] = useState<{ key: string; label: string; count: number }[]>([]);
  useEffect(() => {
    let cancelled = false;
    if (!props.regions.length && !props.dataset) {
      setCategories([]);
      return;
    }
    void import('./search/client')
      .then(({ getSearchClient }) => getSearchClient().categories(props.regions, props.dataset))
      .then((list) => {
        if (!cancelled) setCategories(list);
      })
      .catch(() => {
        if (!cancelled) setCategories([]);
      });
    return () => {
      cancelled = true;
    };
  }, [props.regions, props.dataset]);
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
  useEffect(() => { consumedRef.current = props.onInitialQueryConsumed; }, [props.onInitialQueryConsumed]);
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
  useEffect(() => { locationRef.current = biasPoint; }, [biasPoint]);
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
    // A stale result list must not be pickable: while a newer query is still
    // searching (or the box no longer holds the searched term), Enter would
    // route to the previous query's top hit.
    if (busy || searchedTerm !== q.trim()) return;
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
    void import('./search/client')
      .then(({ getSearchClient }) =>
        getSearchClient().suggest(props.regions, props.dataset, searchedTerm, locationRef.current),
      )
      .then((s) => {
        if (!cancelled) setSuggestion(s);
      })
      .catch(() => {
        if (!cancelled) setSuggestion(null);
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
    // Category browse: combine offline gazetteer/SQLite matches with online category search.
    if (cat) {
      const near = locationRef.current;
      const multi = props.regions.length > 1;
      const dist = (pos: LatLng) =>
        formatDistance(haversineM(near[0], near[1], pos[0], pos[1]), props.units);
      const distScore = (pos: LatLng) =>
        1000 / (1 + haversineM(near[0], near[1], pos[0], pos[1]) / 1000);

      let cancelled = false;
      const aborted = new AbortController();
      let latestLocalHits: SearchHit[] = [];
      let latestOnlineHits: SearchHit[] = [];
      setBusy(true);
      setErr(null);

      const offlineTask = import('./search/client')
        .then(({ getSearchClient }) =>
          getSearchClient().browseCategory(props.regions, props.dataset, cat, near, 25),
        )
        .then((hits) => {
          if (cancelled) return;
          latestLocalHits = hits.map((h) => ({
            label: displayGazName(h.entry),
            identity: h.entry.id,
            sub: `${searchContext(h.entry, multi ? h.regionName : props.regions[0]?.name)}${SEP}${dist([h.entry.lon, h.entry.lat])}`,
            typeIcon: searchType(h.entry).icon,
            pos: [h.entry.lon, h.entry.lat] as LatLng,
            source: 'offline' as const,
            score: h.score,
          }));
          setResults(mergeHits(latestLocalHits, latestOnlineHits));
        })
        .catch(() => {
          if (!cancelled) setResults(mergeHits(latestLocalHits, latestOnlineHits));
        });

      const tasks: Promise<unknown>[] = [offlineTask];
      if (props.online) {
        const onlineTask = import('./nav/searchProviders')
          .then(({ searchCategoryOnlineWithProvider }) =>
            searchCategoryOnlineWithProvider(cat, near, {
              limit: 12,
              signal: aborted.signal,
              config: props.searchSettings,
            }),
          )
          .then((places) => {
            if (cancelled) return;
            latestOnlineHits = places.map((p: Place) => ({
              label: p.name,
              identity: p.id,
              sub: formatOnlineSub(p, dist([p.lon, p.lat])),
              pos: [p.lon, p.lat] as LatLng,
              source: 'online' as const,
              score: distScore([p.lon, p.lat]) + (p.importance ?? 0),
            }));
            setResults(mergeHits(latestLocalHits, latestOnlineHits));
          })
          .catch((e) => {
            if (!cancelled && (e as { name?: string } | null)?.name !== 'AbortError') {
              setErr('Online category search unavailable — showing offline results only.');
            }
          });
        tasks.push(onlineTask);
      }

      void Promise.allSettled(tasks).then(() => {
        if (!cancelled) setBusy(false);
      });
      return () => { cancelled = true; aborted.abort(); };
    }
    const term = q.trim();
    // Every early return below has to clear `busy`. It used to return without
    // doing so, so backing out of a query mid-flight — "Ca" then "C" — left the
    // screen saying "Searching…" with no results and no way out but typing a new
    // two-character query.
    if (term.length < 2) { setResults([]); setBusy(false); setErr(null); setSearchedTerm(''); return; }
    let cancelled = false;
    // The in-flight online request, aborted when the query is superseded.
    const aborted = new AbortController();
    const here = locationRef.current;
    const multi = props.regions.length > 1;
    const dist = (pos: LatLng) =>
      formatDistance(haversineM(here[0], here[1], pos[0], pos[1]), props.units);

    let latestLocalHits: SearchHit[] = [];
    let latestSavedHits: SearchHit[] = [];
    let latestOnlineHits: SearchHit[] = [];
    let offlineSettled = false;
    let onlineSettled = !props.online;

    setBusy(true);
    setErr(null);
    setSearchedTerm(term);

    const finishIfDone = () => {
      if (!cancelled && offlineSettled && onlineSettled) {
        setBusy(false);
      }
    };

    const offlineTimer = setTimeout(async () => {
      try {
        const [gaz, merge, clientMod] = await Promise.all([
          import('./search/gaz'),
          import('./search/merge'),
          import('./search/client'),
        ]);
        if (cancelled) return;
        const query = gaz.parseQuery(term);
        const workerHits = await clientMod
          .getSearchClient()
          .search(props.regions, props.dataset, term, here, multi ? 20 : 12);
        if (cancelled) return;

        latestLocalHits = workerHits.map((h) => ({
          label: displayGazName(h.entry),
          identity: h.entry.id,
          sub: `${searchContext(h.entry, multi ? h.regionName : props.regions[0]?.name)}${SEP}${dist([h.entry.lon, h.entry.lat])}`,
          typeIcon: searchType(h.entry).icon,
          pos: [h.entry.lon, h.entry.lat] as LatLng,
          source: 'offline' as const,
          score: h.score,
        }));

        latestSavedHits = [];
        if (query) {
          for (const [slot, p] of Object.entries(props.places) as [PlaceSlot, SavedPlace][]) {
            const s = merge.scoreSavedHit(query, p.label, p.pos, here);
            if (s != null) {
              latestSavedHits.push({
                label: p.label,
                sub: slot === 'home' ? 'Home' : 'Work',
                pos: p.pos,
                source: 'saved' as const,
                score: s,
              });
            }
          }
        }

        setResults(mergeHits(latestLocalHits, latestSavedHits, latestOnlineHits));
      } catch {
        // Keep any online or saved hits if offline search fails unexpectedly.
      } finally {
        offlineSettled = true;
        finishIfDone();
      }
    }, 60);

    const onlineTimer = props.online
      ? setTimeout(async () => {
          try {
            const [gaz, merge, providers] = await Promise.all([
              import('./search/gaz'),
              import('./search/merge'),
              import('./nav/searchProviders'),
            ]);
            if (cancelled) return;
            const query = gaz.parseQuery(term);
            const places = await providers.searchOnline(term, {
              near: here,
              limit: 15,
              signal: aborted.signal,
              config: props.searchSettings,
            });
            if (!cancelled && query) {
              latestOnlineHits = places.map((p: Place) => ({
                label: p.name,
                identity: p.id,
                sub: formatOnlineSub(p, dist([p.lon, p.lat])),
                pos: [p.lon, p.lat] as LatLng,
                source: 'online' as const,
                score: merge.scoreOnlineHit(query, p.name, p.importance, [p.lon, p.lat], here, p.brand),
              }));
              setResults(mergeHits(latestLocalHits, latestSavedHits, latestOnlineHits));
            }
          } catch (e) {
            // A superseded request is not a failure to apologise for: the newer
            // query is already on screen, and the card would describe a problem
            // the driver cannot see and did not cause.
            if (!cancelled && (e as { name?: string } | null)?.name !== 'AbortError') {
              setErr('Online search unavailable — showing offline results only.');
            }
          } finally {
            onlineSettled = true;
            finishIfDone();
          }
        }, 300)
      : undefined;

    return () => {
      cancelled = true;
      aborted.abort();
      clearTimeout(offlineTimer);
      if (onlineTimer !== undefined) clearTimeout(onlineTimer);
    };
    // `props.location` is intentionally NOT a dependency and `locationKey` is
    // its stand-in; the body reads the live value from `locationRef`. Adding
    // `props.location` here is exactly the bug this note exists to prevent — see
    // `locationKey` above — and `test/audit-regressions.spec.ts` asserts the raw
    // array stays out of this dependency list. (The list is complete without a
    // lint suppression now, which is itself worth keeping true.)
  }, [q, cat, props.dataset, props.online, locationKey, props.regions, props.places, props.units, props.searchSettings, locationRef, bias]);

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
          <IconSearch size={ICON.secondary} color="var(--ink-secondary)" />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              const next = e.target.value;
              if (next.length > 0 && cat) setCat(null);
              setQ(next);
            }}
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
            style={{ ...T.body1, background: 'transparent', border: 'none', outline: 'none', color: 'var(--ink-primary)' }}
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
        {!q && !cat && (
          <div className="chip-row" role="group" aria-label="Quick categories">
            {QUICK_CATEGORIES.map((c) => (
              <button
                key={c.key}
                type="button"
                className="chip"
                onClick={() => { setCat(c.key); setQ(''); }}
              >
                {c.label}
              </button>
            ))}
          </div>
        )}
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
              <span style={T.body3m}>
                Browsing {QUICK_CATEGORIES.find((c) => c.key === cat)?.label
                  ?? categories.find((c) => c.key === cat)?.label
                  ?? cat}
              </span>
              <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                {busy ? 'Searching nearby…' : `${results.length} nearby`}
              </span>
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
            <div style={{ ...T.body3, color: 'var(--ink-secondary)' }} role="status">Searching…</div>
          )}
          {busy && results.length > 0 && !cat && (
            <div style={{ ...T.body3, color: 'var(--ink-secondary)' }} role="status">Searching…</div>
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
              <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1 }}>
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
              <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>{r.sub}</span>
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
              <IconChevronRight size={ICON.secondary} color="var(--ink-tertiary)" />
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
                      <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>{r.sub}</span>
                    </span>
                    <span className="result-tail">
                      <span className={`source-tag ${r.source}`}>{SOURCE_LABEL[r.source]}</span>
                      <IconChevronRight size={ICON.secondary} color="var(--ink-tertiary)" />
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
                      <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                        {formatDistance(haversineM(props.location[0], props.location[1], r.pos[0], r.pos[1]), props.units)}
                      </span>
                    </span>
                    <span className="result-tail">
                      <IconChevronRight size={ICON.secondary} color="var(--ink-tertiary)" />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {!q && !cat && categories.filter((c) => !QUICK_CATEGORIES.some((qc) => qc.key === c.key)).length > 0 && (
          <>
            <div className="section-head" style={{ ...T.body3m, marginTop: DP.P4 }}>Browse</div>
            <div className="chip-row">
              {categories
                .filter((c) => !QUICK_CATEGORIES.some((qc) => qc.key === c.key))
                .map((c) => (
                  <button key={c.key} className="chip" onClick={() => { setCat(cat === c.key ? null : c.key); setQ(''); }}>
                    {c.label}
                    <span style={{ ...T.sub3, color: 'var(--ink-secondary)', marginLeft: 8 }}>{c.count}</span>
                  </button>
                ))}
            </div>
          </>
        )}

        {!q && (
          <div className="hint-card" style={{ marginTop: DP.P4 }}>
            <div style={T.body3m}>Try</div>
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1 }}>
              street names, “123 Main St”, park or shop names
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
