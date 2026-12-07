/**
 * Pluggable online search providers:
 *  - `photon` (default): fast OSM-based autocomplete with automatic Nominatim fallback
 *  - `nominatim`: classic OpenStreetMap Nominatim
 *  - `here`: HERE Discover / Geocode (bring-your-own API key)
 *  - `mapbox`: Mapbox Search Box forward (bring-your-own access token)
 *  - `custom`: self-hosted or third-party Photon / Pelias / Nominatim endpoint
 */

import type { LatLng } from '../geo';
import { validateEndpoint, type OnlineSearchProvider } from '../settings';
import {
  CATEGORIES,
  GEOCODE_TIMEOUT_MS,
  searchCategoryOnline,
  searchPlaces,
  type Place,
} from './geocode';

export type { OnlineSearchProvider };

export interface SearchProviderConfig {
  provider: OnlineSearchProvider;
  apiKey?: string;
  endpoint?: string;
}

export const PHOTON_ENDPOINT = 'https://photon.komoot.io/api';

export const ONLINE_SEARCH_PROVIDERS: readonly {
  id: OnlineSearchProvider;
  label: string;
  description: string;
  needsKey: boolean;
  needsEndpoint: boolean;
}[] = [
  {
    id: 'photon',
    label: 'Photon',
    description: 'Fast OSM prefix search with automatic Nominatim fallback (free, default).',
    needsKey: false,
    needsEndpoint: false,
  },
  {
    id: 'nominatim',
    label: 'Nominatim',
    description: 'Standard OpenStreetMap geocoder (free, 1 req/s rate limit).',
    needsKey: false,
    needsEndpoint: false,
  },
  {
    id: 'here',
    label: 'HERE',
    description: 'HERE Discover & Geocode for broader business coverage (requires API key).',
    needsKey: true,
    needsEndpoint: false,
  },
  {
    id: 'mapbox',
    label: 'Mapbox',
    description: 'Mapbox Search Box POI search (requires access token).',
    needsKey: true,
    needsEndpoint: false,
  },
  {
    id: 'custom',
    label: 'Custom',
    description: 'Your own Pelias, Photon, or Nominatim-compatible HTTPS endpoint.',
    needsKey: true,
    needsEndpoint: true,
  },
];

function abortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError';
}

function str(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s.length > 0 ? s : undefined;
}

function isFiniteNear(near?: LatLng): near is LatLng {
  return Boolean(near && Number.isFinite(near[0]) && Number.isFinite(near[1]));
}

async function fetchJson(url: string, signal?: AbortSignal, init?: RequestInit): Promise<unknown> {
  if (signal?.aborted) throw abortError();
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, GEOCODE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new Error(`Search provider returned HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error('Online search timed out.');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function normOsmType(raw: unknown): 'node' | 'way' | 'relation' {
  if (raw === 'W' || raw === 'way') return 'way';
  if (raw === 'R' || raw === 'relation') return 'relation';
  return 'node';
}

function dedupeJoin(parts: (string | undefined)[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out.join(', ');
}

function parseGeoJsonFeatures(data: unknown, idPrefix = 'photon'): Place[] {
  const features = (data as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return [];
  const out: Place[] = [];
  for (const raw of features) {
    if (!raw || typeof raw !== 'object') continue;
    const f = raw as {
      geometry?: { coordinates?: unknown };
      bbox?: unknown;
      properties?: Record<string, unknown>;
    };
    const coords = f.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;

    const p = f.properties ?? {};
    const house = str(p.housenumber) ?? str(p.house_number);
    const street = str(p.street);
    const suburb = str(p.district) ?? str(p.locality) ?? str(p.neighbourhood);
    const city = str(p.city) ?? str(p.town) ?? str(p.village) ?? str(p.county);
    const state = str(p.state) ?? str(p.region);
    const postcode = str(p.postcode) ?? str(p.postalcode);
    const country = str(p.country);
    const streetAddr = [house, street].filter(Boolean).join(' ') || undefined;
    const name = str(p.name) || streetAddr || city || suburb || state || country || 'Unknown';
    const displayName =
      str(p.label) ||
      dedupeJoin([name, streetAddr, suburb, city, state, postcode, country]) ||
      name;

    const rawOsmId = p.osm_id != null ? Number(p.osm_id) : NaN;
    const hasOsm = Number.isFinite(rawOsmId) && rawOsmId > 0;
    const osmType = normOsmType(p.osm_type);
    const osmId = hasOsm ? rawOsmId : 0;
    const id = hasOsm
      ? `${osmType}/${osmId}`
      : str(p.gid) ?? `${idPrefix}:${lon.toFixed(5)},${lat.toFixed(5)}:${name}`;

    const osmKey = str(p.osm_key) ?? str(p.layer) ?? 'place';
    const osmValue = str(p.osm_value) ?? osmKey;
    const extent = Array.isArray(p.extent) && p.extent.length === 4 ? p.extent.map(Number) : null;
    const featBbox = Array.isArray(f.bbox) && f.bbox.length === 4 ? f.bbox.map(Number) : null;
    const bbox: [number, number, number, number] | undefined =
      extent && extent.every(Number.isFinite)
        ? [extent[0], extent[3], extent[2], extent[1]] // Photon [W, N, E, S] -> [W, S, E, N]
        : featBbox && featBbox.every(Number.isFinite)
          ? [featBbox[0], featBbox[1], featBbox[2], featBbox[3]]
          : undefined;

    const explicitImp =
      typeof p.importance === 'number' && Number.isFinite(p.importance)
        ? p.importance
        : typeof p.confidence === 'number' && Number.isFinite(p.confidence)
          ? p.confidence
          : undefined;
    const importance =
      explicitImp ?? (osmValue === 'city' || osmValue === 'town' || (str(p.name) && str(p.osm_key)) ? 0.6 : 0.4);

    out.push({
      id,
      name,
      displayName,
      lat,
      lon,
      category: osmKey,
      type: osmValue,
      osmType,
      osmId,
      ...(bbox ? { bbox } : {}),
      importance,
      ...(str(p.brand) ? { brand: str(p.brand) } : {}),
      ...(street ? { street } : {}),
      ...(house ? { house } : {}),
      ...(suburb ? { suburb } : {}),
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      ...(postcode ? { postcode } : {}),
    });
  }
  return out;
}

function parseNominatimArray(data: unknown): Place[] {
  if (!Array.isArray(data)) return [];
  const out: Place[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as {
      osm_type?: unknown;
      osm_id?: unknown;
      lat?: unknown;
      lon?: unknown;
      name?: unknown;
      display_name?: unknown;
      category?: unknown;
      class?: unknown;
      type?: unknown;
      addresstype?: unknown;
      importance?: unknown;
      boundingbox?: unknown;
      namedetails?: { brand?: unknown };
      address?: Record<string, unknown>;
    };
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const osmType = normOsmType(p.osm_type);
    const osmId = Number.isFinite(Number(p.osm_id)) ? Number(p.osm_id) : 0;
    const displayName = str(p.display_name) ?? str(p.name) ?? 'Unknown';
    const name = str(p.name) ?? displayName.split(',')[0].trim();
    const addr = p.address;
    const street = str(addr?.road) ?? str(addr?.street);
    const house = str(addr?.house_number);
    const suburb = str(addr?.suburb) ?? str(addr?.neighbourhood) ?? str(addr?.quarter);
    const city = str(addr?.city) ?? str(addr?.town) ?? str(addr?.village) ?? str(addr?.municipality);
    const state = str(addr?.state) ?? str(addr?.province);
    const postcode = str(addr?.postcode);
    const bb = Array.isArray(p.boundingbox) && p.boundingbox.length === 4 ? p.boundingbox.map(Number) : null;
    out.push({
      id: osmId > 0 ? `${osmType}/${osmId}` : `custom:${lon.toFixed(5)},${lat.toFixed(5)}:${name}`,
      name,
      displayName,
      lat,
      lon,
      category: str(p.category) ?? str(p.class) ?? str(p.type) ?? 'place',
      type: str(p.type) ?? str(p.addresstype) ?? 'place',
      osmType,
      osmId,
      ...(bb && bb.every(Number.isFinite) ? { bbox: [bb[2], bb[0], bb[3], bb[1]] as [number, number, number, number] } : {}),
      ...(typeof p.importance === 'number' && Number.isFinite(p.importance) ? { importance: p.importance } : {}),
      ...(str(p.namedetails?.brand) ? { brand: str(p.namedetails?.brand) } : {}),
      ...(street ? { street } : {}),
      ...(house ? { house } : {}),
      ...(suburb ? { suburb } : {}),
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      ...(postcode ? { postcode } : {}),
    });
  }
  return out;
}

async function searchPhoton(
  query: string,
  opts: { near?: LatLng; limit: number; signal?: AbortSignal; bbox?: [number, number, number, number] },
): Promise<Place[]> {
  const u = new URL(PHOTON_ENDPOINT);
  u.searchParams.set('q', query);
  u.searchParams.set('limit', String(opts.limit));
  if (isFiniteNear(opts.near)) {
    u.searchParams.set('lat', String(opts.near[1]));
    u.searchParams.set('lon', String(opts.near[0]));
  }
  if (opts.bbox && opts.bbox.every(Number.isFinite)) {
    u.searchParams.set('bbox', opts.bbox.join(','));
  }
  const data = await fetchJson(u.toString(), opts.signal);
  return parseGeoJsonFeatures(data, 'photon');
}

async function searchHere(
  query: string,
  opts: { near?: LatLng; limit: number; signal?: AbortSignal; apiKey: string },
): Promise<Place[]> {
  const key = opts.apiKey.trim();
  if (!key) throw new Error('HERE API key is required for HERE search.');
  const u = new URL(
    isFiniteNear(opts.near)
      ? 'https://discover.search.hereapi.com/v1/discover'
      : 'https://geocode.search.hereapi.com/v1/geocode',
  );
  u.searchParams.set('q', query);
  if (isFiniteNear(opts.near)) {
    u.searchParams.set('at', `${opts.near[1]},${opts.near[0]}`);
  }
  u.searchParams.set('limit', String(opts.limit));
  u.searchParams.set('apiKey', key);

  const data = await fetchJson(u.toString(), opts.signal);
  const items = (data as { items?: unknown[] } | null)?.items;
  if (!Array.isArray(items)) return [];

  const out: Place[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      id?: unknown;
      title?: unknown;
      resultType?: unknown;
      position?: { lat?: unknown; lng?: unknown };
      address?: {
        label?: unknown;
        houseNumber?: unknown;
        street?: unknown;
        district?: unknown;
        city?: unknown;
        state?: unknown;
        postalCode?: unknown;
        countryName?: unknown;
      };
      categories?: { name?: unknown }[];
    };
    const lat = Number(item.position?.lat);
    const lon = Number(item.position?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const addr = item.address;
    const name = str(item.title) ?? str(addr?.label) ?? 'Unknown';
    const displayName =
      str(addr?.label) ??
      dedupeJoin([name, str(addr?.street), str(addr?.city), str(addr?.state), str(addr?.countryName)]) ??
      name;
    const catName = str(item.categories?.[0]?.name) ?? str(item.resultType) ?? 'place';
    out.push({
      id: str(item.id) ? `here:${str(item.id)}` : `here:${lon.toFixed(5)},${lat.toFixed(5)}`,
      name,
      displayName,
      lat,
      lon,
      category: catName,
      type: str(item.resultType) ?? catName,
      osmType: 'node',
      osmId: 0,
      importance: 0.6,
      ...(str(addr?.street) ? { street: str(addr?.street) } : {}),
      ...(str(addr?.houseNumber) ? { house: str(addr?.houseNumber) } : {}),
      ...(str(addr?.district) ? { suburb: str(addr?.district) } : {}),
      ...(str(addr?.city) ? { city: str(addr?.city) } : {}),
      ...(str(addr?.state) ? { state: str(addr?.state) } : {}),
      ...(str(addr?.postalCode) ? { postcode: str(addr?.postalCode) } : {}),
    });
  }
  return out;
}

async function searchMapbox(
  query: string,
  opts: { near?: LatLng; limit: number; signal?: AbortSignal; apiKey: string },
): Promise<Place[]> {
  const token = opts.apiKey.trim();
  if (!token) throw new Error('Mapbox access token is required for Mapbox search.');
  const u = new URL('https://api.mapbox.com/search/searchbox/v1/forward');
  u.searchParams.set('q', query);
  u.searchParams.set('limit', String(Math.min(10, Math.max(1, opts.limit))));
  if (isFiniteNear(opts.near)) {
    u.searchParams.set('proximity', `${opts.near[0]},${opts.near[1]}`);
  }
  u.searchParams.set('access_token', token);

  const data = await fetchJson(u.toString(), opts.signal);
  const features = (data as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return [];

  const out: Place[] = [];
  for (const raw of features) {
    if (!raw || typeof raw !== 'object') continue;
    const f = raw as {
      geometry?: { coordinates?: unknown };
      properties?: {
        mapbox_id?: unknown;
        name?: unknown;
        full_address?: unknown;
        place_formatted?: unknown;
        brand?: unknown;
        poi_category?: unknown;
        feature_type?: unknown;
        context?: {
          address?: { address_number?: unknown; street_name?: unknown };
          street?: { name?: unknown };
          neighborhood?: { name?: unknown };
          place?: { name?: unknown };
          locality?: { name?: unknown };
          region?: { region_code?: unknown; name?: unknown };
          postcode?: { name?: unknown };
        };
      };
    };
    const coords = f.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;

    const p = f.properties ?? {};
    const ctx = p.context ?? {};
    const brandRaw = Array.isArray(p.brand) ? p.brand[0] : p.brand;
    const catRaw = Array.isArray(p.poi_category) ? p.poi_category[0] : p.feature_type;
    const name = str(p.name) ?? str(p.full_address) ?? 'Unknown';
    const displayName = str(p.full_address) ?? str(p.place_formatted) ?? name;
    const street = str(ctx.street?.name) ?? str(ctx.address?.street_name);
    const house = str(ctx.address?.address_number);
    const suburb = str(ctx.neighborhood?.name);
    const city = str(ctx.place?.name) ?? str(ctx.locality?.name);
    const state = str(ctx.region?.region_code) ?? str(ctx.region?.name);
    const postcode = str(ctx.postcode?.name);
    const category = str(catRaw) ?? 'place';
    const mbId = str(p.mapbox_id) ?? `${lon.toFixed(5)},${lat.toFixed(5)}`;

    out.push({
      id: `mapbox:${mbId}`,
      name,
      displayName,
      lat,
      lon,
      category,
      type: str(p.feature_type) ?? category,
      osmType: 'node',
      osmId: 0,
      importance: 0.6,
      ...(str(brandRaw) ? { brand: str(brandRaw) } : {}),
      ...(street ? { street } : {}),
      ...(house ? { house } : {}),
      ...(suburb ? { suburb } : {}),
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      ...(postcode ? { postcode } : {}),
    });
  }
  return out;
}

async function searchCustom(
  query: string,
  opts: { near?: LatLng; limit: number; signal?: AbortSignal; endpoint: string; apiKey?: string },
): Promise<Place[]> {
  const rawEndpoint = opts.endpoint.trim();
  if (!rawEndpoint) throw new Error('A custom search endpoint URL is required.');
  const problem = validateEndpoint(rawEndpoint);
  if (problem) throw new Error(problem);

  const u = new URL(rawEndpoint);
  u.searchParams.set('q', query);
  u.searchParams.set('limit', String(opts.limit));
  if (isFiniteNear(opts.near)) {
    u.searchParams.set('lat', String(opts.near[1]));
    u.searchParams.set('lon', String(opts.near[0]));
  }
  const key = opts.apiKey?.trim();
  if (key) u.searchParams.set('api_key', key);

  const data = await fetchJson(u.toString(), opts.signal);
  if (Array.isArray(data)) return parseNominatimArray(data);
  if (data && typeof data === 'object' && Array.isArray((data as { features?: unknown }).features)) {
    return parseGeoJsonFeatures(data, 'custom');
  }
  return [];
}

/** Query the configured online geocoding/POI provider. */
export async function searchOnline(
  query: string,
  opts?: {
    near?: LatLng;
    limit?: number;
    signal?: AbortSignal;
    config?: Partial<SearchProviderConfig>;
    bbox?: [number, number, number, number];
  },
): Promise<Place[]> {
  const q = query.trim();
  if (!q) return [];
  const limit = opts?.limit ?? 15;
  const provider: OnlineSearchProvider = opts?.config?.provider ?? 'photon';

  switch (provider) {
    case 'nominatim':
      return searchPlaces(q, { near: opts?.near, limit, signal: opts?.signal });
    case 'here':
      return searchHere(q, {
        near: opts?.near,
        limit,
        signal: opts?.signal,
        apiKey: opts?.config?.apiKey ?? '',
      });
    case 'mapbox':
      return searchMapbox(q, {
        near: opts?.near,
        limit,
        signal: opts?.signal,
        apiKey: opts?.config?.apiKey ?? '',
      });
    case 'custom':
      return searchCustom(q, {
        near: opts?.near,
        limit,
        signal: opts?.signal,
        endpoint: opts?.config?.endpoint ?? '',
        apiKey: opts?.config?.apiKey,
      });
    case 'photon':
    default:
      try {
        return await searchPhoton(q, {
          near: opts?.near,
          limit,
          signal: opts?.signal,
          bbox: opts?.bbox,
        });
      } catch (err) {
        if (isAbortError(err) || opts?.signal?.aborted) throw err;
        return searchPlaces(q, { near: opts?.near, limit, signal: opts?.signal });
      }
  }
}

/** Category search routed through the configured online search provider. */
export async function searchCategoryOnlineWithProvider(
  cat: string,
  center: LatLng,
  opts?: {
    limit?: number;
    radiusKm?: number;
    signal?: AbortSignal;
    config?: Partial<SearchProviderConfig>;
  },
): Promise<Place[]> {
  const needle = cat.trim();
  if (!needle) return [];
  const radiusKm = opts?.radiusKm ?? 15;
  const limit = opts?.limit ?? 12;
  const provider: OnlineSearchProvider = opts?.config?.provider ?? 'photon';

  if (provider === 'nominatim') {
    return searchCategoryOnline(needle, center, radiusKm, opts?.signal);
  }

  const matched = CATEGORIES.find(
    (c) => c.key === needle || c.term === needle || c.label.toLowerCase() === needle.toLowerCase(),
  );
  const term = matched?.term ?? needle.replace(/_/g, ' ');

  if (provider === 'photon') {
    try {
      return await searchPhoton(term, { near: center, limit, signal: opts?.signal });
    } catch (err) {
      if (isAbortError(err) || opts?.signal?.aborted) throw err;
      return searchCategoryOnline(needle, center, radiusKm, opts?.signal);
    }
  }

  return searchOnline(term, {
    near: center,
    limit,
    signal: opts?.signal,
    config: opts?.config,
  });
}
