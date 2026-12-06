import type { LatLng } from '../geo';

export interface ParsedGeoUri {
  /** Decoded coordinate as GeoJSON `[lon, lat]`. */
  pos?: LatLng;
  /** Optional pin label from `q=lat,lon(Label)`. */
  label?: string;
  /** Optional free-text search query from `q=Place+Name`. */
  query?: string;
}

const COORD_PAIR_RE =
  /^([+-]?(?:\d+\.?\d*|\.\d+))\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*,\s*[+-]?(?:\d+\.?\d*|\.\d+))?$/;

const QUERY_COORD_RE =
  /^([+-]?(?:\d+\.?\d*|\.\d+))\s*,\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*\((.*)\))?$/;

function isValidLatLng(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/**
 * Parse an RFC 5870 / Android `geo:` intent URI into coordinates, label, and/or
 * search query.
 *
 * Supported forms include:
 * - `geo:51.0447,-114.0719`
 * - `geo:51.0447,-114.0719?z=15`
 * - `geo:51.0447,-114.0719?q=51.0447,-114.0719(Calgary+Tower)`
 * - `geo:0,0?q=Calgary+Tower`
 * - `geo:0,0?q=51.0447,-114.0719`
 *
 * Returns `null` for non-`geo:` strings or out-of-bounds / malformed coordinates.
 */
export function parseGeoUri(uri: string): ParsedGeoUri | null {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!/^geo:/i.test(trimmed)) return null;

  const rawRest = trimmed.slice(4);
  const hashIdx = rawRest.indexOf('#');
  const rest = hashIdx >= 0 ? rawRest.slice(0, hashIdx) : rawRest;

  const qIdx = rest.indexOf('?');
  const pathRaw = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const queryRaw = qIdx >= 0 ? rest.slice(qIdx + 1) : '';

  // Strip optional RFC 5870 `;param=val` URI parameters (e.g. `;u=35;crs=wgs84`).
  const semiIdx = pathRaw.indexOf(';');
  const coordStr = (semiIdx >= 0 ? pathRaw.slice(0, semiIdx) : pathRaw).trim();

  let pathPos: LatLng | undefined;
  let isZeroPlaceholder = false;
  if (coordStr.length > 0) {
    const pathMatch = COORD_PAIR_RE.exec(coordStr);
    if (!pathMatch) return null;

    const pathLat = Number(pathMatch[1]);
    const pathLon = Number(pathMatch[2]);
    if (!isValidLatLng(pathLat, pathLon)) return null;

    isZeroPlaceholder = pathLat === 0 && pathLon === 0;
    pathPos = [pathLon, pathLat];
  }

  const params = new URLSearchParams(queryRaw);
  const qParam = params.get('q');

  if (qParam !== null) {
    const qTrim = qParam.trim();
    const qCoordMatch = QUERY_COORD_RE.exec(qTrim);
    if (qCoordMatch) {
      const qLat = Number(qCoordMatch[1]);
      const qLon = Number(qCoordMatch[2]);
      if (!isValidLatLng(qLat, qLon)) return null;
      const result: ParsedGeoUri = { pos: [qLon, qLat] };
      const label = qCoordMatch[3]?.trim();
      if (label) result.label = label;
      return result;
    }

    if (qTrim.length > 0) {
      const result: ParsedGeoUri = { query: qTrim };
      if (pathPos && !isZeroPlaceholder) result.pos = pathPos;
      return result;
    }

    if (!pathPos || isZeroPlaceholder) return null;
    return { pos: pathPos };
  }

  if (!pathPos) return null;
  return { pos: pathPos };
}
