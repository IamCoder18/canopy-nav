import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  INCIDENT_TTL_MS,
  pruneExpiredIncidents,
  fetchSharedIncidents,
  postSharedIncident,
  type IncidentReport,
} from '../src/nav/incidents';

const SERVER = { url: 'https://packs.example.org/', apiKey: 'canopy_test_key' };

describe('incidents TTL decay & client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses a 45-minute TTL and prunes expired reports', () => {
    expect(INCIDENT_TTL_MS).toBe(45 * 60 * 1000);
    const now = 1_700_000_000_000;
    const reports: IncidentReport[] = [
      { id: 'fresh', kind: 'crash', lat: 51.0, lon: -114.0, createdAt: now - 10 * 60_000 },
      { id: 'exact-edge', kind: 'hazard', lat: 51.1, lon: -114.1, createdAt: now - INCIDENT_TTL_MS },
      { id: 'expired', kind: 'police', lat: 51.2, lon: -114.2, createdAt: now - INCIDENT_TTL_MS - 1 },
      {
        id: 'custom-expiry-alive',
        kind: 'closure',
        lat: 51.3,
        lon: -114.3,
        createdAt: now - 60 * 60_000,
        expiresAt: now + 5_000,
      },
    ];
    expect(pruneExpiredIncidents(reports, now).map((r) => r.id)).toEqual([
      'fresh',
      'custom-expiry-alive',
    ]);
  });

  it('fetches shared incidents with bbox query, X-API-Key header, and prunes expired', async () => {
    const now = Date.now();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        incidents: [
          {
            id: 'inc_1',
            kind: 'hazard',
            lat: 51.04,
            lon: -114.07,
            note: 'Debris on lane 2',
            createdAt: new Date(now - 5 * 60_000).toISOString(),
            expiresAt: new Date(now + 40 * 60_000).toISOString(),
          },
          {
            id: 'inc_old',
            kind: 'crash',
            lat: 51.05,
            lon: -114.08,
            createdAt: new Date(now - 50 * 60_000).toISOString(),
            expiresAt: new Date(now - 5 * 60_000).toISOString(),
          },
        ],
      }),
    });

    const list = await fetchSharedIncidents(SERVER, [-114.2, 50.9, -113.9, 51.2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://packs.example.org/v1/incidents?bbox=-114.2%2C50.9%2C-113.9%2C51.2');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('canopy_test_key');

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'inc_1',
      kind: 'hazard',
      lat: 51.04,
      lon: -114.07,
      note: 'Debris on lane 2',
    });
  });

  it('posts a shared incident to /v1/incidents and normalizes the response', async () => {
    const now = Date.now();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        incidents: [
          {
            id: 'inc_new',
            kind: 'closure',
            lat: 51.05,
            lon: -114.06,
            note: 'Bridge closed',
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + INCIDENT_TTL_MS).toISOString(),
          },
        ],
      }),
    });

    const created = await postSharedIncident(SERVER, {
      kind: 'closure',
      lat: 51.05,
      lon: -114.06,
      note: 'Bridge closed',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://packs.example.org/v1/incidents');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('canopy_test_key');
    expect(JSON.parse(String(init.body))).toEqual({
      kind: 'closure',
      lat: 51.05,
      lon: -114.06,
      note: 'Bridge closed',
    });
    expect(created.id).toBe('inc_new');
    expect(created.kind).toBe('closure');
    expect(created.note).toBe('Bridge closed');
  });

  it('throws on HTTP error responses', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    await expect(fetchSharedIncidents(SERVER, [-1, -1, 1, 1])).rejects.toThrow('HTTP 503');
    await expect(
      postSharedIncident(SERVER, { kind: 'hazard', lat: 0, lon: 0 }),
    ).rejects.toThrow('HTTP 503');
  });

  it('rejects null, empty-string, or non-numeric lat/lon instead of coercing to 0', async () => {
    const now = Date.now();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        incidents: [
          { id: 'null_lat', kind: 'hazard', lat: null, lon: -114.0, createdAt: now },
          { id: 'empty_lon', kind: 'hazard', lat: 51.0, lon: '', createdAt: now },
          { id: 'str_lat', kind: 'hazard', lat: '51.0', lon: -114.0, createdAt: now },
          { id: 'oob_lat', kind: 'hazard', lat: 95, lon: -114.0, createdAt: now },
          { id: 'valid', kind: 'hazard', lat: 0, lon: 0, createdAt: now },
        ],
      }),
    });

    const list = await fetchSharedIncidents(SERVER, [-180, -90, 180, 90]);
    expect(list.map((i) => i.id)).toEqual(['valid']);
  });
});
