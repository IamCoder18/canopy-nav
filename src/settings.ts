/**
 * Durable settings.
 *
 * Every one of these was `useState` with a literal default and nothing else, so
 * the engine choice, the fallback policy, the unit system, the API key and the
 * custom endpoint were all forgotten the moment the app was closed. In a car
 * that is not a papercut: a driver who chose imperial units, or pointed the app
 * at their own Valhalla, had to redo it on every single launch — and, worse,
 * silently got *different routing* than they had configured, because the app
 * fell back to its own default engine without saying so.
 *
 * The store is deliberately small and synchronous:
 *
 *  - **Synchronous first read.** `localStorage` is read in the `useState`
 *    initialiser, so the first render already has the saved value. Reading it in
 *    an effect would render the defaults first and then correct them, which is
 *    the flash this avoids.
 *  - **Validated on read.** A corrupt or hand-edited entry falls back to the
 *    default instead of putting the app into an impossible state.
 *  - **Quota-safe.** `localStorage.setItem` throws in a private window or when
 *    full. Nothing here is worth failing an import over, so writes are guarded
 *    and a failure is reported through `onError` rather than thrown.
 *
 * Run with `npx vitest run test/settings.spec.ts`.
 */

import type { ThemeMode } from './theme';
import type { BasemapMode } from './map/style';

/** Key namespace. Prefixed so it cannot collide with anything else on the origin. */
const PREFIX = 'canopy.settings.';

export const SETTINGS_KEYS = {
  selection: `${PREFIX}engine`,
  units: `${PREFIX}units`,
  apiKey: `${PREFIX}apiKey`,
  endpoint: `${PREFIX}endpoint`,
  places: `${PREFIX}places`,
  packService: `${PREFIX}packService`,
  recents: `${PREFIX}recents`,
  avoidances: `${PREFIX}avoidances`,
  audioMode: `${PREFIX}audioMode`,
  oobeDone: 'canopy.oobe.done',
  themeMode: 'canopy.theme.mode',
  basemap: 'canopy.map.basemap',
  bluetoothSco: 'canopy.audio.bluetooth_sco',
  savedLists: `${PREFIX}savedLists`,
  searchProvider: `${PREFIX}searchProvider`,
  searchApiKey: `${PREFIX}searchApiKey`,
  searchEndpoint: `${PREFIX}searchEndpoint`,
  /** Single-JSON search settings (provider+key+endpoint written atomically). */
  search: `${PREFIX}search`,
} as const;

/** The fallback policy is part of the engine selection object. */
export interface StoredSelection {
  engine: string;
  fallback: string;
}

/** Defaults, matching what the screens showed before persistence existed. */
export const DEFAULT_UNITS = 'metric' as const;
/**
 * The offline sources split in two (§17.7), and the pack engine is the default
 * one: when a routing pack is installed it gives real turn-by-turn, and when it
 * is not the plan falls through to the imported-map engine anyway. A saved
 * selection of `'local'` keeps meaning exactly what it always did — the map
 * engine — so nothing a driver chose is rewritten by this.
 */
export const DEFAULT_SELECTION: StoredSelection = { engine: 'local-valhalla', fallback: 'fallback' };

/**
 * Engine ids accepted when the caller does not supply the live list.
 *
 * Matches `PROVIDERS` in `nav/providers.ts` plus the synthetic `any-online`. The
 * app always passes the real list; this exists so the module is testable and so
 * a caller cannot accidentally disable validation by passing nothing.
 */
export const DEFAULT_ENGINE_IDS: readonly string[] = [
  // These were `'valhalla'`, `'simplerouting'` and `'custom'`, which are not any
  // of the real ids in `nav/providers.ts` — those are `valhalla-fossgis`,
  // `valhalla-simplerouting` and `valhalla-custom`.
  //
  // So this default list validated *every* saved hosted engine as unknown and
  // `readSelection` silently rewrote it to `'local'` — a driver who chose a
  // Valhalla engine came back to the offline one after a restart, with no message
  // and no way to tell why. `App` passes the live `ENGINE_IDS`, which is why
  // production was never affected; the default is the trap for the next call site,
  // and the doc comment above it asserted the ids matched when they did not.
  'local-valhalla', 'local', 'valhalla-fossgis', 'valhalla-simplerouting', 'valhalla-custom', 'any-online',
];

/** Minimal slice of `Storage`, so tests can pass a stub. */
export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * `localStorage` when it is usable, otherwise `null`.
 *
 * Access itself throws in some embedded WebViews when storage is disabled by
 * policy, so the *read* of `window.localStorage` is guarded too — not just the
 * writes.
 */
export function defaultStore(): Store | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    // A store that refuses *reads* is unusable; a store that merely refuses
    // the probe write (quota full, private mode) may still hold readable
    // values, and nulling it would discard every saved setting instead of
    // just failing the next write (which `persist` already reports).
    try {
      localStorage.getItem(`${PREFIX}__probe`);
    } catch {
      return null;
    }
    try {
      const probe = `${PREFIX}__probe`;
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
    } catch {
      // Quota/private-mode: reads still work; writes report through persist.
    }
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * `getItem`, guarded.
 *
 * `defaultStore()` probes with a write and a delete, which catches the cases it
 * is aimed at — no `localStorage`, or an object that throws on write. It does
 * **not** catch a store whose `getItem` throws: some enterprise WebViews and
 * ITM-managed profiles deny reads by policy while permitting the object to
 * exist.
 *
 * That distinction mattered: every reader below called `store.getItem(...)`
 * bare, from inside a `useState` initialiser. A throwing `getItem` therefore
 * threw *during the first render*, and the app opened on the crash card with
 * `readUnits` as the message and no settings screen to fix it from. The module's
 * own header claimed "the read of `window.localStorage` is guarded too — not
 * just the writes", which was true of the probe and false of the reads.
 */
function safeGet(store: Store | null, key: string): string | null {
  try {
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * Saved Home and Work, as coordinates.
 *
 * ## Why these exist
 *
 * The launcher had `Home` and `Work` tiles wired to `[-0.1276, 51.5072]` and
 * `[-0.142, 51.5]` — two points in the English Channel — and a tile labelled
 * "Home" reads as *your* home. Tapping one asked the routing engine for a trip
 * to a fixed point in the ocean, and on an offline extract it answered
 * "No route found in the offline map for this pair", which is a confusing way to
 * say "this button does not do what its label says".
 *
 * There is no correct hard-coded value: it depends on where the driver is. So
 * they are unset until someone sets them, and a tile with no destination says so
 * rather than pretending.
 */
export interface SavedPlace {
  /** Optional stable id when stored inside a `SavedList`. */
  id?: string;
  /** `[lon, lat]`, validated finite and in range on the way in *and* out. */
  pos: [number, number];
  label: string;
  addedAt?: number;
}

const isFiniteLonLat = (v: unknown): v is [number, number] =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === 'number' && typeof v[1] === 'number' &&
  Number.isFinite(v[0]) && Number.isFinite(v[1]) &&
  Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 90;

/** The two slots the launcher offers. */
export type PlaceSlot = 'home' | 'work';

export function readPlaces(store: Store | null = defaultStore()): Partial<Record<PlaceSlot, SavedPlace>> {
  const raw = safeGet(store, SETTINGS_KEYS.places);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<PlaceSlot, SavedPlace>> = {};
    for (const slot of ['home', 'work'] as const) {
      const entry = (parsed as Record<string, unknown>)[slot];
      // Validated on read as well as on write: this is untrusted durable state,
      // and `persisted.ts` makes the same argument about region records.
      if (entry && typeof entry === 'object' && isFiniteLonLat((entry as SavedPlace).pos)) {
        const label = String((entry as SavedPlace).label ?? '').slice(0, 80).trim();
        out[slot] = { pos: (entry as SavedPlace).pos, label: label || slot[0].toUpperCase() + slot.slice(1) };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writePlace(
  slot: PlaceSlot,
  value: SavedPlace | null,
  store: Store | null = defaultStore(),
): string | null {
  const current = readPlaces(store);
  if (!value) delete current[slot];
  else if (isFiniteLonLat(value.pos)) {
    // `|| slot` produced the bare lowercase word, so a place saved with a blank
    // label round-tripped as "home" and the launcher tile read "home".
    // `readPlaces` only falls back to a capitalised name when the stored label is
    // *empty*, and "home" is not empty — so the typo survived the round trip.
    current[slot] = {
      pos: value.pos,
      label: value.label.slice(0, 80).trim() || (slot === 'home' ? 'Home' : 'Work'),
    };
  } else {
    // Refuse to store a coordinate that is not a coordinate, rather than
    // writing something that reads back as a place on the ocean.
    return 'That is not a valid location.';
  }
  if (!Object.keys(current).length) {
    clear(SETTINGS_KEYS.places, store);
    return null;
  }
  return persist(store, SETTINGS_KEYS.places, JSON.stringify(current));
}

export function readUnits(store: Store | null = defaultStore()): 'metric' | 'imperial' {
  const raw = safeGet(store, SETTINGS_KEYS.units);
  return raw === 'imperial' ? 'imperial' : 'metric';
}

export function writeUnits(
  value: 'metric' | 'imperial',
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.units, value);
}

/**
 * Read the engine selection, tolerating anything.
 *
 * Both halves are validated independently, so an entry saved by a build with a
 * different engine list still yields a usable selection rather than an object
 * whose `engine` is `undefined`. `allowed` is passed by the caller, derived from
 * the live provider list, so a renamed or removed engine degrades to the default
 * rather than leaving the selection pointing at nothing.
 */
export function readSelection(
  allowed: readonly string[] = DEFAULT_ENGINE_IDS,
  store: Store | null = defaultStore(),
): StoredSelection {
  const raw = safeGet(store, SETTINGS_KEYS.selection);
  if (!raw) return { ...DEFAULT_SELECTION };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SELECTION };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_SELECTION };
  const o = parsed as Record<string, unknown>;
  const engine = typeof o.engine === 'string' && allowed.includes(o.engine) ? o.engine : DEFAULT_SELECTION.engine;
  const fallback = o.fallback === 'strict' ? 'strict' : DEFAULT_SELECTION.fallback;
  return { engine, fallback };
}

export function writeSelection(
  value: StoredSelection,
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.selection, JSON.stringify(value));
}

export function readApiKey(store: Store | null = defaultStore()): string {
  // Trimmed on read as well as write: a pasted key usually carries a newline,
  // and a trailing \n in a header value is a request that fails mysteriously.
  return (safeGet(store, SETTINGS_KEYS.apiKey) ?? '').trim();
}

export function writeApiKey(value: string, store: Store | null = defaultStore()): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    clear(SETTINGS_KEYS.apiKey, store);
    return null;
  }
  return persist(store, SETTINGS_KEYS.apiKey, trimmed);
}

export function readEndpoint(store: Store | null = defaultStore()): string {
  return (safeGet(store, SETTINGS_KEYS.endpoint) ?? '').trim();
}

export function writeEndpoint(value: string, store: Store | null = defaultStore()): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    clear(SETTINGS_KEYS.endpoint, store);
    return null;
  }
  return persist(store, SETTINGS_KEYS.endpoint, trimmed);
}

/**
 * Write one value, returning a message when storage refused.
 *
 * Returns `null` on success. Quota and private-browsing failures are reported to
 * the user rather than thrown, because losing a preference must never take an
 * import or a route down with it.
 */
function persist(store: Store | null, key: string, value: string): string | null {
  if (!store) {
    return 'This browser will not let the app save settings, so they reset when you close it.';
  }
  try {
    store.setItem(key, value);
    return null;
  } catch (e) {
    const quota = e instanceof DOMException &&
      (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED');
    return quota
      ? 'Not enough storage to save this setting.'
      : 'This setting could not be saved.';
  }
}

function clear(key: string, store: Store | null): void {
  try {
    store?.removeItem(key);
  } catch {
    // Nothing useful to do; the value is already unreadable.
  }
}

/**
 * Validate a user-supplied Valhalla endpoint.
 *
 * Returns `null` when usable, or a message saying exactly what is wrong.
 *
 * Without this, `not a url`, `htp:/broken`, and whitespace-only all produced an
 * engine row reading "Ready" — because readiness asked whether a string was
 * *present*, not whether it could ever be fetched. An address that is
 * syntactically impossible has to be called out where it can still be fixed,
 * rather than at the first route request.
 *
 * Lives here rather than in the screen because `nav/engines.ts` needs it for
 * readiness, and importing the app from a nav module would be a cycle.
 *
 * `http` is allowed deliberately: a self-hosted `valhalla_service` on a home LAN
 * is the documented use case and `192.168.x.x` has no certificate. Mixed content
 * is the browser's to report, not something to preempt here.
 */
export function validateEndpoint(raw: string): string | null {
  const value = raw.trim();
  // Empty means "not configured", which the readiness logic reports separately
  // and more usefully. Validating it here would duplicate that message.
  if (!value) return null;
  if (/\s/.test(value)) return 'An address cannot contain spaces.';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `“${value}” is not a valid URL. It needs to start with http:// or https:// — for example http://192.168.1.10:8002`;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `“${url.protocol.replace(':', '')}” is not supported. Use http:// or https://.`;
  }
  if (!url.hostname) return 'That URL has no host name in it.';
  return null;
}

/** A custom endpoint is only "configured" if it is also well-formed. */
export function isEndpointUsable(raw: string): boolean {
  return raw.trim().length > 0 && validateEndpoint(raw) === null;
}

/**
 * One pack server's credentials — what `regions/service.ts` needs to talk to it.
 *
 * Deliberately just the pair: the transport layer must not know about names or
 * ids, and a bare `{url, apiKey}` stays valid wherever a server is meant.
 */
export interface PackServiceSettings { url: string; apiKey: string; }

/**
 * A configured pack server: credentials plus the human label and local id that
 * make several of them manageable.
 *
 * The app supports several servers — a home LAN box, a friend's, a hosted one —
 * because one address per install was the first thing that broke the moment a
 * second server existed: the settings held exactly one pair and choosing which
 * server builds an upload meant overwriting it. The list is the model; "which
 * one is active" is a pointer into it, not a second copy of the credentials.
 */
export interface PackServer extends PackServiceSettings {
  /** Stable local id; never sent to any server. */
  id: string;
  /** User-editable label. Defaults to the host name when added. */
  name: string;
}

/**
 * The stored list key. The legacy single-server key (`SETTINGS_KEYS.packService`)
 * is read once for migration and never written again: a downgraded app should
 * still find its original pair rather than an empty settings screen.
 */
const PACK_SERVERS_KEY = `${PREFIX}packServers`;
const ACTIVE_PACK_SERVER_KEY = `${PREFIX}activePackServer`;

/**
 * Stable-per-store id for the legacy-migrated server. The migration persists
 * immediately, but when that write is refused (quota, null store) every read
 * would otherwise mint a fresh random id and the "same" server would look
 * like a new one on each read within the session.
 */
const legacyIds = new WeakMap<object, string>();
let legacyIdNoStore: string | null = null;
function legacyMigratedId(store: Store | null): string {
  if (!store) return (legacyIdNoStore ??= packServerId());
  let id = legacyIds.get(store);
  if (!id) {
    id = packServerId();
    legacyIds.set(store, id);
  }
  return id;
}

/** A local id for a new pack server. Random, not derived from anything. */
export function packServerId(): string {
  return `srv_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Default label for a server: its host, so the list reads like locations. */
function hostName(url: string): string {
  try { return new URL(url).host || 'Pack server'; } catch { return 'Pack server'; }
}

/**
 * The configured pack servers, oldest first.
 *
 * When the new key has never been written and the legacy single-server blob
 * holds real credentials, they are carried over as one server named after its
 * host — a settings screen that silently forgets a working server is worse than
 * a migration write. The migration is persisted immediately so two readers can
 * never disagree about what is configured.
 */
export function readPackServers(store: Store | null = defaultStore()): PackServer[] {
  const raw = safeGet(store, PACK_SERVERS_KEY);
  if (raw !== null) {
    try {
      const list = JSON.parse(raw) as Partial<PackServer>[];
      if (!Array.isArray(list)) return [];
      return list
        .filter((s): s is PackServer =>
          !!s && typeof s.id === 'string' && typeof s.name === 'string'
          && typeof s.url === 'string' && typeof s.apiKey === 'string')
        .map((s) => ({ id: s.id, name: s.name.trim() || hostName(s.url), url: s.url.trim(), apiKey: s.apiKey.trim() }));
    } catch { return []; }
  }
  // First read after an upgrade: fold the old single pair into the list.
  try {
    const legacy = JSON.parse(safeGet(store, SETTINGS_KEYS.packService) ?? '{}') as Partial<PackServiceSettings>;
    const url = typeof legacy.url === 'string' ? legacy.url.trim() : '';
    const apiKey = typeof legacy.apiKey === 'string' ? legacy.apiKey.trim() : '';
    if (!url && !apiKey) return [];
    const migrated: PackServer[] = [{ id: legacyMigratedId(store), name: hostName(url), url, apiKey }];
    persist(store, PACK_SERVERS_KEY, JSON.stringify(migrated));
    return migrated;
  } catch { return []; }
}

export function writePackServers(servers: PackServer[], store: Store | null = defaultStore()): string | null {
  return persist(store, PACK_SERVERS_KEY, JSON.stringify(
    servers.map((s) => ({ id: s.id, name: s.name.trim(), url: s.url.trim(), apiKey: s.apiKey.trim() })),
  ));
}

/**
 * The server used by default: the one last chosen for an upload or browse, so
 * the pickers open where the driver left off. A missing or dangling id simply
 * means "first server"; callers fall back, nothing else needs to know.
 */
export function readActivePackServerId(store: Store | null = defaultStore()): string | null {
  const id = safeGet(store, ACTIVE_PACK_SERVER_KEY);
  return id && id.trim() ? id.trim() : null;
}

export function writeActivePackServerId(id: string | null, store: Store | null = defaultStore()): string | null {
  return id ? persist(store, ACTIVE_PACK_SERVER_KEY, id) : clearThen(store, ACTIVE_PACK_SERVER_KEY);
}

/** `clear` is module-private and returns nothing; this keeps the null case tidy. */
function clearThen(store: Store | null, key: string): null {
  clear(key, store);
  return null;
}

/* ---------------------------- recent searches ---------------------------- */

export interface RecentSearch {
  pos: [number, number];
  label: string;
  ts: number;
}

export const MAX_RECENTS = 8;

export function readRecents(store: Store | null = defaultStore()): RecentSearch[] {
  const raw = safeGet(store, SETTINGS_KEYS.recents);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RecentSearch[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Partial<RecentSearch>;
      if (!isFiniteLonLat(r.pos)) continue;
      const label = String(r.label ?? '').slice(0, 80).trim();
      if (!label) continue;
      const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : 0;
      out.push({ pos: r.pos, label, ts });
      if (out.length >= MAX_RECENTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function pushRecent(
  item: { pos: [number, number]; label: string },
  store: Store | null = defaultStore(),
): string | null {
  const label = item.label.slice(0, 80).trim();
  if (!isFiniteLonLat(item.pos) || !label) return null;
  const norm = label.toLowerCase();
  const existing = readRecents(store).filter((r) =>
    r.label.toLowerCase() !== norm
    && !(Math.abs(r.pos[0] - item.pos[0]) < 1e-4 && Math.abs(r.pos[1] - item.pos[1]) < 1e-4),
  );
  const next: RecentSearch[] = [{ pos: item.pos, label, ts: Date.now() }, ...existing].slice(0, MAX_RECENTS);
  return persist(store, SETTINGS_KEYS.recents, JSON.stringify(next));
}

export function clearRecents(store: Store | null = defaultStore()): void {
  clear(SETTINGS_KEYS.recents, store);
}

/* ---------------------------- route avoidances --------------------------- */

export interface StoredAvoidances {
  avoidTolls: boolean;
  avoidHighways: boolean;
  avoidFerries: boolean;
}

export const DEFAULT_AVOIDANCES: StoredAvoidances = {
  avoidTolls: false,
  avoidHighways: false,
  avoidFerries: false,
};

export function readAvoidances(store: Store | null = defaultStore()): StoredAvoidances {
  const raw = safeGet(store, SETTINGS_KEYS.avoidances);
  if (!raw) return { ...DEFAULT_AVOIDANCES };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_AVOIDANCES };
    const o = parsed as Record<string, unknown>;
    return {
      avoidTolls: o.avoidTolls === true,
      avoidHighways: o.avoidHighways === true,
      avoidFerries: o.avoidFerries === true,
    };
  } catch {
    return { ...DEFAULT_AVOIDANCES };
  }
}

export function writeAvoidances(
  value: StoredAvoidances,
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.avoidances, JSON.stringify({
    avoidTolls: !!value.avoidTolls,
    avoidHighways: !!value.avoidHighways,
    avoidFerries: !!value.avoidFerries,
  }));
}

/* ----------------------------- audio mode -------------------------------- */

export type AudioMode = 'on' | 'alerts' | 'muted';

export const DEFAULT_AUDIO_MODE: AudioMode = 'on';

export function nextAudioMode(mode: AudioMode): AudioMode {
  return mode === 'on' ? 'alerts' : mode === 'alerts' ? 'muted' : 'on';
}

export function readAudioMode(store: Store | null = defaultStore()): AudioMode {
  const raw = safeGet(store, SETTINGS_KEYS.audioMode);
  return raw === 'alerts' || raw === 'muted' ? raw : DEFAULT_AUDIO_MODE;
}

export function writeAudioMode(
  value: AudioMode,
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.audioMode, value);
}

/* ----------------------------- first-run OOBE ---------------------------- */

export function readOobeDone(store: Store | null = defaultStore()): boolean {
  if (typeof navigator !== 'undefined' && navigator.webdriver === true) {
    return true;
  }
  const raw = safeGet(store, SETTINGS_KEYS.oobeDone);
  return raw === '1' || raw === 'true';
}

export function writeOobeDone(
  done: boolean,
  store: Store | null = defaultStore(),
): void {
  if (done) {
    persist(store, SETTINGS_KEYS.oobeDone, '1');
  } else {
    clear(SETTINGS_KEYS.oobeDone, store);
  }
}

/* ----------------------------- theme mode -------------------------------- */

export const DEFAULT_THEME_MODE: ThemeMode = 'night';

export function readThemeMode(store: Store | null = defaultStore()): ThemeMode {
  const raw = safeGet(store, SETTINGS_KEYS.themeMode);
  return raw === 'day' || raw === 'auto' || raw === 'night' ? raw : DEFAULT_THEME_MODE;
}

export function writeThemeMode(
  value: ThemeMode,
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.themeMode, value);
}

/* ---------------------------- basemap mode ------------------------------- */

export const DEFAULT_BASEMAP_MODE: BasemapMode = 'default';

export function readBasemapMode(store: Store | null = defaultStore()): BasemapMode {
  const raw = safeGet(store, SETTINGS_KEYS.basemap);
  return raw === 'satellite' || raw === 'terrain' || raw === 'default' ? raw : DEFAULT_BASEMAP_MODE;
}

export function writeBasemapMode(
  value: BasemapMode,
  store: Store | null = defaultStore(),
): string | null {
  return persist(store, SETTINGS_KEYS.basemap, value);
}

/* --------------------------- bluetooth SCO audio ------------------------- */

export function readBluetoothSco(store: Store | null = defaultStore()): boolean {
  return safeGet(store, SETTINGS_KEYS.bluetoothSco) === '1';
}

export function writeBluetoothSco(
  enabled: boolean,
  store: Store | null = defaultStore(),
): string | null {
  if (enabled) {
    return persist(store, SETTINGS_KEYS.bluetoothSco, '1');
  }
  clear(SETTINGS_KEYS.bluetoothSco, store);
  return null;
}

/* ------------------------------ saved lists ------------------------------ */

export interface SavedListPlace extends SavedPlace {
  id: string;
  addedAt: number;
}

export interface SavedList {
  id: string;
  name: string;
  places: SavedListPlace[];
}

export const DEFAULT_SAVED_LISTS: readonly { id: string; name: string }[] = [
  { id: 'favorites', name: 'Favorites' },
  { id: 'want-to-go', name: 'Want to go' },
];

function makeSavedId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultLists(): SavedList[] {
  return DEFAULT_SAVED_LISTS.map((d) => ({ id: d.id, name: d.name, places: [] }));
}

function sanitizeSavedPlace(raw: unknown): SavedListPlace | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<SavedPlace>;
  if (!isFiniteLonLat(p.pos)) return null;
  const label = String(p.label ?? '').slice(0, 80).trim();
  if (!label) return null;
  const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : makeSavedId('plc');
  const addedAt = typeof p.addedAt === 'number' && Number.isFinite(p.addedAt) ? p.addedAt : 0;
  return { id, pos: [p.pos[0], p.pos[1]], label, addedAt };
}

function ensureDefaultLists(lists: SavedList[]): SavedList[] {
  const byId = new Map<string, SavedList>();
  const out: SavedList[] = [];
  for (const def of DEFAULT_SAVED_LISTS) {
    const existing = lists.find((l) => l.id === def.id);
    const list: SavedList = existing
      ? { id: def.id, name: existing.name || def.name, places: [...existing.places] }
      : { id: def.id, name: def.name, places: [] };
    byId.set(def.id, list);
    out.push(list);
  }
  for (const list of lists) {
    if (!byId.has(list.id)) {
      byId.set(list.id, list);
      out.push(list);
    }
  }
  return out;
}

function parseSavedListsArray(rawList: unknown): SavedList[] | null {
  if (!Array.isArray(rawList)) return null;
  const parsed: SavedList[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const l = entry as Partial<SavedList>;
    const id = typeof l.id === 'string' && l.id.trim() ? l.id.trim() : '';
    const name = typeof l.name === 'string' ? l.name.slice(0, 60).trim() : '';
    if (!id || !name) continue;
    const rawPlaces = Array.isArray(l.places) ? l.places : [];
    const places: SavedListPlace[] = [];
    for (const rp of rawPlaces) {
      const sp = sanitizeSavedPlace(rp);
      if (sp) places.push(sp);
    }
    parsed.push({ id, name, places });
  }
  return parsed;
}

export function readSavedLists(store: Store | null = defaultStore()): SavedList[] {
  const raw = safeGet(store, SETTINGS_KEYS.savedLists);
  if (!raw) return defaultLists();
  try {
    const json: unknown = JSON.parse(raw);
    const parsed = parseSavedListsArray(json);
    if (!parsed) return defaultLists();
    return ensureDefaultLists(parsed);
  } catch {
    return defaultLists();
  }
}

export function writeSavedLists(
  lists: readonly SavedList[],
  store: Store | null = defaultStore(),
): string | null {
  const sanitized = ensureDefaultLists(
    lists.map((l) => ({
      id: l.id.trim(),
      name: l.name.slice(0, 60).trim() || l.id,
      places: l.places
        .map(sanitizeSavedPlace)
        .filter((p): p is SavedListPlace => p !== null),
    })),
  );
  return persist(store, SETTINGS_KEYS.savedLists, JSON.stringify(sanitized));
}

function isSameSavedPlace(a: SavedPlace, b: SavedPlace): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  return (
    a.label.trim().toLowerCase() === b.label.trim().toLowerCase()
    && Math.abs(a.pos[0] - b.pos[0]) < 1e-4
    && Math.abs(a.pos[1] - b.pos[1]) < 1e-4
  );
}

function baseSavedLists(store: Store | null, currentLists?: readonly SavedList[]): SavedList[] {
  if (store) {
    const raw = safeGet(store, SETTINGS_KEYS.savedLists);
    if (raw !== null) return readSavedLists(store);
  }
  if (currentLists) {
    return ensureDefaultLists(currentLists.map((l) => ({ ...l, places: [...l.places] })));
  }
  return readSavedLists(store);
}

export interface SavePlaceResult {
  /** True only when the place was saved *and persisted*. */
  ok: boolean;
  lists: SavedList[];
  /** Why it did not persist (quota/storage), or why it was refused. */
  error: string | null;
}

/**
 * Checked variant: reports whether the save actually persisted, so callers
 * do not toast "Saved" for a write quota rejected. `lists` is always the
 * in-memory result (the established null-store fallback keeps working).
 */
export function savePlaceToListChecked(
  listId: string,
  place: SavedPlace,
  store: Store | null = defaultStore(),
  currentLists?: readonly SavedList[],
): SavePlaceResult {
  const current = baseSavedLists(store, currentLists);
  const label = place.label.slice(0, 80).trim();
  if (!isFiniteLonLat(place.pos) || !label) {
    return { ok: false, lists: current, error: 'That is not a valid place to save.' };
  }
  const target = current.find((l) => l.id === listId);
  if (!target) return { ok: false, lists: current, error: 'That list no longer exists.' };

  const entry: SavedListPlace = {
    id: typeof place.id === 'string' && place.id.trim() ? place.id.trim() : makeSavedId('plc'),
    pos: [place.pos[0], place.pos[1]],
    label,
    addedAt: typeof place.addedAt === 'number' && Number.isFinite(place.addedAt) ? place.addedAt : Date.now(),
  };

  const next = current.map((l) => {
    if (l.id !== listId) return l;
    const filtered = l.places.filter((p) => !isSameSavedPlace(p, entry));
    return { ...l, places: [entry, ...filtered] };
  });
  const problem = writeSavedLists(next, store);
  return { ok: problem === null, lists: next, error: problem };
}

export function savePlaceToList(
  listId: string,
  place: SavedPlace,
  store: Store | null = defaultStore(),
  currentLists?: readonly SavedList[],
  onError?: (msg: string) => void,
): SavedList[] {
  const result = savePlaceToListChecked(listId, place, store, currentLists);
  if (!result.ok && result.error && onError) onError(result.error);
  return result.lists;
}

export function removePlaceFromList(
  listId: string,
  placeId: string,
  store: Store | null = defaultStore(),
  currentLists?: readonly SavedList[],
): SavedList[] {
  const current = baseSavedLists(store, currentLists);
  const next = current.map((l) =>
    l.id === listId ? { ...l, places: l.places.filter((p) => p.id !== placeId) } : l,
  );
  writeSavedLists(next, store);
  return next;
}

export function createSavedList(
  name: string,
  store: Store | null = defaultStore(),
  currentLists?: readonly SavedList[],
  onError?: (msg: string) => void,
): SavedList[] {
  const current = baseSavedLists(store, currentLists);
  const trimmed = name.slice(0, 60).trim();
  if (!trimmed) return current;
  const dup = current.find((l) => l.name.toLowerCase() === trimmed.toLowerCase());
  if (dup) return current;
  const next: SavedList[] = [...current, { id: makeSavedId('lst'), name: trimmed, places: [] }];
  const problem = writeSavedLists(next, store);
  if (problem) onError?.(problem);
  return next;
}

export function exportSavedPlacesJson(
  lists?: readonly SavedList[],
  store: Store | null = defaultStore(),
): string {
  const data = lists ? ensureDefaultLists([...lists]) : readSavedLists(store);
  return JSON.stringify({ version: 1, lists: data }, null, 2);
}

export function importSavedPlacesJson(
  json: string,
  store: Store | null = defaultStore(),
  currentLists?: readonly SavedList[],
): { lists: SavedList[]; added: number; error?: string } {
  const current = baseSavedLists(store, currentLists);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(json);
  } catch {
    return { lists: current, added: 0, error: 'Could not parse saved places JSON.' };
  }
  const rawLists = Array.isArray(parsedJson)
    ? parsedJson
    : parsedJson && typeof parsedJson === 'object' && Array.isArray((parsedJson as { lists?: unknown }).lists)
      ? (parsedJson as { lists: unknown[] }).lists
      : null;
  if (!rawLists) {
    return { lists: current, added: 0, error: 'JSON does not contain a saved lists array.' };
  }
  const incoming = parseSavedListsArray(rawLists);
  if (!incoming) {
    return { lists: current, added: 0, error: 'Invalid saved lists format.' };
  }

  let added = 0;
  const merged = current.map((l) => ({ ...l, places: [...l.places] }));
  for (const inc of incoming) {
    let target = merged.find(
      (l) => l.id === inc.id || l.name.toLowerCase() === inc.name.toLowerCase(),
    );
    if (!target) {
      target = { id: inc.id, name: inc.name, places: [] };
      merged.push(target);
    }
    for (const p of inc.places) {
      if (!target.places.some((existing) => isSameSavedPlace(existing, p))) {
        target.places.push(p);
        added += 1;
      }
    }
  }
  const problem = writeSavedLists(merged, store);
  return problem ? { lists: merged, added, error: problem } : { lists: merged, added };
}

/* ----------------------------- online search ----------------------------- */

export type OnlineSearchProvider = 'photon' | 'nominatim' | 'here' | 'mapbox' | 'custom';

export interface SearchSettings {
  provider: OnlineSearchProvider;
  apiKey: string;
  endpoint: string;
}

export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  provider: 'photon',
  apiKey: '',
  endpoint: '',
};

const SEARCH_PROVIDERS: ReadonlySet<OnlineSearchProvider> = new Set([
  'photon', 'nominatim', 'here', 'mapbox', 'custom',
]);

function sanitizeSearchSettings(raw: Partial<SearchSettings> | null | undefined): SearchSettings {
  const provider: OnlineSearchProvider =
    raw && typeof raw.provider === 'string' && SEARCH_PROVIDERS.has(raw.provider as OnlineSearchProvider)
      ? (raw.provider as OnlineSearchProvider)
      : DEFAULT_SEARCH_SETTINGS.provider;
  return {
    provider,
    apiKey: typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : '',
    endpoint: typeof raw?.endpoint === 'string' ? raw.endpoint.trim() : '',
  };
}

export function readSearchSettings(store: Store | null = defaultStore()): SearchSettings {
  // Preferred: the single-JSON key (one write, so provider/key/endpoint can
  // never be torn across quota failures). Legacy: the three separate keys.
  const raw = safeGet(store, SETTINGS_KEYS.search);
  if (raw !== null) {
    try {
      return sanitizeSearchSettings(JSON.parse(raw) as Partial<SearchSettings>);
    } catch {
      return { ...DEFAULT_SEARCH_SETTINGS };
    }
  }
  return sanitizeSearchSettings({
    provider: (safeGet(store, SETTINGS_KEYS.searchProvider) ?? '').trim() as OnlineSearchProvider,
    apiKey: safeGet(store, SETTINGS_KEYS.searchApiKey) ?? '',
    endpoint: safeGet(store, SETTINGS_KEYS.searchEndpoint) ?? '',
  });
}

export function writeSearchSettings(
  next: SearchSettings,
  store: Store | null = defaultStore(),
): string | null {
  const value = sanitizeSearchSettings(next);
  const err = persist(store, SETTINGS_KEYS.search, JSON.stringify(value));
  if (err) return err;
  // Migration cleanup: the legacy split keys are removed once the atomic
  // value landed, so a downgraded build still finds... nothing stale.
  clear(SETTINGS_KEYS.searchProvider, store);
  clear(SETTINGS_KEYS.searchApiKey, store);
  clear(SETTINGS_KEYS.searchEndpoint, store);
  return null;
}
