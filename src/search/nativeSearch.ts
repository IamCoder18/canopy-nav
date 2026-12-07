/**
 * Native Capacitor bridge to `PackSearchPlugin` (`search.sqlite` FTS4 + spatial grid).
 * On web or when the native plugin is unavailable, every call resolves cleanly to
 * `null` / `false` so the caller uses the Web Worker search path instead.
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import type { LatLng } from '../geo';
import type { GazEntry } from './gaz';
import type { OfflineReverseResult } from './reverse';
import { searchContext } from './types';

export interface PackSearchPlugin {
  openIndex(o: { id: string }): Promise<{ ok: boolean; entries: number }>;
  closeIndex(o: { id: string }): Promise<{ ok: boolean }>;
  searchCandidates(o: {
    id: string;
    tokens: string[];
    requiredTokens: string[];
    lat: number;
    lon: number;
    limit: number;
  }): Promise<{ entries: GazEntry[] }>;
  browseCategory(o: {
    id: string;
    cats: string[];
    lat: number;
    lon: number;
    limit: number;
  }): Promise<{ entries: GazEntry[] }>;
  reverseGeocode(o: {
    id: string;
    lat: number;
    lon: number;
    maxDistM: number;
  }): Promise<{ result: { entry: GazEntry; distM: number } | null }>;
  topCategories(o: {
    id: string;
    limit: number;
  }): Promise<{ categories: { cat: string; count: number }[] }>;
  suggestName(o: {
    id: string;
    tokens: string[];
    query: string;
    lat?: number;
    lon?: number;
  }): Promise<{ name: string | null }>;
}

const nativeSearchPlugin = registerPlugin<PackSearchPlugin>('PackSearch');
const isNative = () => Capacitor.isNativePlatform();

export async function openNativeSearchIndex(id: string): Promise<{ ok: boolean; entries: number } | null> {
  if (!isNative() || typeof nativeSearchPlugin?.openIndex !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.openIndex({ id });
    return res?.ok ? res : null;
  } catch {
    return null;
  }
}

export async function closeNativeSearchIndex(id: string): Promise<void> {
  if (!isNative() || typeof nativeSearchPlugin?.closeIndex !== 'function') return;
  try {
    await nativeSearchPlugin.closeIndex({ id });
  } catch {
    // Best-effort cleanup.
  }
}

export async function nativeSearchCandidates(
  id: string,
  tokens: string[],
  requiredTokens: string[],
  near: LatLng,
  limit = 24,
): Promise<GazEntry[] | null> {
  if (!isNative() || typeof nativeSearchPlugin?.searchCandidates !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.searchCandidates({
      id,
      tokens,
      requiredTokens,
      lon: near[0],
      lat: near[1],
      limit,
    });
    return Array.isArray(res?.entries) ? res.entries : [];
  } catch {
    return null;
  }
}

export async function nativeBrowseCategory(
  id: string,
  cats: string[],
  near: LatLng,
  limit = 25,
): Promise<GazEntry[] | null> {
  if (!isNative() || typeof nativeSearchPlugin?.browseCategory !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.browseCategory({
      id,
      cats,
      lon: near[0],
      lat: near[1],
      limit,
    });
    return Array.isArray(res?.entries) ? res.entries : [];
  } catch {
    return null;
  }
}

export async function nativeReverseGeocode(
  id: string,
  pos: LatLng,
  maxDistM = 1500,
): Promise<OfflineReverseResult | null> {
  if (!isNative() || typeof nativeSearchPlugin?.reverseGeocode !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.reverseGeocode({
      id,
      lon: pos[0],
      lat: pos[1],
      maxDistM,
    });
    const hit = res?.result;
    if (!hit?.entry) return null;
    const e = hit.entry;
    const parts: string[] = [];
    for (const raw of [e.street, e.city, e.state]) {
      const s = raw?.trim();
      if (s && !parts.includes(s)) parts.push(s);
    }
    const detail = parts.length > 0 ? parts.join(', ') : searchContext(e);
    return {
      label: e.name,
      ...(detail ? { detail } : {}),
      ...(e.cat ? { category: e.cat } : {}),
      distM: hit.distM,
    };
  } catch {
    return null;
  }
}

export async function nativeTopCategories(
  id: string,
  limit = 16,
): Promise<{ cat: string; count: number }[] | null> {
  if (!isNative() || typeof nativeSearchPlugin?.topCategories !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.topCategories({ id, limit });
    return Array.isArray(res?.categories) ? res.categories : [];
  } catch {
    return null;
  }
}

export async function nativeSuggestName(
  id: string,
  tokens: string[],
  query: string,
  near?: LatLng,
): Promise<string | null> {
  if (!isNative() || typeof nativeSearchPlugin?.suggestName !== 'function') return null;
  try {
    const res = await nativeSearchPlugin.suggestName({
      id,
      tokens,
      query,
      ...(near ? { lon: near[0], lat: near[1] } : {}),
    });
    return typeof res?.name === 'string' && res.name ? res.name : null;
  } catch {
    return null;
  }
}
