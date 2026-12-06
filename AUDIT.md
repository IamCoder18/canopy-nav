# Canopy Nav — Comprehensive Product, UX & Engineering Audit

**Target Benchmark:** Google Maps-level polish (mobile & in-car navigation)  
**Audited Version:** `canopy-nav` v1.4.1 (`2d7c5c0`)  
**Audit Date:** 2026-12-05  

---

## 1. Executive Summary & Verification Baseline

Canopy already has an impressive technical foundation that most open-source navigation apps lack:
- **On-device Valhalla routing in WebAssembly** (`src/nav/valhalla-local/`) producing genuine turn-by-turn maneuvers with no network dependency.
- **On-device neural TTS (Kokoro int8)** (`src/audio/tts/`) with emotion/prosody control, earcons, and waveform golden tests.
- **Structured accessibility & AAOS ergonomics** (contrast assertions, live screen announcements, text-scale reflow checks).
- **Self-hosted Rust packserver** (`server/`) producing bundled Valhalla tiles, gazetteers, and PMTiles.

### Baseline Health (Verified in This Session)
| Check | Command | Result |
|---|---|---|
| TypeScript | `npm run typecheck` | Pass (0 errors) |
| ESLint | `npm run lint` | Pass (0 errors, 13 warnings under `--max-warnings 27`) |
| Unit Tests | `npm test` | Pass (**89 files, 1,644 tests**, including real Kokoro audio synthesis) |

*(Browser suites `e2e`, `screens`, `focus`, and `shots` were not executed in this audit pass.)*

### The Core Gap
Canopy currently feels like a **developer-built routing launcher wrapped around a map**, rather than a **map-first consumer navigation product**. The biggest gaps between Canopy and Google Maps fall into three buckets:
1. **First-screen architecture & OOBE:** The home screen is a non-interactive dashboard covering the map instead of a live, pannable, tappable map with floating corner controls and a guided first-run experience.
2. **Native mobile & driving reliability:** Missing Android Foreground Service (background GPS dies on screen lock), AudioFocus ducking / Bluetooth routing, hardware Back handling, deep links, lane guidance, and speed limits.
3. **Everyday Google Maps workflows:** No map pin-drop / reverse geocoding, no Place Details sheet, no multi-stop waypoints, no route alternatives or avoidances, no offline map labels/POIs, and no saved lists or search history.

---

## 2. First Screen ("Home") & OOBE Redesign

### 2.1 Why the Current First Screen Breaks the Google Maps Mental Model

In Google Maps, the **map is the application**. From the first frame, the user can pan, zoom, inspect POIs, drop a pin, and see where they are. In Canopy today:

1. **The map is completely uninteractive on the Home screen:**
   - `HomeScreen` (`src/App.tsx:2213-2222`) renders `.home-root` (`src/styles.css:2860`: `position: relative; height: 100%;`) directly over `<MapView>` (`src/App.tsx:1796-1815`) **without `pointer-events: none`**. It intercepts every touch, drag, pinch, and tap across the entire viewport.
   - Inside `.home-root`, `.home-search` (`src/styles.css:597-619`) is a full-height scrollable column (`left: 12%; right: 12%; top: ...; bottom: ...; overflow-y: auto`) packed with the search button, five `QuickTile` cards (`Search`, `Home`, `Work`, `Regions`, `Import`), `Continue navigation`, import status cards, and `.map-status`. As `STATUS.md` itself notes (§7 gap 10), chrome covers ~98% of the portrait viewport and ~142% of landscape height.
2. **Map taps and long-presses are unwired and broken on touch:**
   - `App.tsx:1796-1815` never passes `onMapClick` or `onMapLongPress` to `MapView`.
   - `MapView.tsx:288-294` implements `onMapLongPress` using only `mousedown`/`mouseup` with no `touchstart`/`touchend` support and no drag/move cancellation.
   - `reverseGeocode` in `src/nav/geocode.ts` is implemented but **never called anywhere in `src/`**, and there is no offline spatial reverse geocoder.
3. **Offline maps show no places to tap or read:**
   - `offlineStyleSpec()` (`src/map/style.ts:584-673`) omits `glyphs`, `sprite`, `symbol` layers, POIs, and buildings—so offline mode renders bare roads, water, and parks with zero street names, city labels, or clickable places.
4. **There is no Out-of-Box Experience (OOBE):**
   - A first-time user lands immediately on a cluttered launcher showing `"No map loaded"`, `"Not set"` on Home/Work tiles, and technical copy about `.osm` imports and self-hosted pack servers.

---

### 2.2 Target First-Screen Architecture (Map-First)

Transform `HomeScreen` into a **map-first exploration canvas** where every non-control pixel passes gestures directly to MapLibre:

```
┌──────────────────────────────────────────────────────────┐
│ [ 🔍 Search here...               ]         [ ⚙ ]       │  ← Floating corner controls
│ [⛽ Gas] [🍽 Food] [☕ Coffee] [🅿 Parking] [🏠 Home]   │  ← Scrollable quick-filter chips
│                                                          │
│                                                          │
│                  LIVE INTERACTIVE MAP                    │  ← Full-bleed MapLibre canvas
│         (pan, zoom, rotate, tilt, tap any POI,           │     (pointer-events pass through)
│            long-press anywhere to drop pin)              │
│                                                  [ 🧭 ]  │  ← Compass (auto-hides when north)
│                                                  [ 🗺 ]  │  ← Layers FAB (Default/Sat/Traffic)
│                                                  [ ◎ ]  │  ← My Location / Recenter FAB
│                                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │ ───  Explore nearby · Saved · Offline Regions      │  │  ← Collapsible bottom sheet
│  └────────────────────────────────────────────────────┘  │     (collapsed by default)
└──────────────────────────────────────────────────────────┘
```

#### Required Implementation Details
- **Pointer pass-through shell:** Set `pointer-events: none` on `.home-root` and `pointer-events: auto` only on floating widgets (search box, settings button, chips, FABs, bottom sheet). Keep drag-and-drop file import on `window` drag events rather than a blocking overlay.
- **Corner-anchored chrome:**
  - **Top-left (or top-center pill):** Compact floating **Search box** (`"Search here"` + voice/clear action) that expands smoothly into `SearchScreen` on tap.
  - **Top-right corner:** Floating **Settings button** (circular icon button with badge dot if offline pack updates or permissions need attention).
  - **Below Search:** Horizontally scrollable **Category & Shortcut chips** (`Home`, `Work`, `Gas`, `Restaurants`, `Coffee`, `Groceries`, `Parking`, `EV Charging`).
  - **Right-side floating map controls:**
    - **Layers FAB** (opens map type + overlays sheet right on the home screen, not only during navigation).
    - **Compass FAB** (appears when map bearing ≠ 0; tap to snap north).
    - **My Location / Recenter FAB** (shows live GPS state: idle, locating spinner, locked, or heading-up).
- **Interactive Place Selection & Pin Drop:**
  - **Tap any rendered POI/label** (using `map.queryRenderedFeatures`) or **long-press any coordinate** (fixing `MapView.tsx` to handle pointer/touch events with drag-threshold cancellation).
  - Trigger `reverseGeocode` (online Nominatim, plus an **offline spatial nearest-feature lookup** over the loaded gazetteer/roads).
  - Slide up a **Place Details Bottom Sheet** showing:
    - Place name, category, formatted address, coordinates, and distance/drive-time estimate from current location.
    - Primary CTA: **Directions** (opens Route Preview) and **Start** (1-tap immediate navigation).
    - Secondary actions: **Save / Bookmark** (Home, Work, Favorites, custom list), **Add stop** (if a route is active), **Share** (`geo:` / web link / coordinates).
- **Collapsible Bottom Sheet (3 snap points: Peek / Half / Full):**
  - **Peek (default):** Minimal handle + active trip resume pill (if navigating) or compact `"Offline ready · <Region>"` status.
  - **Half/Full:** Quick access to **Recent searches**, **Saved places** (Home, Work, Favorites), and **Offline Regions** without cluttering the map at rest.

---

### 2.3 Target Out-of-Box Experience (OOBE)

Replace the cold-start `"No map loaded"` wall with a **4-step, skippable, under-45-second OOBE** gated by a persisted `oobeCompleted` flag in `src/settings.ts`:

| Step | Screen Goal | UX & Technical Behavior |
|---|---|---|
| **1. Welcome** | Communicate Canopy's identity & privacy-first offline value. | Clean dark-canvas hero over a gently panning live map background. Single primary CTA: **Get started** (plus subtle **Skip**). |
| **2. Location Access** | Get a live GPS fix and center the map on the user immediately. | Explain *why* location is needed (live turn-by-turn + local offline map suggestion). Request `ACCESS_FINE_LOCATION` (and explain background location when starting a first trip). On grant, smoothly `flyTo` user's city. |
| **3. Offline Map Setup** | Eliminate the "No map loaded" dead end. | Auto-detect the user's current region from GPS (or let them search a city/province). Offer **3 clear paths**:<br>1. **Download recommended pack** (one-tap from a hosted/configured pack catalog).<br>2. **Use online maps for now** (immediate zero-friction start using online tiles + Valhalla).<br>3. **Connect my own pack server / Import local file** (for power users). |
| **4. Personalize (Optional)** | Make day-1 driving effortless. | Quick optional inputs for **Home** and **Work**, **Units** (km / mi, auto-detected from locale), and a **Voice preview** button that plays a short Kokoro sample (and verifies audio/TTS readiness). |

After Step 4 (or Skip), animate straight into the **live interactive map** centered on the user's location with a subtle, dismissible coach-mark tooltip (*"Tap anywhere on the map to explore or get directions"*).

---

## 3. Codebase Bugs & Rough Edges Audit

### 3.1 UI & Navigation State Machine (`src/App.tsx`)

1. **`placePending` leaks on `Escape`** (`src/App.tsx:883-911`, `2030`)
   - **Bug:** Tapping an unset Home/Work tile sets `placePending`. `SearchScreen`'s Back button clears it (`setPlacePending(null)` at `2030`), but pressing `Escape` calls `go(...)` without clearing `placePending`. The next normal search selection will silently overwrite Home/Work instead of routing.
   - **Fix:** Clear `placePending` whenever leaving `'search'` (inside `go()` or the `Escape` handler).
2. **`Escape` on mid-trip `PreviewCard` drops to `home`** (`src/App.tsx:105`, `906-908`, `1945`)
   - **Bug:** `PreviewCard`'s Back button checks `searchFrom === 'nav' ? 'navigating' : 'home'`, but `BACK_FROM.preview` is `'home'` and `onKey` only checks `searchFromRef.current` when `s === 'search'`.
   - **Fix:** Apply the `searchFromRef.current === 'nav'` check for both `'search'` and `'preview'`.
3. **Search pick flashes prior screen while routing** (`src/App.tsx:2027-2028`, `1125`)
   - **Bug:** `onPick` calls `go(searchFrom === 'nav' ? 'navigating' : 'home')` immediately *before* `doRoute`, and `doRoute` only calls `go('preview')` after `resolveRoute` finishes. Users never see the `routing` progress bar inside `PreviewCard` (`src/App.tsx:3858-3867`).
   - **Fix:** Transition to `'preview'` immediately on `onPick` with `routing: true`, showing the skeleton/progress bar until the route resolves.
4. **Silent "Set as Home/Work" & no edit/clear UI** (`src/App.tsx:1934-1938`, `1991-1995`, `2170`, `src/settings.ts:182-188`)
   - **Bug:** `PreviewCard`'s `onSetPlace` calls `setImportWarn(...)` which is only rendered on `HomeScreen`/`ImportScreen` (never on `PreviewCard`), so tapping `"Set as Home"` gives no confirmation. Meanwhile `writePlace(slot, null)` exists and `HomeProps` accepts `onSetPlace`, but `HomeScreen` never invokes it—there is no UI to edit or delete Home/Work once set.
   - **Fix:** Trigger `showToast(...)` on save, and add an Edit/Clear action on Saved Places / Settings.
5. **Stale route `provenance` from `RegionsScreen`** (`src/App.tsx:2125-2135`)
   - **Bug:** `onPreviewPackRoute` updates `setProvenance(...)`, but `onPreviewRoute` does not, leaving `StatusPill` and `SettingsScreen` showing provenance from a previous trip.
6. **Trip `reports` persist across cleared/new trips** (`src/App.tsx:424`, `1080`, `1996`)
   - **Bug:** `ReportPanel` describes incidents as `"for this trip"` (`src/App.tsx:3685`), yet neither `doRoute` nor `onClear` clears `reports`.
7. **Raw OSM tag key displayed in Search category banner** (`src/App.tsx:4442`)
   - **Bug:** `Browsing {cat}` displays raw keys (`amenity`, `tourism`) instead of the human labels (`Amenities`, `Attractions` from `categoriesFor` at `3959-3962`).
8. **`setState` called during render in `ImportScreen`** (`src/App.tsx:5505`)
   - **Bug:** `if (props.progress && props.progress.stage !== lastStage) setLastStage(props.progress.stage);` mutates state during render. Derive from props or move to an effect.
9. **Non-interactive `.sheet-grab`** (`src/App.tsx:3469`, `src/styles.css:1883-1889`)
   - **Bug:** `.nav-bottom` renders a drag-handle pill that cannot be dragged or tapped to expand/collapse.

### 3.2 CSS & Styling (`src/styles.css`)

10. **Unconditional "COMPACT SCALE + FROSTED CHROME" override** (`src/styles.css:3310-3385`)
    - **Bug:** Not wrapped in a `@media` query, so it overrides AAOS 76dp targets down to 40–48px on *all* viewports, forces `!important` font reductions, and reintroduces translucent `rgba(23, 18, 8, 0.58/0.52/0.42)` map overlays despite earlier comments warning that translucent chrome fails contrast over map tiles.
11. **Invalid pseudo-class `:on` & `disabled` vs `aria-disabled` mismatch** (`src/styles.css:1778-1780`, `src/App.tsx:3620`)
    - **Bug:** `.layer-row:not(:disabled):on:hover` is invalid CSS (ignored), and `NavPanel` uses `aria-disabled={!o.available}` rather than `disabled`, so unavailable layer rows still receive hover backgrounds.
12. **Dead layout rules on `.offroute-banner` and `.maneuver-banner`** (`src/styles.css:1518-1525`, `2813`)
    - **Bug:** `@media (max-height: ...)` rules set `top`/`bottom` offsets on elements that are now in-flow flex children of `.banner-stack` (`src/App.tsx:3242-3269`).

### 3.3 Map, Routing & Location (`src/map/`, `src/nav/`)

13. **Online map road hierarchy flattened by `remapPaint`** (`src/map/style.ts`)
    - **Bug:** `remapPaint` tests `layer['source-layer']` against `/motorway|trunk/`, `/primary|secondary|trunk_link/`, etc. In OpenFreeMap/OpenMapTiles, `source-layer` is `'transportation'` (road class lives in `layer.id` or `layer.filter`), so non-casing road layers fall through to `NIGHT.roadCasing` (`#2A231B`), flattening visual road hierarchy.
14. **Touch long-press broken & no drag cancellation** (`src/map/MapView.tsx:288-294`)
    - **Bug:** `onMapLongPress` binds only `mousedown`/`mouseup` with a 550 ms timeout—failing on touchscreens and firing spurious long-presses while dragging with a mouse.
15. **Location fallback `setTimeout` leak** (`src/nav/location.ts:212-218`)
    - **Bug:** Inside `useEffect`, the setup is wrapped in `void (async () => { ... return () => clearTimeout(timer); })()`. Because the cleanup function is returned from the async IIFE (discarded by `void`), the 6 s fallback timer is never cleared on unmount or disable.
16. **Valhalla request typo & stubbed traffic** (`src/nav/valhalla.ts`, `src/nav/traffic.ts`)
    - **Bug:** `buildValhallaRequestBody` requests `'edge.impovability'` (typo); `routeWithTraffic` ignores `TrafficOptions.mode` (`date_time` is never sent); `estimateTraffic` is a stub returning `'unknown'` for all segments.
17. **Unused `canopy-avoid` map layers** (`src/map/style.ts`, `src/map/overlays.ts`)
    - **Bug:** `canopy-avoid-fill` and `canopy-avoid-line` are declared in `overlaySources()`/`navOverlays()`, but `applyOverlays()` never populates `canopy-avoid`.

### 3.4 Audio, TTS & Offline Storage (`src/audio/`, `src/regions/`, `src/sw.ts`, `android/`)

18. **TTS priming only caches clause 0** (`src/audio/tts/engine.ts:231`)
    - **Bug:** `TtsEngine.pumpPrime()` only pre-synthesizes `splitClauses(normalizeForSpeech(item.text))[0]`. Clauses `1..N` of multi-clause prompts are still synthesized live on demand.
19. **`voicePref` hardcoded & `AudioContext` gesture race** (`src/audio/host.ts:243`, `src/App.tsx:3083`, `src/audio/sink.ts:231`)
    - **Bug:** `SoundHost.realBoot()` never passes `voicePref` (always `'female'`); `host.resume()` runs inside `useEffect` after an async `import('./audio/host')` instead of synchronously in the Start button tap handler (risking a suspended `AudioContext`); `WebAudioSink.level()` allocates a `new Float32Array` on every call.
20. **Large pack downloads buffered in JS heap & Base64 bridge overhead** (`src/regions/service.ts:378-391`, `src/regions/bundle.ts:113`, `PackFilesPlugin.java`)
    - **Bug:** `PackService.download()` buffers the entire `.tar.gz` in `parts: ArrayBuffer[]` in JS heap, and `importBundle()` loads `routing.valhalla.tar` via `.arrayBuffer()` into JS heap before writing to IndexedDB. On native Android, `PackFilesPlugin.readRange()` Base64-encodes up to 32 MB per call (`atob()` in `artifactstore.ts:16,37`), adding ~33% memory overhead.
21. **Disk quota check misses native storage** (`src/regions/bundle.ts:40-46`)
    - **Bug:** `diskGate()` checks `navigator.storage.estimate()`, which does not reflect actual Android free space for `@capacitor/filesystem` `Directory.Data`.
22. **Offline PWA has no TTS if not triggered while online** (`src/sw.ts:192`, `vite.config.ts:52`)
    - **Bug:** `/tts/` (~110 MB) is excluded from `sw.ts` precaching and bypassed in `fetch`, so web/PWA installs that go offline before starting a first trip have no voice guidance.

---

## 4. Feature Gap Analysis vs. Google Maps

### 4.1 Map Rendering & Visual Polish
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Offline Labels, POIs & Buildings** | `offlineStyleSpec()` (`src/map/style.ts:584-673`) and packserver MVT (`server/src/mvt.rs`) only emit `roads`, `water`, `green` (zoom 5–16). Zero text labels, zero POIs, zero buildings. | Bundle offline SDF font glyphs (`glyphs`) and sprite icons (`sprite`), expand packserver MVT generation to include `place`, `transportation_name`, `poi`, `building`, and `landuse` layers, and ship a low-zoom world basemap so areas outside a region aren't blank `#1C1712`. |
| **3D Buildings** | 2D `fill` only in online mode; none offline. | Add `fill-extrusion` building layer at zoom ≥ 15 with height interpolation, especially impactful with tilted navigation camera (`maxPitch: 60`). |
| **User Location Puck** | Plain `circle` layers (`canopy-location`, `canopy-location-accuracy`) with hardcoded zoom-pixel radius (`[8, 12, 14, 40, 18, 90]`). | Directional chevron/arrow rotated by GPS heading/compass bearing; compute accuracy halo radius from actual `fix.accuracy` in metres. |
| **Map Types (Satellite / Terrain)** | Default vector map + active-route traffic overlay only. | Add selectable Satellite imagery, Terrain/hillshade, and basemap-wide Traffic flow layers accessible from the Home screen Layers FAB and during navigation. |
| **Day / Night Theme** | Single warm dark theme (`accentDay` in `src/theme.ts:93` is unused). | Auto (sunrise/sunset or OS `prefers-color-scheme`), Day, and Night themes synced across both UI chrome and MapLibre basemap style. |

### 4.2 Search, Discovery & Places
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Map Pin Drop & Reverse Geocoding** | Unwired (`reverseGeocode` in `src/nav/geocode.ts` unused; no offline reverse geocoder). | Tap any POI or long-press any point on the map to drop a pin, resolve address/place name online or offline, and open a Place Details sheet. |
| **Place Details Sheet** | None — picking a search hit routes immediately (`src/App.tsx:2015-2029`). | Slide-up sheet with place name, category, address, coordinates, distance/ETA, **Directions**, **Start**, **Save**, **Add stop**, and **Share**. |
| **Saved Places & Lists** | Only `home` and `work` slots (`src/settings.ts:158`), no edit/delete UI. | Full Saved Places manager: Home, Work, Favorites, Want to go, custom lists, synced/exportable JSON, rendered as pins on the map. |
| **Recent Searches & Destinations** | None. | Persisted search history and recent destinations shown when focusing the search bar, with individual delete and clear-all controls. |
| **Online & Offline Category Search** | Offline-only gazetteer scan (`g.cat === cat`); `CATEGORIES` in `geocode.ts` unused. | Quick category chips (Gas, Food, Coffee, Groceries, Parking, Hospitals, EV) that query both offline gazetteer and online geocoder/Overpass/POI endpoint, plotting pins on the map. |
| **Coordinates & Plus Codes** | Not parsed (`src/search/gaz.ts`). | Parse `lat, lon` (decimal & DMS) and Open Location Codes (Plus Codes) directly in search. |
| **Large-Extract Search Scaling** | `candidatesFor` (`src/search/gaz.ts`) scans every token in `idx.vocab` with `editDistance` per query token. | Add prefix trie / trigram / BK-tree index so province-scale gazetteers stay sub-15 ms per keystroke. |

### 4.3 Route Planning & Multi-Modal Navigation
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Multi-Stop Waypoints** | Single `origin` + `destination`; mid-trip search replaces destination. | Support ordered intermediate stops (`"Add stop"` before or during navigation), pit-stop search *"Along route"* with detour time (`+3 min`), and drag-to-reorder stops. |
| **Route Alternatives** | Single `route: Route | null`; `resolveRoute` never requests alternates. | Request `alternates: 2` from Valhalla, render all candidate polylines on the map (primary highlighted, alternates dimmed with floating `"+4 min"` callout pills), and let users tap a route on the map or in a card to select it. |
| **Route Avoidances** | `avoid: []` hardcoded (`src/App.tsx:1104`, `1581`); `costing_options` hardcoded in `valhalla.ts`. | Persisted & per-trip toggles for **Avoid tolls**, **Avoid highways**, and **Avoid ferries** mapped to Valhalla `costing_options` (`use_tolls`, `use_highways`, `use_ferry`). |
| **Travel Modes** | `'auto'` only in UI (`Costing` supports `'bicycle'` and `'pedestrian'`). | Mode selector tabs on Route Preview: **Driving**, **Walking**, **Cycling** (wired to Valhalla `auto`/`pedestrian`/`bicycle`), and **Transit** (where supported). |
| **Editable Origin** | Always locked to GPS/map center. | Allow choosing a custom starting point and a 1-tap swap origin/destination button for trip planning. |

### 4.4 Turn-by-Turn Driving HUD & Voice Guidance
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Lane Guidance** | Exit shield only (`exit_number_elements`). | Parse Valhalla `lanes` / `active_lanes` on maneuvers and render a high-contrast multi-lane arrow strip beneath the maneuver banner. |
| **Speed Limit & Current Speed** | `fix.speed` unused in HUD; `edge.speed_limit` not requested from Valhalla. | Request `edge.speed_limit` (fix `'edge.impovability'` typo), display a speed-limit sign + live speedometer pill in the bottom-left HUD, with subtle color highlight when exceeding the limit. |
| **Highway Signposts** | `exit_to_elements` typed on `ValhallaManeuver` but discarded in `maneuver.ts`. | Render highway shields + exit numbers + destination control cities (`exit_to_elements`, e.g. *"Exit 42B · I-90 East · Seattle"*) in the maneuver banner. |
| **Voice Phrasing & Timing** | `promptFor` (`src/nav/prompts.ts`) speaks visual banner text; fixed `NOW_M = 20` m regardless of speed. | Use Valhalla's `verbal_pre_transition_instruction` / `verbal_post_transition_instruction` when present, and scale `NOW_M` dynamically by speed (e.g. `max(25, speedMps * 3.5)` so highway exits announce ~3.5 s ahead instead of < 0.7 s). |
| **3-State Audio Control** | Non-persisted 2-state Mute/Unmute; muting silences earcons too. | Persisted 3-state HUD toggle: **Unmuted** (all speech + earcons), **Alerts only** (chimes + hazards/reroutes/imminent warnings), **Muted**. |
| **HUD Ergonomics** | Route Overview buried in `TripMenu`; no tap-step-to-preview in `StepsScreen`; basic arrival banner. | Promote **Overview** toggle to the main HUD rail; allow tapping any step in `StepsScreen` to preview that intersection on the map; add a clean **Arrival card** with *"Done"* button. |

### 4.5 Android Native & In-Car Platform Integration
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Background GPS & Foreground Service** | WebView `navigator.geolocation.watchPosition` (`src/nav/location.ts:99-142`); no foreground service in `AndroidManifest.xml`. | Native Android `ForegroundService` (`FOREGROUND_SERVICE_LOCATION` + `POST_NOTIFICATIONS`) with a live turn-by-turn ongoing notification so GPS tracking and voice guidance continue seamlessly when the screen locks or another app is opened. |
| **AudioFocus & Bluetooth Routing** | Pure WebView `AudioContext`; no `AudioManager` integration. | Native Capacitor plugin requesting `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` before each prompt and abandoning focus after, plus user-selectable Bluetooth HFP/SCO vs A2DP output for car head units. |
| **Hardware Back Button** | Unhandled; pressing Back on Android exits the app. | Wire `@capacitor/app` `backButton` (or `OnBackPressedCallback` in `MainActivity.java`) to Canopy's screen/sheet stack, confirming before exiting during active navigation. |
| **Deep Links (`geo:` & Maps URLs)** | Only `MAIN`/`LAUNCHER` in `AndroidManifest.xml:21-24`. | Register `geo:` URI and Google/OSM maps link intent filters + `appUrlOpen` handler so tapping an address in Messages, Chrome, or Calendar opens directly in Canopy. |
| **Scoped WakeLock** | `FLAG_KEEP_SCREEN_ON` set unconditionally in `MainActivity.java:72`. | Keep screen awake **only** during active navigation (or optional setting), allowing normal sleep on Home/Settings/Regions to save battery. |
| **Display Cutout & Insets (Android 15)** | `env(safe-area-inset-*)` reports `0px` in immersive SDK 35 WebViews (`MainActivity.java:24`). | Inject real `WindowInsetsCompat.Type.displayCutout()` / `systemBars()` values from `MainActivity.java` into CSS custom properties (`--inset-top`, etc.). |
| **Android Auto** | None (`sensorLandscape` phone WebView only). | Add `androidx.car.app:app` `CarAppService` + `NavigationTemplate` / `MapWithContentTemplate` to project Canopy onto car dashboards natively. |

### 4.6 Offline Regions, Packs & Live Ecosystem
| Feature | Current State | Required for Google Maps Polish |
|---|---|---|
| **Public / Browseable Pack Catalog** | Users must manually download `.osm.pbf` (Geofabrik is CORS-blocked in WebView) or run their own packserver. | Provide a hosted or pluggable **Region Pack Catalog** (browse by country/state/metro with file size & coverage preview) + native `@capacitor/file-transfer` streaming directly to disk without JS heap buffering. |
| **Pack Updates & Deduplication** | `importBundle()` (`src/regions/bundle.ts:111`) always mints a new UUID; no freshness/version check. | Track canonical `regionId` + `osmTimestamp` per pack, show *"Update available"* badges, and atomically replace old packs on update. |
| **Live Traffic & Shared Incidents** | `estimateTraffic` is a stub; `ReportPanel` incidents are local-only. | Integrate a traffic flow/incident feed (e.g., TomTom/HERE/open traffic API when online) and optional crowd-sourced incident relay with TTL decay. |

---

## 5. Prioritized Implementation Roadmap

### Phase 0 — Bug Fixes & Map-First Home + OOBE (Immediate Impact)
1. Fix state/CSS/audio bugs listed in §3 (`placePending` leak, `PreviewCard` Escape/flash, `remapPaint` road hierarchy, `location.ts` timer leak, `styles.css` unconditional compact override & `:on`, `pumpPrime` clauses `1..N`, `valhalla.ts` typo).
2. Rebuild `HomeScreen` as a **full-bleed interactive map** (`pointer-events: none` shell, floating corner Search box + Settings button, category chips, Layers/Compass/My-Location FABs, collapsible bottom sheet).
3. Wire **touch-safe long-press & POI tap** -> `reverseGeocode` (+ offline spatial lookup) -> **Place Details bottom sheet** (Directions, Start, Save, Share).
4. Ship the **4-step OOBE** (Welcome -> Location -> Offline Map / Online-first -> Home/Work & Voice check).

### Phase 1 — Real-World Driving Reliability (Android Native + Core Nav)
5. Implement **Android Foreground Service** for background GPS + persistent turn-by-turn notification.
6. Implement native **AudioFocus ducking** + Bluetooth HFP/A2DP option + persisted 3-state Mute/Alerts/Unmuted control.
7. Wire **Android hardware Back**, **`geo:` deep links**, **navigation-scoped WakeLock**, and **real cutout insets**.
8. Add **Lane Guidance**, **Speed Limit + Speedometer HUD**, **Highway Signposts (`exit_to_elements`)**, Valhalla **verbal instructions**, and speed-adaptive `NOW_M`.

### Phase 2 — Google Maps Feature Parity
9. Add **Route Alternatives** (map polylines + selectable cards), **Avoidances** (tolls/highways/ferries), **Multi-Stop Waypoints**, and **Travel Modes** (Walking/Cycling/Transit).
10. Upgrade **Offline Basemap** (bundle glyphs + sprites, add `place`/`transportation_name`/`poi`/`building` layers to packserver MVT, add low-zoom world basemap).
11. Build **Saved Places & Lists**, **Recent Searches**, **Online Category Search**, and **Coordinate / Plus Code** parsing.
12. Fix **streaming pack downloads** (`@capacitor/file-transfer` / native binary bridge instead of JS heap + Base64) and add **pack versioning/updates**.

### Phase 3 — Visual & Ecosystem Polish
13. Add **Day/Night auto theme**, **3D extruded buildings**, **directional heading puck + metre-accurate accuracy ring**, and **Satellite/Terrain** layers.
14. Add **Live Traffic flow + ETA (`date_time`)** and optional **shared incident reporting**.
15. Add **Android Auto (`CarAppService`)** support and on-demand `/tts/` caching for offline PWA installs.
