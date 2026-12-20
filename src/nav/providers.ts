/**
 * Routing provider abstraction.
 *
 * The app is offline-first but may regain connectivity mid-trip, so routing is
 * a *chain* of providers rather than a single endpoint:
 *
 *   local (.osm graph, always available)
 *     -> online Valhalla presets (used only when a network route is better)
 *
 * Once a route is fetched it is snapshotted into memory: maneuvers, geometry,
 * ETA and every intermediate leg are all resolved client-side. Losing signal
 * mid-trip therefore degrades gracefully — guidance continues, traffic and
 * rerouting become unavailable, and the UI says so instead of breaking.
 */

import type { LatLng } from '../geo';
import {
  routeOnValhalla,
  valhallaStatus,
  RoutingError,
  type Costing,
  type Route,
  type RouteAvoidances,
} from './valhalla';
import { routeOnGraph, type GraphRouteOptions, type OsmDataset, type RouteResult } from '../osm/engine.worker';
import type { LocalValhallaClient } from './valhalla-local';

/**
 * The two offline engines' labels, used as their provider labels too.
 *
 * One concept per label because the settings list now shows them as separate
 * sources: the driver picks a Valhalla pack or the imported map *deliberately*,
 * and the trace, the provenance line and the picker all name the same thing.
 */
export const OFFLINE_VALHALLA_LABEL = 'Offline Valhalla';
export const OFFLINE_GRAPH_LABEL = 'Offline (.osm) — deprecated';

export type ProviderId = 'local-valhalla' | 'local' | 'valhalla-fossgis' | 'valhalla-simplerouting' | 'valhalla-custom';

export interface Provider {
  id: ProviderId;
  label: string;
  subtitle: string;
  /** Requires connectivity. */
  online: boolean;
  endpoint: string;
  /** Extra headers, e.g. the bearer token simplerouting.io requires. */
  headers?: Record<string, string>;
  requiresKey?: boolean;
  /**
   * Whether this source produces real turn-by-turn instructions.
   *
   * A property of the *engine*, not of the request: Valhalla (hosted or
   * pack-backed) generates maneuvers; the in-app graph engine generates a line
   * and nothing else. Before the offline sources split (§17.7) this was
   * inferred from `online`, which was true of hosted Valhalla and false of the
   * pack engine for entirely accidental reasons.
   */
  maneuvers: boolean;
}

export const PROVIDERS: readonly Provider[] = [
  {
    id: 'local-valhalla',
    label: OFFLINE_VALHALLA_LABEL,
    subtitle: 'Real turn-by-turn from a Valhalla routing pack on this device. No network needed.',
    online: false,
    endpoint: '',
    maneuvers: true,
  },
  {
    id: 'local',
    label: OFFLINE_GRAPH_LABEL,
    subtitle: 'Deprecated graph routing for raw .osm / .osm.pbf imports only. Service regions use Valhalla packs.',
    online: false,
    endpoint: '',
    maneuvers: false,
  },
  {
    id: 'valhalla-fossgis',
    label: 'Valhalla — FOSSGIS',
    subtitle: 'Public community demo server. Best quality, rate-limited.',
    online: true,
    endpoint: 'https://valhalla1.openstreetmap.de',
    maneuvers: true,
  },
  {
    id: 'valhalla-simplerouting',
    label: 'Valhalla — Simplerouting.io',
    subtitle: 'Hosted Valhalla. Requires an API key.',
    online: true,
    endpoint: 'https://api.simplerouting.io/valhalla',
    requiresKey: true,
    headers: { Authorization: '' },
    maneuvers: true,
  },
  {
    id: 'valhalla-custom',
    label: 'Valhalla — custom',
    subtitle: 'Point at your own valhalla_service instance.',
    online: true,
    endpoint: '',
    maneuvers: true,
  },
];

/** The offline sources, in preference order: the pack engine first. */
export const LOCAL_ENGINES: readonly ProviderId[] = ['local-valhalla', 'local'];

export interface RouteRequest extends RouteAvoidances {
  from: LatLng;
  to: LatLng;
  /** Optional intermediate stopovers inserted between `from` and `to`. */
  waypoints?: LatLng[];
  costing?: Costing;
  units?: 'km' | 'miles';
  avoid?: LatLng[][];
  /** Ask the provider for up to N genuinely distinct alternate paths. */
  alternates?: number;
  /** Traffic timing mode (`'now'` for live traffic, `'free'` for free-flow). */
  trafficMode?: 'now' | 'free';
  provider: ProviderId;
  /**
   * Ordered engines to try, best first.
   *
   * Optional so the single-provider call shape stays valid: when absent the plan
   * is derived from `provider` exactly as it behaved before plans existed (an
   * online provider still falls through to the local engine).
   */
  plan?: ProviderId[];
  /**
   * Treat the plan as the whole world: never append the offline engine, and fail
   * with an explanation rather than a generic "no route".
   *
   * Walking *within* the plan is still allowed — that is what `any-online` means,
   * since its plan is three hosted engines and stopping at the first failure
   * would make the choice a lie.
   */
  strict?: boolean;
}

/** What happened to one engine during a route request. */
export type AttemptOutcome = 'served' | 'failed' | 'skipped' | 'not-tried';

/**
 * One row of the engine trace.
 *
 * Every engine on the plan gets a row, including the ones never reached
 * (`not-tried`). A trace that only lists what was tried cannot answer "why did
 * it use that engine", which is the question this whole record exists to answer.
 */
export interface EngineAttempt {
  engine: ProviderId;
  label: string;
  online: boolean;
  outcome: AttemptOutcome;
  /** Why it was skipped or failed. Null only when it served the route. */
  reason: string | null;
  /** Wall-clock cost, when an attempt was actually made. */
  ms: number | null;
}

export type RouteAttempt =
  | { provider: ProviderId; ok: true; route: Route }
  | { provider: ProviderId; ok: false; reason: string; fatal: boolean };

export interface RouteOutcome {
  route: Route;
  /** Which provider actually served it. */
  used: ProviderId;
  /** Providers that were tried and failed, for the UI banner. */
  degraded: { provider: ProviderId; reason: string }[];
  /** Every engine on the plan and what became of it, in order. */
  attempts: EngineAttempt[];
  /**
   * True when the engine that answered was not the one that was asked for.
   *
   * Worth showing on its own: the route is valid, but it came from somewhere
   * other than where the driver pointed, and its capabilities differ (the local
   * engine has no maneuvers, so turn-by-turn is simply absent).
   */
  fellBack: boolean;
}

export class NoRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoRouteError';
  }
}

/**
 * Normalise the local engine's output into the shared `Route` shape.
 *
 * The bbox is reduced with a loop rather than `Math.min(...geometry.map(...))`:
 * spreading one argument per point exceeds the engine's argument limit at
 * roughly 125 000 points, which a provincial extract reaches easily — and this
 * function runs in the *offline fallback*, so a stack overflow here would take
 * down the very path that exists to keep the trip alive.
 */
export function localToRoute(r: RouteResult, units: 'km' | 'miles'): Route {
  let minLat = Infinity, minLon = Infinity, maxLat = -Infinity, maxLon = -Infinity;
  for (const [lon, lat] of r.geometry) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  if (!r.geometry.length) { minLat = minLon = 0; maxLat = maxLon = 0; }

  const summary = {
    length: r.metres,
    time: r.time,
    min_lat: minLat,
    min_lon: minLon,
    max_lat: maxLat,
    max_lon: maxLon,
  };
  return {
    geometry: r.geometry,
    legs: [{ geometry: r.geometry, maneuvers: [], summary }],
    maneuvers: [],
    summary,
    units,
    engine: 'osm-local',
    ...(r.speedLimitSegments?.length ? { speedLimitSegments: r.speedLimitSegments } : {}),
  };
}

/**
 * Route `from → …waypoints → to` on the point-to-point graph engine by
 * chaining legs. Returns null if any leg has no path.
 */
function routeGraphVia(
  graph: NonNullable<OsmDataset['graph']>,
  from: LatLng,
  waypoints: LatLng[],
  to: LatLng,
  opts?: GraphRouteOptions,
): RouteResult | null {
  const points = [from, ...waypoints, to];
  const geometry: LatLng[] = [];
  const steps: RouteResult['steps'] = [];
  const speedLimitSegments: NonNullable<RouteResult['speedLimitSegments']> = [];
  let metres = 0;
  let time = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const leg = routeOnGraph(graph, points[i], points[i + 1], opts);
    if (!leg) return null;
    // Re-base this leg's limit spans onto the joined geometry and merge
    // across the joint, exactly as routeOnGraph merges within a leg.
    for (const seg of leg.speedLimitSegments ?? []) {
      const fromM = metres + seg.fromM;
      const toM = metres + seg.toM;
      const prev = speedLimitSegments[speedLimitSegments.length - 1];
      if (prev && prev.kph === seg.kph && Math.abs(prev.toM - fromM) < 1) {
        prev.toM = toM;
      } else {
        speedLimitSegments.push({ fromM, toM, kph: seg.kph });
      }
    }
    metres += leg.metres;
    time += leg.time;
    steps.push(...leg.steps);
    for (let j = 0; j < leg.geometry.length; j++) {
      // Consecutive legs share the joint vertex; keep one copy.
      if (j === 0 && geometry.length) continue;
      geometry.push(leg.geometry[j]);
    }
  }
  return {
    geometry, metres, time, steps, engine: 'osm-local',
    ...(speedLimitSegments.length ? { speedLimitSegments } : {}),
  };
}

/** True if we plausibly have connectivity. Cheap, no round-trip. */
export function isOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export type ConnectivityListener = (online: boolean) => void;

/**
 * Observe connectivity. `navigator.onLine` only reports link state, so we also
 * treat any network failure during routing as an offline signal.
 */
export function watchConnectivity(cb: ConnectivityListener): () => void {
  const up = () => cb(true);
  const down = () => cb(false);
  window.addEventListener('online', up);
  window.addEventListener('offline', down);
  return () => {
    window.removeEventListener('online', up);
    window.removeEventListener('offline', down);
  };
}

/**
 * Resolve a route, walking an ordered plan of engines.
 *
 * The plan is the visibility surface and the fallback policy in one: each engine
 * is tried in turn, every outcome recorded, and the engine that actually
 * answered is reported as `used` — never the one that was asked for.
 *
 * ## What `strict` does, and what it does not
 *
 * This used to say "`strict` stops the walk after the first real attempt so a pinned
 * engine fails loudly instead of quietly answering from somewhere else." **It does
 * not, and it should not** — `RouteRequest.strict` is the authority, and it says
 * walking *within* the plan is still allowed, because `any-online`'s plan is three
 * hosted engines and stopping at the first failure would make the choice a lie.
 *
 * So `strict` means two things, and only two: it **never appends** the offline engine
 * to the plan, and it words the failure as "fallback is off" rather than as a generic
 * "no route". A caller that supplies a plan containing `local` has supplied it, and
 * it is honoured.
 */
export async function resolveRoute(
  req: RouteRequest,
  dataset: OsmDataset | null,
  providerState: { endpoint?: string; apiKey?: string; packWarning?: string; packBacked?: boolean },
  /**
   * Caller-side cancellation, composed with each provider's own timeout.
   *
   * Best effort by design: it saves the socket, not the search. `routeOnGraph` is
   * a synchronous A* walk, so a cancelled request still finishes its local
   * routing and its answer is discarded by `RequestGate.assertLive` at the call
   * site. What this buys is that a twenty-second request the driver has abandoned
   * stops occupying the radio — which on a metered automotive connection is the
   * part that costs something.
   */
  signal?: AbortSignal,
  /**
   * The offline Valhalla engine (routing pack on the device), when one is
   * configured.
   *
   * Optional and explicit rather than a module singleton: `local` is *two*
   * engines behind one id, and only the caller knows which offline engines it
   * actually has. Tests pass a constructed client; the app passes its
   * singleton. When absent, `local` means the in-app graph alone, exactly as
   * before packs existed.
   */
  local?: LocalValhallaClient | null,
): Promise<RouteOutcome> {
  const units = req.units ?? 'km';
  const strict = req.strict ?? false;
  const meta = (id: ProviderId) => PROVIDERS.find((p) => p.id === id);

  // Preserve the pre-plan call shape: an online provider still falls through to
  // the local engine, a local one never does.
  // Normalise unknown ids to the offline engine, which is what an unrecognised
  // provider has always meant: no route is better than a crash.
  //
  // The legacy call shape, and the one place `strict` was being ignored entirely.
  //
  // `RouteRequest.strict` says "never append the offline engine", and this appended it
  // unconditionally for an online `provider`. So `resolveRoute({ provider:
  // 'valhalla-fossgis', strict: true })` — no plan at all — built
  // `['valhalla-fossgis', 'local']`, and if the pinned engine could not route, the
  // **offline engine answered** and reported `fellBack: true`. That is precisely what
  // the flag exists to prevent, reached by the one call shape that did not consult it.
  //
  // Both app call sites pass an explicit `plan`, and `planRoute` omits `local` when
  // fallback is off, so nothing in the app reached this. The tests missed it for a
  // matching reason: `test/engines.spec.ts` notes that "a strict plan never contains
  // the offline engine", which is true of `planRoute`'s output and was being treated
  // as a property of `resolveRoute`.
  const plan: ProviderId[] = (req.plan !== undefined
    ? req.plan
    : meta(req.provider)?.online && !strict
      ? [req.provider, ...LOCAL_ENGINES]
      : [req.provider]
  ).map((id) => (meta(id) ? id : ('local' as ProviderId)));

  const attempts: EngineAttempt[] = plan.map((engine) => ({
    engine,
    label: meta(engine)?.label ?? engine,
    online: meta(engine)?.online ?? false,
    outcome: 'not-tried',
    reason: null,
    ms: null,
  }));
  const degraded: { provider: ProviderId; reason: string }[] = [];
  /**
   * What the offline Valhalla engine said when it declined, kept for the
   * closing sentence.
   *
   * Each source now has its own row, so the *trace* is complete; this is for
   * the one-line headline the driver reads, where "no route found" after a pack
   * engine failed for a *reason* would throw that reason away.
   */
  let packFailure: string | null = null;
  let graphFailed = false;
  /**
   * `degraded` is what the UI banner shows, so it stays narrow: only the reasons
   * that actually cost something — a request we could not make because there was
   * no link, or no key. Everything else (a missing endpoint, an engine that
   * simply lost) is recorded on the attempt row, which is the surface built to
   * hold detail the banner has no room for.
   */
  const skip = (row: EngineAttempt, reason: string, report = false) => {
    row.outcome = 'skipped';
    row.reason = reason;
    if (report) degraded.push({ provider: row.engine, reason });
  };

  for (let i = 0; i < plan.length; i++) {
    const id = plan[i];
    const row = attempts[i];
    const provider = meta(id)!;

    if (provider.online) {
      const endpoint = id === 'valhalla-custom' ? (providerState.endpoint ?? '') : provider.endpoint;

      // Don't send a request we know cannot succeed: a hosted provider that
      // needs a key and has none would otherwise come back 401 and surface as a
      // server error instead of "API key required".
      if (!isOnline()) skip(row, 'No network connection', true);
      else if (provider.requiresKey && !providerState.apiKey) skip(row, 'API key required', true);
      else if (!endpoint) skip(row, 'No endpoint configured');
      else {
        const t0 = Date.now();
        try {
          const route = await routeOnValhalla(
            {
              from: req.from,
              to: req.to,
              ...(req.waypoints !== undefined ? { waypoints: req.waypoints } : {}),
              costing: req.costing,
              units,
              avoid: req.avoid,
              ...(req.costing !== 'multimodal' && req.alternates !== undefined ? { alternates: req.alternates } : {}),
              ...(req.trafficMode !== undefined ? { trafficMode: req.trafficMode } : {}),
              ...(req.avoidTolls !== undefined ? { avoidTolls: req.avoidTolls } : {}),
              ...(req.avoidHighways !== undefined ? { avoidHighways: req.avoidHighways } : {}),
              ...(req.avoidFerries !== undefined ? { avoidFerries: req.avoidFerries } : {}),
            },
            endpoint,
            authHeaders(provider, providerState),
            signal,
          );
          // A cancelled request must not fall through to the next engine. The
          // abort surfaces as a `RoutingError` from `fetchWithTimeout`, and
          // without this the offline engine would be asked for a route the app
          // has already abandoned — reporting a real failure for a request
          // nobody is waiting for, and possibly drawing it.
          if (signal?.aborted) throw signal.reason;
          row.outcome = 'served';
          row.ms = Date.now() - t0;
          return { route, used: id, degraded, attempts, fellBack: degraded.length > 0 || i > 0 };
        } catch (err) {
          // Same reasoning for the failure path: a cancellation is not a provider
          // failure, so it must not be recorded as one, appended to `degraded`, or
          // allowed to become the reason the whole request failed.
          if (signal?.aborted) throw signal.reason;
          const reason =
            err instanceof RoutingError ? err.message : (err as Error).message || 'Routing request failed';
          row.outcome = 'failed';
          // `message` is what the driver reads; `detail` is the server's own
          // words. The trace is the surface a person debugging this app reads,
          // so it gets both — but the raw text never becomes the headline.
          row.reason = err instanceof RoutingError && err.detail
            ? `${reason} (${err.detail})`
            : reason;
          row.ms = Date.now() - t0;
          degraded.push({ provider: id, reason });

          // A 4xx from Valhalla is a bad request, not a network problem, so
          // trying the offline engine would only produce a second wrong answer.
          const fatal = err instanceof RoutingError && typeof err.status === 'number' &&
            err.status < 500 && err.status !== 429;
          // Every driver-facing reason is a complete sentence, so appending a
          // full stop unconditionally produced "...for this pair.." in a red
          // card. Composed through `withStop` so the punctuation is a
          // property of the reason, not a guess at the call site.
          if (fatal) throw new NoRouteError(withStop(reason));
        }
      }
    } else if (id === 'local-valhalla') {
      if (providerState.packWarning) { skip(row,providerState.packWarning,true); packFailure = providerState.packWarning; continue; }
      /**
       * The offline Valhalla engine: a routing pack on the device.
       *
       * Same engine as the hosted providers — real maneuvers, no network — and
       * its own source in the plan, so a declined pair is a failed row here and
       * the *next* source (often the imported map) answers in its own row. The
       * composite that used to hide this behind one id is gone (§17.7).
       */
      if (!local?.ready()) {
        skip(row, 'No routing pack installed');
      } else {
        const t0 = Date.now();
        try {
          const route = await local.route({
            from: req.from,
            to: req.to,
            ...(req.waypoints !== undefined ? { waypoints: req.waypoints } : {}),
            costing: req.costing,
            units,
            avoid: req.avoid,
            ...(req.costing !== 'multimodal' && req.alternates !== undefined ? { alternates: req.alternates } : {}),
            ...(req.trafficMode !== undefined ? { trafficMode: req.trafficMode } : {}),
            ...(req.avoidTolls !== undefined ? { avoidTolls: req.avoidTolls } : {}),
            ...(req.avoidHighways !== undefined ? { avoidHighways: req.avoidHighways } : {}),
            ...(req.avoidFerries !== undefined ? { avoidFerries: req.avoidFerries } : {}),
          });
          if (signal?.aborted) throw signal.reason;
          row.outcome = 'served';
          row.ms = Date.now() - t0;
          return {
            route,
            used: id,
            degraded,
            attempts,
            fellBack: degraded.length > 0 || i > 0,
          };
        } catch (err) {
          // A cancellation is not an engine failure (see the hosted branch).
          if (signal?.aborted) throw signal.reason;
          packFailure = err instanceof Error ? err.message : String(err);
          row.outcome = 'failed';
          row.ms = Date.now() - t0;
          row.reason = packFailure;
        }
      }
    } else {
      // What this engine cannot honour is refused loudly (a visible skip
      // row + fall-through to the next engine), never silently dropped:
      // the old behaviour served a motorway car route to a user who had
      // picked Walk + Avoid tolls, with the trace reading plain "served".
      //
      // Honoured here: waypoints (leg-chained), units, avoid-tolls,
      // avoid-highways and avoid polygons (all real graph constraints),
      // and avoid-ferries vacuously — ferry ways never enter the graph,
      // so the constraint cannot be violated. Refused: multimodal and
      // bicycle/pedestrian costing (the graph holds car classes only, so
      // a "route" would be the wrong mode entirely). Alternates and live
      // traffic are different: they are opportunistic enrichments the app
      // asks for on every request, and refusing the graph for them would
      // leave a purely-offline user with no route at all — so those serve
      // degraded, with a note on the outcome saying what was downgraded.
      const unsupported =
        req.costing === 'multimodal'
          ? 'Transit routing requires Valhalla; offline graph routing does not support multimodal'
          : req.costing === 'bicycle' || req.costing === 'pedestrian'
            ? `Offline graph routing drives only; ${req.costing} routing requires Valhalla (a routing pack or hosted engine)`
            : null;
      if (unsupported) {
        skip(row, unsupported);
        continue;
      }
      const downgrades: string[] = [];
      if (typeof req.alternates === 'number' && req.alternates > 0) {
        downgrades.push('single route (alternatives comparison needs an online engine)');
      }
      if (req.trafficMode === 'now') {
        downgrades.push('free-flow times (live traffic needs an online engine)');
      }
      if (providerState.packBacked || dataset?.buildId || dataset?.basemap) {
        skip(row, 'Service regions route only with Valhalla packs; legacy A* is not permitted');
        continue;
      }
      // The in-app graph engine: geometry and timing, no maneuvers.
      //
      // `routeOnGraph` is point-to-point only, so intermediate stops are
      // routed leg by leg and concatenated (joint vertices de-duplicated,
      // times/metres summed, steps carried over in order). Without this the
      // offline fallback silently *dropped* every waypoint.
      const t0 = Date.now();
      const r = dataset?.graph ? routeGraphVia(dataset.graph, req.from, req.waypoints ?? [], req.to, {
        avoidTolls: req.avoidTolls,
        avoidHighways: req.avoidHighways,
        avoidPolygons: req.avoid,
      }) : null;
      if (r) {
        row.outcome = 'served';
        row.ms = Date.now() - t0;
        if (downgrades.length) {
          degraded.push({ provider: id, reason: `Offline map route: ${downgrades.join('; ')}.` });
        }
        return {
          route: localToRoute(r, units),
          used: id,
          degraded,
          attempts,
          fellBack: degraded.length > 0 || i > 0,
        };
      }
      row.outcome = 'failed';
      row.ms = Date.now() - t0;
      row.reason = dataset
        ? 'No route in the offline map for this pair'
        : 'No offline map loaded';
      graphFailed = true;
    }
  }

  // With fallback off the offline engine was never consulted, so the old closing
  // message ("no route found in the offline map") would blame a map that was
  // never asked. Say what actually happened instead.
  //
  // When the pack engine declined for a *reason*, that reason leads: "no route
  // found" after "the map has no road near the start" would throw away the one
  // sentence that says why. Both offline sources failing is the combined
  // account; one failing is its own.
  const offlineReason = packFailure
    ? graphFailed && dataset
      ? `${packFailure} The imported map had no route for this pair either.`
      : packFailure
    : null;
  throw new NoRouteError(
    strict
      ? degraded[0]?.reason
        ? `${withStop(degraded[0].reason)} Fallback is off, so no other engine was tried.`
        : offlineReason
          ? `${withStop(offlineReason)} Fallback is off, so no other engine was tried.`
          : 'The selected engine could not route. Fallback is off, so no other engine was tried.'
      : degraded.length
        ? `${withStop(degraded[0].reason)} No route found in the offline map for this pair.`
        : offlineReason
          ? withStop(offlineReason)
          : 'No route found. Import an .osm file covering this area, or connect to the network.',
  );
}

/** Check whether a provider is currently usable, for the settings screen. */
/**
 * Headers that authenticate a request to a provider, when it needs any.
 *
 * One definition for the route path and the probe path. The probe used to send
 * nothing and so could never confirm a key-gated engine — "Test" on
 * Simplerouting.io reported "Unreachable" for a perfectly good key.
 */
function authHeaders(
  p: Provider,
  state: { endpoint?: string; apiKey?: string },
): Record<string, string> | undefined {
  return p.id === 'valhalla-simplerouting' && state.apiKey
    ? { Authorization: `Bearer ${state.apiKey}` }
    : undefined;
}
/**
 * One terminal full stop, whatever the reason already ends with.
 *
 * Reasons are complete sentences assembled from several sources — this app's
 * own, Valhalla's, and `RoutingError.message` — and the punctuation was
 * previously decided at the call site (`${reason}.`), which printed
 * "…for this pair.." every time a translated server message was fatal. Two
 * sentences composed together need the same treatment as one, so both the
 * single-sentence and two-sentence paths use this.
 */
const withStop = (s: string) => `${s.replace(/[.\s]+$/, '')}.`;

export async function probeProvider(p: Provider, state: { endpoint?: string; apiKey?: string }) {
  if (!p.online) return { ok: true, detail: 'Always available' };
  const endpoint = p.id === 'valhalla-custom' ? (state.endpoint ?? '') : p.endpoint;
  if (!endpoint) return { ok: false, detail: 'No endpoint configured' };
  if (p.requiresKey && !state.apiKey) return { ok: false, detail: 'API key required' };
  try {
    // Authenticated exactly like a route request — see `authHeaders`.
    const s = await valhallaStatus(endpoint, { headers: authHeaders(p, state) });
    return s.ok
      ? { ok: true, detail: s.version ? `Valhalla ${s.version}` : 'Reachable' }
      : { ok: false, detail: unreachable(s.reason ?? 'it did not answer') };
  } catch (e) {
    // A probe answers with a verdict; it never throws one. The Test button is
    // the only caller, and a rejected promise there left its row reading
    // "Testing…" for the rest of the session.
    return { ok: false, detail: unreachable(e instanceof Error ? e.message : 'the request failed') };
  }
}

/** "Unreachable — the server answered HTTP 502", with the reason as a clause. */
const unreachable = (reason: string) =>
  `Unreachable — ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
