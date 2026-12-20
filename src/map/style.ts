/**
 * The map's cartography: a warm night style, and the navigation overlays.
 *
 * We start from OpenFreeMap's `liberty` vector style (free, no API key) and
 * remap its palette to ours, then declare the navigation overlays ourselves
 * (route casing + route line + traffic tint + markers).
 *
 * ## Why a night style
 *
 * This used to re-create Google Maps' *light* cartography — near-white land,
 * white roads, blue water — which put a bright basemap behind a dark UI and
 * under a driver's dark-adapted eyes at night. The chrome has since gone warm
 * dark (`src/theme.ts`), and the cartography follows: brown-shifted charcoal
 * land, roads a step or two lighter than the ground they cross, deep blue-grey
 * water, and warm amber/tan motorways so the road hierarchy still reads at a
 * glance. The layer *roles* are unchanged — this is Google's land/green/water/
 * road ramp structure with the values inverted and warmed, not a different
 * cartographic design.
 *
 * The basemap palette below is also what `offlineStyleSpec` draws from, so the
 * online and offline maps are the same map. They used to retype the palette as
 * separate literals and had drifted (different motorway fills, different road
 * casings) — the two modes were visibly different maps.
 *
 * The overlay colours come from `gmaps` in `theme.ts`, so the route colour the
 * contrast suite certifies is the route colour the map draws.
 */

import type { StyleSpecification } from 'maplibre-gl';
import { gmaps, type ResolvedTheme } from '../theme';

export const TILES = 'https://tiles.openfreemap.org/styles/liberty';

/**
 * Bundled offline glyphs (`public/fonts/…`), substituted by MapLibre with
 * `{fontstack}`/`{range}` at request time. The two bundled stacks are
 * `Noto Sans Regular` and `Noto Sans Bold`; the offline label layers name
 * exactly those, so no network fetch is needed for labels offline.
 */
export const BUNDLED_GLYPHS_URL = `${import.meta.env.BASE_URL}fonts/{fontstack}/{range}.pbf`;

export type BasemapMode = 'default' | 'satellite' | 'terrain';

/** Warm night cartography palette. */
export const NIGHT = {
  land: '#1C1712',
  landAlt: '#221C15',
  water: '#1D2B3A',
  waterDeep: '#17222E',
  waterLabel: '#7FA8C9',
  park: '#202B1D',
  green: '#202B1D',
  greenDeep: '#1A2418',
  building: '#292219',
  buildingOutline: '#332A1F',
  road: '#3B3227',
  roadCasing: '#2A231B',
  arterial: '#4A3E2E',
  arterialCasing: '#2E271E',
  highway: '#5E4E33',
  highwayCasing: '#7A6236',
  motorway: '#7A6132',
  motorwayCasing: '#A9822F',
  link: '#5A4A2E',
  asphalt: '#2E2A26',
  label: '#A2937D',
  labelHalo: '#171208',
  labelMajor: '#EDE2CC',
} as const;

/** Daylight cartography palette. */
export const DAY = {
  land: '#F2EFE9',
  landAlt: '#EAE6DF',
  water: '#AADAFF',
  waterDeep: '#8EC5F0',
  waterLabel: '#2A6592',
  park: '#D4EAD1',
  green: '#CBE6C7',
  greenDeep: '#B8DDB3',
  building: '#E0DCD5',
  buildingOutline: '#CCC6BC',
  road: '#FFFFFF',
  roadCasing: '#D5D0C7',
  arterial: '#FDE293',
  arterialCasing: '#E2A84B',
  highway: '#FCD570',
  highwayCasing: '#D9A73E',
  motorway: '#F8A959',
  motorwayCasing: '#D67D3E',
  link: '#FCE8B2',
  asphalt: '#D8D5CF',
  label: '#3C4043',
  labelHalo: '#FFFFFF',
  labelMajor: '#202124',
} as const;

type MapPalette = { readonly [K in keyof typeof NIGHT]: string };

function palette(theme: ResolvedTheme = 'night'): MapPalette {
  return theme === 'day' ? DAY : NIGHT;
}

/**
 * A MapLibre layer definition, as the loose JSON the style API actually is.
 *
 * The library's own `LayerSpecification` types every paint property per layer
 * type, which is the right thing for a hand-written style and the wrong thing
 * here: these layers are built as data and shipped through `as` casts to
 * `StyleSpecification`, and fighting the type system with `any` at every
 * signature was eighteen lint warnings and not one useful guarantee. This is
 * the one honest shape — an id, a type, and opaque payload — and everything
 * that consumes it does so as data.
 */
export interface LayerDef {
  id: string;
  type: string;
  source?: string;
  filter?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Remap a Liberty style's paint properties onto the night or day palette. */
export function remapPaint(layer: LayerDef, theme: ResolvedTheme = 'night'): void {
  const pal = palette(theme);
  const p = (layer.paint ??= {});
  const fill: string = String(layer['source-layer'] ?? '');
  // OpenFreeMap / OpenMapTiles puts all roads in `source-layer: 'transportation'`
  // and encodes the road hierarchy in `layer.id` (e.g. `highway_motorway_inner`,
  // `highway_major_inner`, `highway_minor`, `highway_motorway_casing`).
  const roadKey = `${fill} ${layer.id}`;

  if ((layer.type === 'fill' || layer.type === 'fill-extrusion') && (/building/.test(fill) || /building/.test(layer.id))) {
    layer.type = 'fill-extrusion';
    // 3D buildings from zoom 14, but never past a layer's own maxzoom: pushing
    // minzoom to 15 silently killed any layer capped at 14.
    const existingMin = typeof layer.minzoom === 'number' ? layer.minzoom : 14;
    let buildingMin = Math.min(existingMin, 14);
    if (typeof layer.maxzoom === 'number') buildingMin = Math.min(buildingMin, layer.maxzoom);
    layer.minzoom = buildingMin;
    for (const k of Object.keys(p)) {
      if (k.startsWith('fill-') && !k.startsWith('fill-extrusion-')) delete p[k];
    }
    if (layer.layout) {
      for (const k of Object.keys(layer.layout)) {
        if (k.startsWith('fill-') && !k.startsWith('fill-extrusion-')) delete layer.layout[k];
      }
    }
    p['fill-extrusion-color'] = pal.building;
    p['fill-extrusion-height'] = ['coalesce', ['get', 'render_height'], 10];
    p['fill-extrusion-base'] = ['coalesce', ['get', 'render_min_height'], 0];
    p['fill-extrusion-opacity'] = 0.75;
    return;
  }

  switch (layer.type) {
    case 'background':
      p['background-color'] = pal.land;
      break;

    case 'fill': {
      // Liberty/OpenMapTiles puts wood, grass, parks, aerodromes etc. all in
      // one `source-layer: 'landcover'`; the *layer id* discriminates
      // (`landcover_wood`, `landcover_grass`, `aeroway_fill`, …). Keying only
      // the source-layer painted every one of them landAlt and left aeroways
      // at the upstream bright fill. `roadKey` (source-layer + id) is the
      // same discriminator the road branch below already uses.
      const key = roadKey;
      if (/aeroway|runway|taxiway|apron/i.test(key)) p['fill-color'] = pal.asphalt;
      else if (/water|ocean|river|stream/.test(key)) p['fill-color'] = pal.water;
      else if (/forest|wood/i.test(key)) p['fill-color'] = pal.greenDeep;
      else if (/park|garden|pitch|golf/i.test(key)) p['fill-color'] = pal.park;
      else if (/grass|meadow|scrub|heath|wetland|cemetery|nature|recreation/i.test(key)) p['fill-color'] = pal.green;
      else if (/land|earth|ground|beach|sand|ice|snow/.test(key)) p['fill-color'] = pal.landAlt;
      else if (/residential|industrial|commercial|retail|suburb|quarter|neighbourhood/.test(key))
        p['fill-color'] = pal.landAlt;
      break;
    }

    case 'line': {
      const isWater = /water|river|stream|canal/i.test(roadKey);
      if (isWater) {
        p['line-color'] = pal.water;
        break;
      }
      // Park/green outlines (e.g. Liberty's `park_outline`, source-layer
      // `park`) are not roads: without this they fell through to the road
      // casing colour below.
      if (/park|forest|wood|grass|garden|pitch|cemetery|nature/i.test(roadKey)) {
        p['line-color'] = /forest|wood/i.test(roadKey) ? pal.greenDeep : pal.green;
        break;
      }
      // Motorway / trunk keep a warm tan fill with an amber casing, so the road
      // hierarchy still reads at night without the glare of a light style.
      if (/(?:motorway|trunk)(?![_-]link)/i.test(roadKey)) {
        p['line-color'] = pal.motorway;
        p['line-opacity'] = 1;
        // The Liberty style still uses the legacy `{stops: […]}` form of a
        // property function, so this scales its widths by the same 1.15 the
        // lighter style needed. Typed rather than cast three times: it is one
        // shape and `stops` is its only field.
        const lw = p['line-width'] as { stops?: [number, number][] } | undefined;
        if (lw && typeof lw === 'object' && Array.isArray(lw.stops)) {
          lw.stops = lw.stops.map(([k, v]) => [k, Math.max(0.4, v * 1.15)]);
        }
        break;
      }
      if (/primary|secondary|major|trunk[_-]link|motorway[_-]link/i.test(roadKey)) {
        p['line-color'] = pal.highway;
        p['line-opacity'] = 1;
        break;
      }
      // Everything else: a step lighter than the ground, with the casing layers
      // doing the separation.
      if (/minor|road|street|path|bridge|tunnel|service|railway|ferry|residential|tertiary|unclassified|track|highway|transportation/i.test(roadKey)) {
        p['line-color'] = pal.road;
        p['line-opacity'] = 1;
        break;
      }
      p['line-color'] = pal.roadCasing;
      break;
    }

    case 'symbol': {
      const isRoadLabel = /road|street|place/.test(fill) || /place/.test(layer.id);
      const isWater = /water|ocean|river/.test(fill);
      if (isWater) p['text-color'] = pal.waterLabel;
      else if (isRoadLabel) p['text-color'] = pal.labelMajor;
      else p['text-color'] = pal.label;
      p['text-halo-color'] = pal.labelHalo;
      p['text-halo-width'] = 1.2;
      break;
    }
  }

  // Casing layers sit directly under their fill layer with the same id prefix.
  if (layer.type === 'line' && /casing/i.test(layer.id)) {
    const isWater = /water|river|stream|canal/i.test(roadKey);
    if (isWater) {
      p['line-color'] = pal.waterDeep;
    } else if (/park|forest|wood|grass|garden|pitch|cemetery|nature/i.test(roadKey)) {
      p['line-color'] = /forest|wood/i.test(roadKey) ? pal.greenDeep : pal.green;
    } else if (/(?:motorway|trunk)(?![_-]link)/i.test(roadKey)) {
      p['line-color'] = pal.motorwayCasing;
    } else if (/primary|secondary|major|arterial|trunk[_-]link|motorway[_-]link/i.test(roadKey)) {
      p['line-color'] = pal.arterialCasing;
    } else {
      p['line-color'] = pal.roadCasing;
    }
    p['line-opacity'] = 0.9;
  }
}

/**
 * Order-comparison operators that compare a bare `["get", …]` against a number.
 *
 * `<`, `<=`, `>` and `>=` are the only operators MapLibre's expression parser
 * wraps in a runtime type assertion when one side is untyped, which is what
 * turns a missing property into a thrown error rather than a `false`.
 */
const ORDER_OPS = new Set(['<', '<=', '>', '>=']);

/**
 * Guard order comparisons against absent properties.
 *
 * The upstream style's three US route-shield layers filter on
 * `["<=", ["get", "ref_length"], 6]`. `["get", …]` is statically untyped, so
 * MapLibre wraps the comparison in an assertion that the value is a number. A
 * named road with no route ref has no `ref_length`, the assertion throws, and
 * `StyleExpression.evaluate` catches it and logs
 * "Expected value to be of type number, but found null instead." — once per
 * layer, on the first tile containing such a road. The filter result is correct
 * either way (`false`); only the log is noise, but it looks like a fault in this
 * app on every cold start.
 *
 * `["all", …]` short-circuits, so testing `has` first means the comparison is
 * never evaluated for a feature that lacks the property.
 */
function guardOrderComparisons(node: unknown): unknown {
  if (!Array.isArray(node)) return node;

  // Already guarded by an earlier pass? Return it untouched, so the transform is
  // idempotent. `buildStyle` always re-fetches the style so this cannot arise
  // today, but a remap that wraps twice is a trap for the next caller.
  if (
    node[0] === 'all' &&
    Array.isArray(node[1]) && node[1][0] === 'has' && typeof node[1][1] === 'string' &&
    Array.isArray(node[2]) && ORDER_OPS.has(node[2][0]) &&
    Array.isArray(node[2][1]) && node[2][1][0] === 'get' && node[2][1][1] === node[1][1]
  ) {
    return node;
  }

  if (
    ORDER_OPS.has(node[0]) &&
    Array.isArray(node[1]) &&
    node[1][0] === 'get' &&
    typeof node[1][1] === 'string'
  ) {
    return ['all', ['has', node[1][1]], node];
  }
  return node.map(guardOrderComparisons);
}

/**
 * How long the tile style may take before the offline style is used instead.
 *
 * This fetch had **no deadline**, and its failure mode is a map that does not
 * render: until the request settles, the map holds the empty placeholder style
 * it was constructed with — background colour, no layers, no map — and nothing
 * falls back, because nothing has failed yet. A request that hangs (a captive
 * portal, a black-holed route, WiFi with no internet behind it — all everyday
 * in a car) hangs the map with it, forever.
 *
 * The substitute is free and local: `offlineStyle` is built synchronously from
 * geometry already on the device, so giving up on the network costs nothing but
 * the better cartography. 8 s is the same order as the app's other network
 * deadlines (12 s for geocoding, 20 s for routing) and much longer than this
 * small document needs on any connection that is going to answer at all.
 */
export const STYLE_TIMEOUT_MS = 8_000;

/**
 * Fetch and transform the online tile style.
 *
 * `fetcher`/`timeoutMs` are injectable for tests; both default to the real
 * thing. The deadline covers the body read as well as the response headers —
 * a request that delivers headers and then stalls is the same hung map.
 */
export async function buildStyle(
  options: {
    fetcher?: typeof fetch;
    timeoutMs?: number;
    theme?: ResolvedTheme;
    basemapMode?: BasemapMode;
  } = {},
): Promise<StyleSpecification> {
  const theme = options.theme ?? 'night';
  const basemapMode = options.basemapMode ?? 'default';
  const timeoutMs = options.timeoutMs ?? STYLE_TIMEOUT_MS;
  // Hand-rolled rather than `AbortSignal.timeout`: as in `regions/service.ts`,
  // that API does not exist in every WebView this app ships to, and a boot
  // that cannot give up is the bug being fixed.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Timed out after ${timeoutMs} ms`, 'TimeoutError')),
    timeoutMs,
  );
  let style: StyleSpecification;
  try {
    const res = await (options.fetcher ?? fetch)(TILES, { signal: controller.signal });
    if (!res.ok) throw new Error(`Tile style unavailable (HTTP ${res.status})`);
    style = (await res.json()) as StyleSpecification;
  } finally {
    clearTimeout(timer);
  }

  const layers = style.layers as LayerDef[];
  for (const layer of layers) {
    layer.paint = layer.paint ?? {};
    remapPaint(layer, theme);
    // Google Maps labels sit above the road network but below POI icons.
    if (layer.type === 'symbol') layer.layout = { ...(layer.layout ?? {}), 'symbol-z-order': 'source' };
    if (layer.filter) layer.filter = guardOrderComparisons(layer.filter);
  }

  if (!style.sources) style.sources = {};

  let baseLayers: LayerDef[] = layers;
  if (basemapMode === 'satellite') {
    style.sources['canopy-satellite'] = {
      type: 'raster',
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      maxzoom: 19,
      attribution: 'Tiles © Esri',
    } as StyleSpecification['sources'][string];
    const bgLayers = layers.filter((l) => l.type === 'background');
    for (const bg of bgLayers) {
      bg.paint = { ...(bg.paint ?? {}), 'background-opacity': 0 };
    }
    // Drop opaque land/water/building fills so satellite imagery shows through beneath roads & labels.
    // Also drop the upstream Natural Earth raster: drawn over the imagery it
    // would just double-draw a second, blurry basemap.
    const vectorOverlays = layers.filter(
      (l) =>
        l.type !== 'background' &&
        l.type !== 'fill' &&
        l.type !== 'fill-extrusion' &&
        !(l.type === 'raster' && /natural[ _-]?earth/i.test(`${l.id} ${String(l.source ?? '')}`)),
    );
    baseLayers = [
      ...bgLayers,
      { id: 'canopy-satellite', type: 'raster', source: 'canopy-satellite' },
      ...vectorOverlays,
    ];
  } else if (basemapMode === 'terrain') {
    style.sources['canopy-terrain'] = {
      type: 'raster',
      tiles: ['https://tile.opentopomap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 17,
      attribution: 'Map data: © OpenStreetMap contributors, SRTM | Map style: © OpenTopoMap (CC-BY-SA)',
    } as StyleSpecification['sources'][string];
    const bgLayers = layers.filter((l) => l.type === 'background');
    for (const bg of bgLayers) {
      bg.paint = { ...(bg.paint ?? {}), 'background-opacity': 0 };
    }
    baseLayers = [
      ...bgLayers,
      { id: 'canopy-terrain', type: 'raster', source: 'canopy-terrain' },
    ];
  }

  // The tile style has no offline overlay sources; add them (empty) so the
  // overlay layers always resolve, whichever style is active.
  for (const [id, src] of Object.entries(overlaySources())) {
    if (!style.sources[id]) style.sources[id] = src as StyleSpecification['sources'][string];
  }

  // The loose `LayerDef` is the same data `StyleSpecification` holds — that is
  // what the interface above is for — and the boundary where it is accepted is
  // written down as exactly one cast rather than one per layer.
  style.layers = [...baseLayers, ...overlays(theme)] as unknown as StyleSpecification['layers'];

  style.glyphs = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
  return style;
}

/**
 * Google's route line width, shared by the route, the portion already
 * driven and the traffic tint. All three are the same physical stripe: the tint
 * recolours it rather than sitting beside it.
 */
export const ROUTE_LINE_WIDTH = ['interpolate', ['linear'], ['zoom'], 4, 3.5, 10, 6.5, 14, 14, 18, 24];

/** The casing is the same stripe, stepped wider so it reads as an edge. */
export const ROUTE_CASING_WIDTH = ['interpolate', ['linear'], ['zoom'], 4, 5, 10, 10, 14, 20, 18, 30];

/** GeoJSON source holding the traffic tint, one feature per stretch of road. */
export const TRAFFIC_SOURCE = 'canopy-route-traffic';

/**
 * The traffic tint, as separate layers over one GeoJSON source.
 *
 * Only `slow` and `dense` stretches get a layer. A stretch the provider reported
 * no congestion for is left as the normal route stripe, because a green line
 * would claim "clear road" that we were never told about.
 *
 * These are drawn *after* `canopy-route`: a tint underneath a route of at least
 * the same width is not a tint, it is a hidden layer.
 */
export function trafficLayers(): LayerDef[] {
  return [
    {
      id: 'canopy-route-traffic',
      type: 'line',
      source: TRAFFIC_SOURCE,
      filter: ['==', ['get', 'level'], 'dense'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-width': ROUTE_LINE_WIDTH, 'line-color': gmaps.routeTrafficSlow },
    },
    {
      id: 'canopy-route-traffic-slow',
      type: 'line',
      source: TRAFFIC_SOURCE,
      filter: ['==', ['get', 'level'], 'slow'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-width': ROUTE_LINE_WIDTH, 'line-color': gmaps.routeTraffic },
    },
  ];
}

/**
 * The navigation overlays, in draw order: the route and its casing, the
 * traffic tint, the driven portion, then the markers.
 *
 * The route is a thick emerald stripe over a darker casing; traffic tints the
 * stripe amber/red rather than replacing it.
 *
 * Shared by both basemaps. There used to be two copies of this list — one here
 * for the tile style, one in `map/MapView.tsx` for the offline style — and they
 * had drifted: different casing ramps and a destination shadow called
 * `canopy-dest-shadow` in one and `canopy-destination-shadow` in the other.
 * Duplicated paint is duplicated bugs, so the offline style now asks for the
 * same list.
 */
export function navOverlays(theme: ResolvedTheme = 'night'): LayerDef[] {
  const pal = palette(theme);
  // No `canopy-avoid` layers: nothing ever populated that source (the App's
  // avoidances are routing flags, sent as `avoid: []`), so the layers were a
  // fake capability that always drew nothing. Removed rather than wired.
  return [
    // --- alternative routes (drawn below the primary route) ---
    {
      id: 'canopy-route-alts-casing',
      type: 'line',
      source: 'canopy-route-alts',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#2B3540', 'line-width': ROUTE_CASING_WIDTH, 'line-opacity': 0.8 },
    },
    {
      id: 'canopy-route-alts-line',
      type: 'line',
      source: 'canopy-route-alts',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#6E8296', 'line-width': ROUTE_LINE_WIDTH, 'line-opacity': 0.85 },
    },

    // --- route casing ---
    {
      id: 'canopy-route-casing',
      type: 'line',
      source: 'canopy-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': gmaps.routeCasing, 'line-width': ROUTE_CASING_WIDTH, 'line-opacity': 0.9 },
    },
    // --- the route itself ---
    {
      id: 'canopy-route',
      type: 'line',
      source: 'canopy-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': gmaps.route, 'line-width': ROUTE_LINE_WIDTH },
    },
    // --- traffic tint, above the route so it can actually be seen ---
    ...trafficLayers(),
    // --- travelled portion (dimmed, greys out the part already driven) ---
    // Drawn last of the three, and deliberately: all three are the same stripe
    // in the same place, so a grey line *under* a route line of equal width is
    // not a dimmed route, it is an invisible one.
    {
      id: 'canopy-route-travelled',
      type: 'line',
      source: 'canopy-route-travelled',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': gmaps.routeTravelled, 'line-width': ROUTE_LINE_WIDTH, 'line-opacity': 0.75 },
    },

    // --- maneuver markers along the route ---
    {
      id: 'canopy-maneuver-markers',
      type: 'circle',
      source: 'canopy-maneuvers',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 4, 14, 7, 18, 10],
        'circle-color': pal.land,
        'circle-stroke-color': gmaps.maneuverRing,
        'circle-stroke-width': 2.5,
      },
    },

    // --- origin puck ---
    {
      id: 'canopy-origin-halo',
      type: 'circle',
      source: 'canopy-origin',
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 9, 14, 16, 18, 24], 'circle-color': gmaps.originDot, 'circle-opacity': 0.18 },
    },
    {
      id: 'canopy-origin',
      type: 'circle',
      source: 'canopy-origin',
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 4.5, 14, 7.5, 18, 11], 'circle-color': pal.labelMajor, 'circle-stroke-width': 3, 'circle-stroke-color': gmaps.originDot },
    },

    // --- destination pin ---
    {
      id: 'canopy-dest-shadow',
      type: 'circle',
      source: 'canopy-destination',
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 6, 14, 10, 18, 14], 'circle-color': '#000000', 'circle-opacity': 0.32, 'circle-translate': [0, 2] },
    },
    {
      id: 'canopy-destination',
      type: 'circle',
      source: 'canopy-destination',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 5, 14, 8.5, 18, 12],
        'circle-color': gmaps.destinationPin,
        'circle-stroke-color': '#FFFFFF',
        'circle-stroke-width': 2.5,
      },
    },
    {
      id: 'canopy-destination-inner',
      type: 'circle',
      source: 'canopy-destination',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 1.8, 14, 3.2, 18, 4.6],
        'circle-color': '#FFFFFF',
      },
    },

    // --- live location puck ---
    {
      id: 'canopy-location-accuracy-ring',
      type: 'fill',
      source: 'canopy-location',
      filter: ['all', ['==', ['geometry-type'], 'Polygon'], ['!=', ['get', 'role'], 'heading']],
      paint: { 'fill-color': gmaps.accuracyCircle, 'fill-opacity': 0.14 },
    },
    {
      id: 'canopy-location-heading',
      type: 'fill',
      source: 'canopy-location',
      filter: ['==', ['get', 'role'], 'heading'],
      paint: { 'fill-color': gmaps.originDot, 'fill-opacity': 0.35 },
    },
    {
      id: 'canopy-location-accuracy',
      type: 'circle',
      source: 'canopy-location',
      filter: ['all', ['==', ['geometry-type'], 'Point'], ['!', ['has', 'accuracy']]],
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 12, 14, 40, 18, 90], 'circle-color': gmaps.accuracyCircle, 'circle-opacity': 0.14 },
    },
    {
      id: 'canopy-location',
      type: 'circle',
      source: 'canopy-location',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-radius': 7, 'circle-color': gmaps.originDot, 'circle-stroke-width': 3, 'circle-stroke-color': pal.land },
    },

    // --- driver reports (hazards, closures, …) ---
    // Amber, the chrome accent, because a report is a "something ahead" mark
    // rather than a traffic state: the traffic ramp owns red/orange/green on the
    // route stripe, and reusing it here would make a user report indistinguishable
    // from provider data — which this app never does.
    {
      id: 'canopy-report-marks',
      type: 'circle',
      source: 'canopy-reports',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 5, 14, 9, 18, 13],
        'circle-color': gmaps.originDot,
        'circle-stroke-color': pal.land,
        'circle-stroke-width': 2,
      },
    },

    // --- saved place pins ---
    {
      id: 'canopy-saved-pins',
      type: 'circle',
      source: 'canopy-saved',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 4.5, 14, 7.5, 18, 10.5],
        'circle-color': theme === 'day' ? '#E37400' : '#FFB454',
        'circle-stroke-color': '#FFFFFF',
        'circle-stroke-width': 2,
      },
    },

    // --- dropped / selected pin ---
    {
      id: 'canopy-pin-halo',
      type: 'circle',
      source: 'canopy-pin',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 11, 14, 18, 18, 26],
        'circle-color': gmaps.originDot,
        'circle-opacity': 0.24,
      },
    },
    {
      id: 'canopy-pin',
      type: 'circle',
      source: 'canopy-pin',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 6, 14, 9.5, 18, 13],
        'circle-color': gmaps.originDot,
        'circle-stroke-color': '#FFFFFF',
        'circle-stroke-width': 2.5,
      },
    },
  ];
}

/**
 * The imported-`.osm` road overlay, for the *tile* style only.
 *
 * On the tile basemap the imported extract is drawn as a class-coloured road
 * network over the tiles. The offline style draws its own `canopy-osm-*`
 * layers with a zoom ramp tuned for province scale, and a second
 * `canopy-osm-roads` there would be a duplicate layer id — which MapLibre
 * rejects outright. That split is why this is a separate function rather than
 * one more entry in `navOverlays()`.
 */
export function tileOsmOverlay(theme: ResolvedTheme = 'night'): LayerDef[] {
  return [
    {
      id: 'canopy-osm-roads',
      type: 'line',
      source: 'canopy-osm',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': roadClassColour(theme),
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 3, 18, 8],
      },
    },
  ];
}

/**
 * Every overlay layer the tile style draws: the imported-extract roads
 * *under* the shared navigation set.
 *
 * Order is paint order in MapLibre: the imported roads must come first, or
 * `canopy-osm-roads` paints over the route, the puck and the pins — claiming
 * the road network is on top of the navigation the map exists to show.
 */
export function overlays(theme: ResolvedTheme = 'night'): LayerDef[] {
  return [...tileOsmOverlay(theme), ...navOverlays(theme)];
}

/**
 * Zoom-dependent width for the offline road layers.
 *
 * The offline map's problem was never missing geometry -- `roadsToGeoJSON`
 * already mirrors every road in the dataset -- it was that the width ramp
 * started at zoom 10, so a province fitted to the viewport (zoom ~6) drew as a
 * one-pixel hairline and read as empty. Two rungs matter more than the rest:
 *
 *   - a floor at the low end, so the network is legible when zoomed out;
 *   - arterials held near their high width down to zoom ~7, because at province
 *     scale a motorway is the only thing that should still be readable.
 *
 * Keeping arterials and minor roads as separate layers (rather than one `match`
 * on class) is what allows that: a single `line-width` cannot make one class
 * thick at zoom 6 and another almost invisible.
 */
export function widthAt(stops: readonly (number | readonly number[])[]): unknown {
  return ['interpolate', ['linear'], ['zoom'], ...stops.flat()];
}

/** Highways that must stay legible at province zoom. */
const ARTERIAL = ['motorway', 'trunk', 'primary', 'secondary'];

/**
 * Class → colour for the imported road network.
 *
 * This used to be written as one `match` expression with `...LINK` spread into
 * it — four labels sprayed against a *single* output — which is not a `match`
 * at all: after the input, MapLibre wants label/output *pairs* plus a fallback,
 * and the hand-written form had an even argument count where an odd one was
 * required. MapLibre rejected the whole style with
 * `layers[N].paint.line-color: Expected an even number of arguments`, and the
 * rejection is total — no layers, no attribution, an empty map — while the unit
 * tests, which inspect the object rather than load it, saw nothing wrong.
 *
 * The colours now come from this table and the expression is built by pairing
 * them mechanically, so the shape cannot drift again: every key is a label, the
 * value beside it is its output, and the fallback is added last.
 */
function roadClassColourTable(pal: MapPalette): Record<string, string> {
  return {
    motorway: pal.motorway,
    trunk: pal.motorway,
    motorway_link: pal.link,
    trunk_link: pal.link,
    primary_link: pal.link,
    secondary_link: pal.link,
    tertiary_link: pal.link,
    residential_link: pal.link,
    living_street_link: pal.link,
    service_link: pal.link,
    primary: pal.highway,
    secondary: pal.arterial,
  };
}

/** `['match', ['get', 'class'], label, colour, …, fallback]`, well-formed by construction. */
export function roadClassColour(theme: ResolvedTheme = 'night'): unknown[] {
  const pal = palette(theme);
  return [
    'match', ['get', 'class'],
    ...Object.entries(roadClassColourTable(pal)).flatMap(([klass, colour]) => [klass, colour]),
    pal.road,
  ];
}

/** MapLibre filter matching only arterial classes. */
export function arterialFilter(): unknown[] {
  // Label/output pairs, mechanically — the same mistake as `roadClassColour`'s
  // predecessor lived here: `['match', input, ...four labels, true, false]` is
  // six arguments after the input where `match` wants 2N+1, so MapLibre
  // rejected the whole offline style and the tests, which only looked at the
  // array's shape from the outside, saw a plausible-looking filter.
  return ['match', ['get', 'class'], ...ARTERIAL.flatMap((klass) => [klass, true]), false];
}

/**
 * The offline style: the night palette over our own parsed `.osm` geometry.
 *
 * Takes the navigation overlay layers as an argument rather than importing them,
 * because those live with the map component that owns them, and importing the
 * component here would drag `maplibre-gl` into a pure module.
 */
export function offlineStyleSpec(
  overlayLayerDefs: LayerDef[],
  pmtilesUrl?: string,
  options?: { theme?: ResolvedTheme; glyphsUrl?: string },
): StyleSpecification {
  const theme = options?.theme ?? 'night';
  const pal = palette(theme);
  const baseLayers: LayerDef[] = [
    { id: 'bg', type: 'background', paint: { 'background-color': pal.land } },
    {
      id: 'canopy-osm-green', type: 'fill', source: 'canopy-osm-green',
      paint: {
        'fill-color': ['match', ['get', 'class'], 'forest', pal.greenDeep, 'wood', pal.greenDeep, pal.green],
        'fill-opacity': 0.9,
      },
    },
    {
      id: 'canopy-osm-water', type: 'line', source: 'canopy-osm-water',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      // Floored for the same reason as the roads: a river that vanishes below
      // zoom 9 makes a province look like it has no geography.
      paint: {
        'line-color': pal.water,
        'line-width': widthAt([4, 0.8, 8, 1.4, 14, 4, 18, 12]),
      },
    },
    // Casing under everything, so a road still reads against the ground it
    // crosses. Drawn first for that reason.
    {
      id: 'canopy-osm-casing', type: 'line', source: 'canopy-osm',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': pal.roadCasing,
        'line-width': widthAt([4, 1.4, 8, 2.2, 14, 5, 18, 12]),
      },
    },
    // Minor roads: present when zoomed out, fading back as the arterial
    // network takes over. Above zoom 13 they are the point, not the noise.
    {
      id: 'canopy-osm-minor', type: 'line', source: 'canopy-osm',
      filter: ['all', ['==', ['geometry-type'], 'LineString'], ['!', arterialFilter()]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': pal.road,
        'line-width': widthAt([5, 0.5, 9, 1, 13, 2.4, 16, 5, 18, 8]),
        // Slightly translucent when far out: the point is to show that a
        // network exists, not to compete with the arterials drawn on top.
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.55, 11, 0.85, 14, 1],
      },
    },
    // Arterials, drawn last so they sit above the minor network.
    {
      id: 'canopy-osm-roads', type: 'line', source: 'canopy-osm',
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': roadClassColour(theme),
        // Held wide down to zoom 6, which is where a province sits.
        'line-width': [
          'interpolate', ['linear'], ['zoom'],
          6, ['match', ['get', 'class'], 'motorway', 2.2, 'trunk', 2.0, 1.5],
          10, ['match', ['get', 'class'], 'motorway', 2.6, 'trunk', 2.4, 1.9],
          14, ['match', ['get', 'class'], 'motorway', 4, 'trunk', 3.6, 2.6],
          18, 9,
        ],
      },
    },
  ];

  // Legacy GeoJSON lakes are Polygons (open waterways stay LineStrings): fill
  // them, or they render as land-coloured interiors with a blue outline. In
  // PMTiles mode the dedicated `canopy-water-fill` layer below does this.
  if (!pmtilesUrl) {
    baseLayers.splice(2, 0, {
      id: 'canopy-osm-water-fill', type: 'fill', source: 'canopy-osm-water',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': pal.water },
    });
  }

  // Legacy GeoJSON mode (no PMTiles): road names come from `canopy-osm`;
  // `roadsToGeoJSON` carries the way's `name` when the extract has one.
  if (options?.glyphsUrl && !pmtilesUrl) {
    baseLayers.push({
      id: 'canopy-road-labels-legacy',
      type: 'symbol',
      source: 'canopy-osm',
      minzoom: 12,
      layout: {
        'symbol-placement': 'line',
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 12, 10, 16, 13],
        'text-optional': true,
      },
      paint: {
        'text-color': pal.label,
        'text-halo-color': pal.labelHalo,
        'text-halo-width': 1.2,
      },
    });
  }

  const style = {
    version: 8,
    // No `glyphs` key at all unless `options?.glyphsUrl` is explicitly passed —
    // the validator reads a present `glyphs: undefined` as a declaration and
    // rejects the entire offline style.
    sources: overlaySources(),
    layers: [...baseLayers, ...overlayLayerDefs],
  } as StyleSpecification;

  if (options?.glyphsUrl) {
    style.glyphs = options.glyphsUrl;
  }

  if (pmtilesUrl) {
    delete style.sources['canopy-osm'];
    delete style.sources['canopy-osm-water'];
    delete style.sources['canopy-osm-green'];
    style.sources['canopy-basemap'] = { type: 'vector', url: pmtilesUrl, attribution: OSM_ATTRIBUTION };
    for (const layer of baseLayers) {
      if (!layer.source) continue;
      const sourceLayer = layer.source === 'canopy-osm' ? 'roads' : layer.source === 'canopy-osm-water' ? 'water' : layer.source === 'canopy-osm-green' ? 'green' : null;
      if (sourceLayer) {
        layer.source = 'canopy-basemap';
        layer['source-layer'] = sourceLayer;
      }
    }
    // Landuse and water fill sit underneath roads; 3D buildings sit above roads and below nav overlays.
    baseLayers.splice(1, 0, {
      id: 'canopy-landuse',
      type: 'fill',
      source: 'canopy-basemap',
      'source-layer': 'landuse',
      minzoom: 10,
      paint: { 'fill-color': pal.landAlt, 'fill-opacity': 0.5 },
    });
    baseLayers.splice(3, 0, {
      id: 'canopy-water-fill',
      type: 'fill',
      source: 'canopy-basemap',
      'source-layer': 'water',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': pal.water },
    });
    baseLayers.push({
      id: 'canopy-buildings',
      type: 'fill-extrusion',
      source: 'canopy-basemap',
      'source-layer': 'building',
      minzoom: 14,
      paint: {
        'fill-extrusion-color': pal.building,
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 10],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.75,
      },
    });
    if (options?.glyphsUrl) {
      baseLayers.push(
        {
          id: 'canopy-road-labels',
          type: 'symbol',
          source: 'canopy-basemap',
          'source-layer': 'roads',
          minzoom: 12,
          layout: {
            'symbol-placement': 'line',
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Regular'],
            'text-size': ['interpolate', ['linear'], ['zoom'], 12, 10, 16, 13],
          },
          paint: {
            'text-color': pal.label,
            'text-halo-color': pal.labelHalo,
            'text-halo-width': 1.2,
          },
        },
        {
          id: 'canopy-place-labels',
          type: 'symbol',
          source: 'canopy-basemap',
          'source-layer': 'place',
          layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Bold'],
            'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 12, 16],
          },
          paint: {
            'text-color': pal.labelMajor,
            'text-halo-color': pal.labelHalo,
            'text-halo-width': 1.5,
          },
        },
        {
          id: 'canopy-poi-labels',
          type: 'symbol',
          source: 'canopy-basemap',
          'source-layer': 'poi',
          minzoom: 14,
          layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Regular'],
            'text-size': 11,
          },
          paint: {
            'text-color': pal.label,
            'text-halo-color': pal.labelHalo,
            'text-halo-width': 1.2,
          },
        },
      );
    }
    style.layers = [...baseLayers, ...overlayLayerDefs] as unknown as StyleSpecification['layers'];
  }
  return style;
}

const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

/**
 * Required credit for the data these layers draw.
 *
 * Every geometry here is derived from OpenStreetMap -- the road graph, the
 * gazetteer, and the simplified render lines -- whether it arrived over the
 * network as tiles or as a local `.osm` import. The ODbL requires that credit be
 * *displayed*, in both cases, so it is attached to the sources here and
 * rendered by MapLibre's attribution control rather than hidden in a comment.
 *
 * `buildStyle` also merges these sources into the online tile style, which is
 * what makes the credit appear next to the tile provider's own rather than only
 * when the offline style is active.
 */
export const OSM_ATTRIBUTION =
  '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>';

/** Empty GeoJSON sources for every layer the overlays reference. */
export function overlaySources(): Record<string, unknown> {
  return {
    'canopy-route': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-route-alts': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-route-travelled': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    // The tint is its own source so a stretch of road can carry a `level`
    // without every other feature having to pretend to be a road.
    [TRAFFIC_SOURCE]: { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-maneuvers': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    // The driver's own reports. No attribution: this is not map data, it is
    // what the person in the car just told us.
    'canopy-reports': { type: 'geojson', data: EMPTY },
    'canopy-origin': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-destination': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-pin': { type: 'geojson', data: EMPTY },
    'canopy-saved': { type: 'geojson', data: EMPTY },
    'canopy-location': { type: 'geojson', data: EMPTY },
    'canopy-osm': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-osm-water': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
    'canopy-osm-green': { type: 'geojson', data: EMPTY, attribution: OSM_ATTRIBUTION },
  };
}
