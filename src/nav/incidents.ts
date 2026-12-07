/**
 * Shared road incidents client with TTL decay.
 *
 * Calls the configured pack server's `/v1/incidents` endpoint and prunes
 * reports older than `INCIDENT_TTL_MS` (45 minutes) so stale markers decay
 * client-side even when offline or cached.
 */

import { packServerUrl } from '../regions/service';

export type IncidentKind =
  | 'crash'
  | 'hazard'
  | 'speed_trap'
  | 'police'
  | 'closure'
  | 'weather'
  | 'construction'
  | 'other'
  | (string & {});

export interface IncidentReport {
  id: string;
  kind: IncidentKind;
  lat: number;
  lon: number;
  createdAt: number;
  expiresAt?: number;
  note?: string;
}

/** 45-minute default TTL for incident reports. */
export const INCIDENT_TTL_MS = 45 * 60 * 1000;

export interface IncidentServer {
  url: string;
  apiKey: string;
}

function parseTimestamp(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeIncident(raw: unknown): IncidentReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.kind !== 'string') return null;
  if (typeof r.lat !== 'number' || typeof r.lon !== 'number') return null;
  if (!Number.isFinite(r.lat) || !Number.isFinite(r.lon)) return null;
  if (Math.abs(r.lat) > 90 || Math.abs(r.lon) > 180) return null;
  const lat = r.lat;
  const lon = r.lon;
  const createdAt = parseTimestamp(r.createdAt) ?? Date.now();
  const expiresAt = parseTimestamp(r.expiresAt);
  const note = typeof r.note === 'string' && r.note.trim() ? r.note.trim() : undefined;
  return {
    id: r.id,
    kind: r.kind,
    lat,
    lon,
    createdAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

/** Remove incidents whose TTL has expired at `now`. */
export function pruneExpiredIncidents(
  list: readonly IncidentReport[],
  now = Date.now(),
): IncidentReport[] {
  return list.filter((inc) => {
    if (!Number.isFinite(inc.createdAt)) return false;
    const expiry =
      inc.expiresAt !== undefined && Number.isFinite(inc.expiresAt)
        ? inc.expiresAt
        : inc.createdAt + INCIDENT_TTL_MS;
    return expiry > now;
  });
}

function authHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim();
  return trimmed ? { 'X-API-Key': trimmed } : {};
}

/** Fetch shared incidents within `[west, south, east, north]` and prune expired entries. */
export async function fetchSharedIncidents(
  server: IncidentServer,
  bbox: [number, number, number, number],
  signal?: AbortSignal,
): Promise<IncidentReport[]> {
  const base = packServerUrl(server.url).href.replace(/\/$/, '');
  const params = new URLSearchParams({ bbox: bbox.join(',') });
  const res = await fetch(`${base}/v1/incidents?${params}`, {
    headers: authHeaders(server.apiKey),
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch incidents (HTTP ${res.status})`);
  }
  const body = (await res.json()) as unknown;
  const rawList = Array.isArray(body)
    ? body
    : Array.isArray((body as { incidents?: unknown } | null)?.incidents)
      ? ((body as { incidents: unknown[] }).incidents)
      : [];
  const normalized = rawList
    .map(normalizeIncident)
    .filter((item): item is IncidentReport => item !== null);
  return pruneExpiredIncidents(normalized);
}

/** Post a new shared incident report to `/v1/incidents` and return the created report. */
export async function postSharedIncident(
  server: IncidentServer,
  report: {
    kind: IncidentKind;
    lat: number;
    lon: number;
    note?: string;
    id?: string;
    createdAt?: number;
    expiresAt?: number;
  },
  signal?: AbortSignal,
): Promise<IncidentReport> {
  const base = packServerUrl(server.url).href.replace(/\/$/, '');
  const payload = {
    kind: report.kind,
    lat: report.lat,
    lon: report.lon,
    ...(report.note !== undefined ? { note: report.note } : {}),
  };
  const res = await fetch(`${base}/v1/incidents`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(server.apiKey),
    },
    body: JSON.stringify(payload),
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to submit incident (HTTP ${res.status})`);
  }
  const body = (await res.json()) as unknown;
  if (body && typeof body === 'object') {
    const obj = body as { incident?: unknown; incidents?: unknown[] };
    if (obj.incident) {
      const normalized = normalizeIncident(obj.incident);
      if (normalized) return normalized;
    }
    if (Array.isArray(obj.incidents) && obj.incidents.length > 0) {
      const normalized = normalizeIncident(obj.incidents[0]);
      if (normalized) return normalized;
    }
    const direct = normalizeIncident(body);
    if (direct) return direct;
  }
  const createdAt = report.createdAt ?? Date.now();
  return {
    id: report.id ?? `inc_${createdAt}`,
    kind: report.kind,
    lat: report.lat,
    lon: report.lon,
    createdAt,
    ...(report.expiresAt !== undefined ? { expiresAt: report.expiresAt } : {}),
    ...(report.note !== undefined ? { note: report.note } : {}),
  };
}
