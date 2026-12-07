/**
 * Pure Open Location Code (Plus Code) decoder.
 *
 * Supports full codes (e.g. `85633Q6G+2H`, `85633Q6G+`, `85633Q6G+2H3`, and
 * `0`-padded full codes like `85630000+`) and short codes with 4 or 6 chars
 * before `+` (e.g. `3Q6G+2H`), recovered relative to a `[lon, lat]` reference.
 */

import type { LatLng } from '../geo';

const CODE_ALPHABET = '23456789CFGHJMPQRVWX';
const ENCODING_BASE = CODE_ALPHABET.length; // 20
const LATITUDE_MAX = 90;
const LONGITUDE_MAX = 180;
const SEPARATOR = '+';
const SEPARATOR_POSITION = 8;
const PADDING_CHAR = '0';
const PAIR_CODE_LENGTH = 10;
const PAIR_RESOLUTIONS = [20, 1, 0.05, 0.0025, 0.000125] as const;
const GRID_COLUMNS = 4;
const GRID_ROWS = 5;
const MAX_DIGIT_COUNT = 15;

export interface PlusCodeResult {
  lat: number;
  lon: number;
  label: string;
}

function normalizeLongitude(lon: number): number {
  let l = lon;
  while (l < -LONGITUDE_MAX) l += 360;
  while (l >= LONGITUDE_MAX) l -= 360;
  return l;
}

function clipLatitude(lat: number): number {
  return Math.min(LATITUDE_MAX, Math.max(-LATITUDE_MAX, lat));
}

function computeLatitudePrecision(codeLength: number): number {
  if (codeLength <= 10) return Math.pow(ENCODING_BASE, Math.floor(codeLength / -2 + 2));
  return Math.pow(ENCODING_BASE, -3) / Math.pow(GRID_ROWS, codeLength - 10);
}

/** Encode `(lat, lon)` to a full OLC string of `codeLength` digits (minimum 8). */
function encodePrefix(lat: number, lon: number, prefixLen: number): string {
  let clippedLat = clipLatitude(lat);
  const normLon = normalizeLongitude(lon);
  if (clippedLat === LATITUDE_MAX) {
    clippedLat -= computeLatitudePrecision(PAIR_CODE_LENGTH);
  }
  // Use integer arithmetic at pair resolution 1/8000 deg (10 digits) to avoid fp drift.
  let latVal = Math.floor((clippedLat + LATITUDE_MAX) * 8000 + 1e-9);
  let lonVal = Math.floor((normLon + LONGITUDE_MAX) * 8000 + 1e-9);
  const pairs: string[] = new Array(PAIR_CODE_LENGTH);
  for (let i = PAIR_CODE_LENGTH / 2 - 1; i >= 0; i--) {
    pairs[i * 2 + 1] = CODE_ALPHABET[lonVal % ENCODING_BASE]!;
    pairs[i * 2] = CODE_ALPHABET[latVal % ENCODING_BASE]!;
    lonVal = Math.floor(lonVal / ENCODING_BASE);
    latVal = Math.floor(latVal / ENCODING_BASE);
  }
  return pairs.slice(0, prefixLen).join('');
}

function decodeFullCode(fullCode: string): { lat: number; lon: number } | null {
  const clean = fullCode.replace(SEPARATOR, '').replace(/0+$/, '').slice(0, MAX_DIGIT_COUNT);
  if (clean.length < 2 || clean.length % 2 === 1 && clean.length < PAIR_CODE_LENGTH) {
    return null;
  }
  let latLo = 0;
  let lonLo = 0;
  let latRes: number = PAIR_RESOLUTIONS[0];
  let lonRes: number = PAIR_RESOLUTIONS[0];

  const pairCount = Math.min(clean.length, PAIR_CODE_LENGTH);
  for (let i = 0; i < pairCount; i += 2) {
    const latDigit = CODE_ALPHABET.indexOf(clean[i]!);
    const lonDigit = CODE_ALPHABET.indexOf(clean[i + 1]!);
    if (latDigit < 0 || lonDigit < 0) return null;
    if (i === 0 && (latDigit >= 9 || lonDigit >= 18)) return null;
    const res = PAIR_RESOLUTIONS[i / 2]!;
    latLo += latDigit * res;
    lonLo += lonDigit * res;
    latRes = res;
    lonRes = res;
  }

  for (let i = PAIR_CODE_LENGTH; i < clean.length; i++) {
    const digit = CODE_ALPHABET.indexOf(clean[i]!);
    if (digit < 0) return null;
    latRes /= GRID_ROWS;
    lonRes /= GRID_COLUMNS;
    latLo += Math.floor(digit / GRID_COLUMNS) * latRes;
    lonLo += (digit % GRID_COLUMNS) * lonRes;
  }

  if (latLo >= 180 || lonLo >= 360) return null;
  const lat = Math.min(LATITUDE_MAX, latLo - LATITUDE_MAX + latRes / 2);
  const lon = Math.min(LONGITUDE_MAX, lonLo - LONGITUDE_MAX + lonRes / 2);
  return { lat, lon };
}

function isAlphabetString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (CODE_ALPHABET.indexOf(s[i]!) < 0) return false;
  }
  return true;
}

/**
 * Decode a full or short Open Location Code (Plus Code).
 *
 * Short codes (`4–7` chars before `+`, e.g. `3Q6G+2H`) require `ref` (`[lon, lat]`)
 * to recover the omitted prefix relative to the reference location.
 */
export function decodePlusCode(input: string, ref?: LatLng): PlusCodeResult | null {
  const raw = input.trim().toUpperCase();
  if (!raw) return null;

  const plusIdx = raw.indexOf(SEPARATOR);
  if (plusIdx <= 0 || raw.indexOf(SEPARATOR, plusIdx + 1) !== -1) return null;

  const before = raw.slice(0, plusIdx);
  const after = raw.slice(plusIdx + 1);
  if (after.length === 1) return null;

  // Full code: 8 characters before `+`.
  if (before.length === SEPARATOR_POSITION) {
    const padIdx = before.indexOf(PADDING_CHAR);
    if (padIdx !== -1) {
      if (after.length !== 0 || padIdx === 0 || padIdx % 2 !== 0) return null;
      if (!isAlphabetString(before.slice(0, padIdx))) return null;
      for (let i = padIdx; i < before.length; i++) {
        if (before[i] !== PADDING_CHAR) return null;
      }
    } else {
      if (!isAlphabetString(before) || !isAlphabetString(after)) return null;
    }
    const decoded = decodeFullCode(raw);
    if (!decoded) return null;
    return { lat: decoded.lat, lon: decoded.lon, label: raw };
  }

  // Short code: 4–7 chars before `+` (even length required by OLC lat/lon pairs).
  if (before.length < 4 || before.length > 7 || before.length % 2 !== 0) return null;
  if (!isAlphabetString(before) || !isAlphabetString(after)) return null;
  if (!ref || !Number.isFinite(ref[0]) || !Number.isFinite(ref[1])) return null;
  const refLon = ref[0];
  const refLat = ref[1];
  if (Math.abs(refLat) > LATITUDE_MAX || Math.abs(refLon) > LONGITUDE_MAX) return null;

  const paddingLen = SEPARATOR_POSITION - before.length;
  const resolution = Math.pow(ENCODING_BASE, 2 - paddingLen / 2);
  const halfRes = resolution / 2;

  const prefix = encodePrefix(refLat, refLon, paddingLen);
  const candidate = decodeFullCode(prefix + raw);
  if (!candidate) return null;

  let lat = candidate.lat;
  let lon = candidate.lon;
  if (refLat + halfRes < lat && lat - resolution >= -LATITUDE_MAX) lat -= resolution;
  else if (refLat - halfRes > lat && lat + resolution <= LATITUDE_MAX) lat += resolution;

  if (refLon + halfRes < lon) lon -= resolution;
  else if (refLon - halfRes > lon) lon += resolution;

  const fullCode = encodePrefix(lat, lon, paddingLen) + raw;
  const finalCoords = decodeFullCode(fullCode);
  if (!finalCoords) return null;
  return { lat: finalCoords.lat, lon: finalCoords.lon, label: fullCode };
}
