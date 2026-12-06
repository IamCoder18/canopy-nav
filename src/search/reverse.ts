/**
 * Offline spatial reverse geocoder over a loaded gazetteer.
 *
 * Finds the nearest `GazEntry` within `maxDistM` metres of a `[lon, lat]`
 * position, preferring closer entries with a small tie-break for higher `rank`.
 */

import type { LatLng } from '../geo';
import { haversineM } from '../geo';
import type { GazEntry } from './gaz';

export interface OfflineReverseResult {
  label: string;
  detail?: string;
  category?: string;
  distM: number;
}

/** Format contextual detail from `street`, `city`, and `state` if present. */
function formatDetail(e: GazEntry): string | undefined {
  const parts: string[] = [];
  for (const raw of [e.street, e.city, e.state]) {
    const s = raw?.trim();
    if (s && !parts.includes(s)) parts.push(s);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/**
 * Reverse-geocode `pos` (`[lon, lat]`) against an offline gazetteer array.
 * Returns the nearest entry within `maxDistM` metres, or `null` if none match.
 */
export function reverseGeocodeOffline(
  pos: LatLng,
  gaz: readonly GazEntry[],
  maxDistM = 1500,
): OfflineReverseResult | null {
  if (!gaz.length || !Number.isFinite(maxDistM) || maxDistM < 0) return null;

  const [lon, lat] = pos;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const dLatDeg = maxDistM / 110_000;
  const cosLat = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const checkLon = Math.abs(lon) < 175;
  const dLonDeg = maxDistM / (110_000 * cosLat);

  let best: { entry: GazEntry; dist: number; score: number; rank: number } | null = null;

  for (let i = 0; i < gaz.length; i++) {
    const e = gaz[i];
    if (Math.abs(e.lat - lat) > dLatDeg) continue;
    if (checkLon && Math.abs(e.lon - lon) > dLonDeg) continue;

    const dist = haversineM(lon, lat, e.lon, e.lat);
    if (dist > maxDistM) continue;

    // Slight tie-break for higher rank (up to 20 m equivalent advantage at rank 100)
    // so co-located or near-identical distance entries prefer the more prominent place.
    const rank = Number.isFinite(e.rank) ? Math.max(0, Math.min(100, e.rank)) : 0;
    const score = dist - rank * 0.2;

    if (
      !best ||
      score < best.score ||
      (score === best.score && (dist < best.dist || (dist === best.dist && rank > best.rank)))
    ) {
      best = { entry: e, dist, score, rank };
    }
  }

  if (!best) return null;

  const out: OfflineReverseResult = {
    label: best.entry.name,
    distM: best.dist,
  };
  const detail = formatDetail(best.entry);
  if (detail) out.detail = detail;
  if (best.entry.cat) out.category = best.entry.cat;
  return out;
}
