import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchCategoryOnlineWithProvider, searchOnline } from '../src/nav/searchProviders';

const CALGARY: [number, number] = [-114.0719, 51.0447];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('online search providers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('parses Photon GeoJSON features including address fields and bbox extent', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-114.0345, 50.9829] },
            properties: {
              osm_type: 'W',
              osm_id: 177854505,
              name: 'Walmart Supercentre',
              housenumber: '7979',
              street: '11 Street SE',
              district: 'Deerfoot Meadows',
              city: 'Calgary',
              state: 'Alberta',
              postcode: 'T2H 0B8',
              country: 'Canada',
              osm_key: 'shop',
              osm_value: 'supermarket',
              extent: [-114.036, 50.984, -114.033, 50.981],
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await searchOnline('Walmart', { near: CALGARY, limit: 10 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://photon.komoot.io/api');
    expect(calledUrl.searchParams.get('q')).toBe('Walmart');
    expect(calledUrl.searchParams.get('lat')).toBe(String(CALGARY[1]));
    expect(calledUrl.searchParams.get('lon')).toBe(String(CALGARY[0]));

    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      id: 'way/177854505',
      osmType: 'way',
      osmId: 177854505,
      name: 'Walmart Supercentre',
      house: '7979',
      street: '11 Street SE',
      suburb: 'Deerfoot Meadows',
      city: 'Calgary',
      state: 'Alberta',
      postcode: 'T2H 0B8',
      category: 'shop',
      type: 'supermarket',
      bbox: [-114.036, 50.981, -114.033, 50.984],
    });
    expect(res[0].displayName).toContain('7979 11 Street SE');
    expect(res[0].displayName).toContain('Calgary');
  });

  it('falls back to Nominatim when Photon fails, but never on AbortError', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://photon.komoot.io')) {
        return jsonResponse({ error: 'unavailable' }, 503);
      }
      return jsonResponse([
        {
          place_id: 1,
          osm_type: 'node',
          osm_id: 5600842273,
          lat: '51.0478',
          lon: '-114.0825',
          name: 'Chandigarh Curry House',
          display_name: 'Chandigarh Curry House, 915 6 Ave SW, Calgary, AB',
          category: 'amenity',
          type: 'restaurant',
        },
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await searchOnline('Chandigarh Curry House', { near: CALGARY });
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('node/5600842273');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('nominatim.openstreetmap.org'))).toBe(true);

    // Abort must propagate without falling back to Nominatim.
    const ac = new AbortController();
    const abortMock = vi.fn(async () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });
    vi.stubGlobal('fetch', abortMock);
    ac.abort();
    await expect(searchOnline('Walmart', { near: CALGARY, signal: ac.signal })).rejects.toThrow();
    expect(abortMock).not.toHaveBeenCalled();

    const runtimeAbort = new AbortController();
    const runtimeMock = vi.fn(async () => {
      runtimeAbort.abort();
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });
    vi.stubGlobal('fetch', runtimeMock);
    await expect(searchOnline('Walmart', { near: CALGARY, signal: runtimeAbort.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(runtimeMock).toHaveBeenCalledTimes(1);
  });

  it('supports HERE Discover and Geocode endpoints and enforces API key presence', async () => {
    await expect(
      searchOnline('Chandigarh Curry House', { config: { provider: 'here', apiKey: '' } }),
    ).rejects.toThrow(/HERE API key/i);

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        items: [
          {
            id: 'here-p-1',
            title: 'Chandigarh Curry House',
            resultType: 'place',
            position: { lat: 51.0478, lng: -114.0825 },
            address: {
              label: 'Chandigarh Curry House, 915 6 Ave SW, Calgary, AB T2P 0V6, Canada',
              houseNumber: '915',
              street: '6 Ave SW',
              district: 'Downtown West End',
              city: 'Calgary',
              state: 'Alberta',
              postalCode: 'T2P 0V6',
            },
            categories: [{ name: 'Indian Restaurant' }],
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const withNear = await searchOnline('Chandigarh Curry House', {
      near: CALGARY,
      config: { provider: 'here', apiKey: 'here-secret' },
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain('discover.search.hereapi.com/v1/discover');
    expect(String(fetchMock.mock.calls[0][0])).toContain(`at=${CALGARY[1]}%2C${CALGARY[0]}`);
    expect(withNear[0]).toMatchObject({
      id: 'here:here-p-1',
      name: 'Chandigarh Curry House',
      house: '915',
      street: '6 Ave SW',
      city: 'Calgary',
      postcode: 'T2P 0V6',
    });

    await searchOnline('Chandigarh Curry House', {
      config: { provider: 'here', apiKey: 'here-secret' },
    });
    expect(String(fetchMock.mock.calls[1][0])).toContain('geocode.search.hereapi.com/v1/geocode');
  });

  it('supports Mapbox Search Box forward API and enforces token presence', async () => {
    await expect(
      searchOnline('Walmart', { config: { provider: 'mapbox', apiKey: '' } }),
    ).rejects.toThrow(/Mapbox access token/i);

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            geometry: { type: 'Point', coordinates: [-114.0345, 50.9829] },
            properties: {
              mapbox_id: 'mbx-1',
              name: 'Walmart Supercentre',
              full_address: '7979 11 St SE, Calgary, AB T2H 0B8, Canada',
              brand: ['Walmart'],
              poi_category: ['supermarket'],
              feature_type: 'poi',
              context: {
                address: { address_number: '7979', street_name: '11 St SE' },
                street: { name: '11 St SE' },
                place: { name: 'Calgary' },
                region: { region_code: 'AB', name: 'Alberta' },
                postcode: { name: 'T2H 0B8' },
              },
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const hits = await searchOnline('Walmart', {
      near: CALGARY,
      config: { provider: 'mapbox', apiKey: 'pk.test123' },
    });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.hostname).toBe('api.mapbox.com');
    expect(url.searchParams.get('proximity')).toBe(`${CALGARY[0]},${CALGARY[1]}`);
    expect(hits[0]).toMatchObject({
      id: 'mapbox:mbx-1',
      name: 'Walmart Supercentre',
      brand: 'Walmart',
      house: '7979',
      street: '11 St SE',
      city: 'Calgary',
      state: 'AB',
      postcode: 'T2H 0B8',
    });
  });

  it('validates custom search endpoints and auto-detects JSON or GeoJSON responses', async () => {
    await expect(
      searchOnline('coffee', { config: { provider: 'custom', endpoint: '' } }),
    ).rejects.toThrow(/custom search endpoint/i);
    await expect(
      searchOnline('coffee', { config: { provider: 'custom', endpoint: 'ftp://bad.example.com' } }),
    ).rejects.toThrow(/not supported/i);

    const peliasFetch = vi.fn(async () =>
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          {
            geometry: { type: 'Point', coordinates: [-114.08, 51.04] },
            properties: {
              gid: 'pelias:venue:1',
              name: 'Phil & Sebastian',
              label: 'Phil & Sebastian, Calgary, AB',
              housenumber: '618',
              street: '8 Ave SE',
              locality: 'Calgary',
              region: 'Alberta',
              postalcode: 'T2G 0M6',
              layer: 'venue',
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', peliasFetch);
    const geojsonRes = await searchOnline('coffee', {
      near: CALGARY,
      config: { provider: 'custom', endpoint: 'https://pelias.example.org/v1/search', apiKey: 'k1' },
    });
    expect(String(peliasFetch.mock.calls[0][0])).toContain('api_key=k1');
    expect(geojsonRes[0]).toMatchObject({
      id: 'pelias:venue:1',
      name: 'Phil & Sebastian',
      house: '618',
      street: '8 Ave SE',
      postcode: 'T2G 0M6',
    });

    const nomFetch = vi.fn(async () =>
      jsonResponse([
        {
          place_id: 9,
          osm_type: 'way',
          osm_id: 42,
          lat: '51.04',
          lon: '-114.08',
          name: 'Custom Cafe',
          display_name: 'Custom Cafe, Calgary',
        },
      ]),
    );
    vi.stubGlobal('fetch', nomFetch);
    const arrRes = await searchOnline('coffee', {
      near: CALGARY,
      config: { provider: 'custom', endpoint: 'https://nom.example.org/search' },
    });
    expect(arrRes[0].id).toBe('way/42');
  });

  it('routes category browse through the configured provider with Photon fallback', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://photon.komoot.io')) {
        throw new Error('network error');
      }
      return jsonResponse([
        {
          place_id: 2,
          osm_type: 'node',
          osm_id: 200,
          lat: '51.045',
          lon: '-114.072',
          name: 'Espresso Bar',
          display_name: 'Espresso Bar, Calgary, AB',
          category: 'amenity',
          type: 'cafe',
        },
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const catRes = await searchCategoryOnlineWithProvider('cafe', CALGARY, {
      config: { provider: 'photon' },
    });
    expect(catRes).toHaveLength(1);
    expect(catRes[0].name).toBe('Espresso Bar');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('nominatim.openstreetmap.org'))).toBe(true);
  });
});
