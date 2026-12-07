/**
 * Settings persistence and endpoint validation.
 *
 * Two defects motivated this file.
 *
 * **Nothing persisted.** Engine choice, fallback policy, units, API key and
 * custom endpoint were all `useState` with no storage, so 0 of 5 survived a
 * reload. A driver who chose imperial units, or pointed the app at their own
 * Valhalla, silently got different routing than they had configured.
 *
 * **A present-but-broken endpoint read "Ready".** `not a url`, `htp:/broken` and
 * whitespace-only all passed, because readiness asked whether a string existed
 * rather than whether it could be fetched.
 *
 * Run with `npx vitest run test/settings.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  SETTINGS_KEYS, DEFAULT_SELECTION, DEFAULT_UNITS,
  DEFAULT_AVOIDANCES, DEFAULT_AUDIO_MODE, MAX_RECENTS,
  readSelection, writeSelection, readUnits, writeUnits,
  readApiKey, writeApiKey, readEndpoint, writeEndpoint,
  readRecents, pushRecent, clearRecents,
  readAvoidances, writeAvoidances,
  readAudioMode, writeAudioMode, nextAudioMode,
  readOobeDone, writeOobeDone,
  readThemeMode, writeThemeMode, DEFAULT_THEME_MODE,
  readBasemapMode, writeBasemapMode, DEFAULT_BASEMAP_MODE,
  readBluetoothSco, writeBluetoothSco,
  DEFAULT_SEARCH_SETTINGS, readSearchSettings, writeSearchSettings,
  readSavedLists, writeSavedLists, savePlaceToList, removePlaceFromList,
  createSavedList, exportSavedPlacesJson, importSavedPlacesJson,
  validateEndpoint, isEndpointUsable,
  type Store,
} from '../src/settings';
import { engineStatuses } from '../src/nav/engines';

/** In-memory `Storage`, with an optional quota to exercise the failure path. */
function memStore(opts: { quota?: number } = {}): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      let bytes = 0;
      for (const [key, val] of data) bytes += key.length + val.length;
      if (opts.quota !== undefined && bytes + k.length + v.length > opts.quota) {
        const e = new Error('quota');
        e.name = 'QuotaExceededError';
        throw e;
      }
      data.set(k, v);
    },
    removeItem: (k) => { data.delete(k); },
  };
}

const IDS = ['local', 'valhalla', 'valhalla-simplerouting', 'valhalla-custom', 'any-online'];

describe('round-tripping', () => {
  it('keeps the engine choice', () => {
    const s = memStore();
    writeSelection({ engine: 'valhalla-custom', fallback: 'fallback' }, s);
    expect(readSelection(IDS, s)).toEqual({ engine: 'valhalla-custom', fallback: 'fallback' });
  });

  it('keeps strict mode distinct from fallback', () => {
    const s = memStore();
    writeSelection({ engine: 'local', fallback: 'strict' }, s);
    expect(readSelection(IDS, s).fallback).toBe('strict');
  });

  it('keeps the unit system', () => {
    const s = memStore();
    writeUnits('imperial', s);
    expect(readUnits(s)).toBe('imperial');
  });

  it('keeps the API key, trimmed', () => {
    const s = memStore();
    writeApiKey('  sk-abc123\n', s);
    // A pasted key usually carries a newline, and a trailing \n in a header
    // value is a request that fails for no visible reason.
    expect(readApiKey(s)).toBe('sk-abc123');
  });

  it('keeps the custom endpoint', () => {
    const s = memStore();
    writeEndpoint(' http://192.168.1.10:8002 ', s);
    expect(readEndpoint(s)).toBe('http://192.168.1.10:8002');
  });

  it('round-trips every setting at once, which is what a reload does', () => {
    const s = memStore();
    writeSelection({ engine: 'valhalla', fallback: 'strict' }, s);
    writeUnits('imperial', s);
    writeApiKey('sk-xyz', s);
    writeEndpoint('https://valhalla.example.com', s);

    const restored = {
      selection: readSelection(IDS, s),
      units: readUnits(s),
      apiKey: readApiKey(s),
      endpoint: readEndpoint(s),
    };
    expect(restored).toEqual({
      selection: { engine: 'valhalla', fallback: 'strict' },
      units: 'imperial',
      apiKey: 'sk-xyz',
      endpoint: 'https://valhalla.example.com',
    });
  });
});

describe('defaults and hostile input', () => {
  it('falls back to the default when nothing is stored', () => {
    const s = memStore();
    expect(readSelection(IDS, s)).toEqual(DEFAULT_SELECTION);
    expect(readUnits(s)).toBe(DEFAULT_UNITS);
    expect(readApiKey(s)).toBe('');
    expect(readEndpoint(s)).toBe('');
  });

  it('survives a corrupt entry rather than throwing', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.selection, '{not json');
    expect(readSelection(IDS, s)).toEqual(DEFAULT_SELECTION);
  });

  it('survives a JSON value of the wrong shape', () => {
    for (const junk of ['null', '42', '"a string"', '[]', '{}']) {
      const s = memStore();
      s.setItem(SETTINGS_KEYS.selection, junk);
      expect(readSelection(IDS, s)).toEqual(DEFAULT_SELECTION);
    }
  });

  it('discards an engine id that no longer exists', () => {
    // The engine list changed under a saved entry. Selecting an unknown id would
    // leave the settings screen pointing at no row at all.
    const s = memStore();
    writeSelection({ engine: 'retired-engine', fallback: 'fallback' }, s);
    expect(readSelection(IDS, s).engine).toBe(DEFAULT_SELECTION.engine);
  });

  it('validates the two halves independently', () => {
    // A valid engine with a corrupt policy still yields a usable selection.
    const s = memStore();
    s.setItem(SETTINGS_KEYS.selection, JSON.stringify({ engine: 'valhalla', fallback: 42 }));
    expect(readSelection(IDS, s)).toEqual({ engine: 'valhalla', fallback: DEFAULT_SELECTION.fallback });
  });

  it('does not treat a non-string unit as imperial', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.units, 'furlongs');
    expect(readUnits(s)).toBe('metric');
  });

  it('clears a key when the value is emptied, not writes an empty string', () => {
    const s = memStore();
    writeApiKey('sk-abc', s);
    writeApiKey('', s);
    expect(readApiKey(s)).toBe('');
    expect(s.data.has(SETTINGS_KEYS.apiKey)).toBe(false);
  });
});

describe('storage that refuses', () => {
  it('reports a quota failure instead of throwing', () => {
    // Losing a preference must never take an import or a route down with it.
    const s = memStore({ quota: 10 });
    const problem = writeApiKey('sk-a-fairly-long-key-value', s);
    expect(problem).toMatch(/storage|save/i);
  });

  it('reports a hostile store without throwing', () => {
    const hostile: Store = {
      getItem: () => null,
      setItem: () => { throw new Error('nope'); },
      removeItem: () => { throw new Error('nope'); },
    };
    expect(() => writeApiKey('sk-x', hostile)).not.toThrow();
    expect(writeApiKey('sk-x', hostile)).toBeTruthy();
    expect(() => writeSelection({ engine: 'local', fallback: 'fallback' }, hostile)).not.toThrow();
  });

  it('reads as defaults when there is no store at all', () => {
    expect(readUnits(null)).toBe('metric');
    expect(readSelection(IDS, null)).toEqual(DEFAULT_SELECTION);
  });
});

describe('validateEndpoint', () => {
  it('accepts http and https, including a LAN address', () => {
    // A self-hosted valhalla_service on a home LAN is the documented use case
    // and 192.168.x.x has no certificate.
    expect(validateEndpoint('http://192.168.1.10:8002')).toBeNull();
    expect(validateEndpoint('https://valhalla.example.com')).toBeNull();
  });

  it('treats empty as "not configured", not as invalid', () => {
    // Reported separately and more usefully by the readiness logic.
    expect(validateEndpoint('')).toBeNull();
    expect(validateEndpoint('   ')).toBeNull();
  });

  it.each([
    // "not a url" trips the space check before the URL parser, which is the
    // more useful message for what the user actually typed.
    ['not a url', /spaces/],
    ['htp:/broken', /not supported/],
    ['example.com', /not a valid URL/],
    ['ftp://example.com', /not supported/],
    ['file:///etc/passwd', /not supported/],
    ['http://exa mple.com', /spaces/],
  ])('rejects %s', (value, pattern) => {
    const problem = validateEndpoint(value);
    expect(problem, `"${value}" was accepted`).toBeTruthy();
    expect(problem).toMatch(pattern);
  });

  it('distinguishes configured-and-valid from configured-and-broken', () => {
    expect(isEndpointUsable('http://192.168.1.10:8002')).toBe(true);
    expect(isEndpointUsable('not a url')).toBe(false);
    expect(isEndpointUsable('')).toBe(false);
  });
});

describe('readiness agrees with validation', () => {
  /** The custom engine's row. */
  const customRow = (endpoint: string) =>
    engineStatuses({ endpoint }, false).find((s) => s.id === 'valhalla-custom')!;

  it('reports a malformed endpoint as not ready', () => {
    // This is the defect: these used to report "Ready".
    for (const bad of ['not a url', 'htp:/broken', '   ', 'example.com']) {
      expect(customRow(bad).ready, `"${bad}" reported ready`).toBe(false);
    }
  });

  it('gives a reason that points at the address', () => {
    expect(customRow('not a url').reason).toMatch(/endpoint|address/i);
  });

  it('still reports an empty endpoint as "not configured"', () => {
    // Distinct message, because "you have not set one" and "the one you set is
    // broken" need different fixes.
    expect(customRow('').reason).toMatch(/no endpoint configured/i);
  });

  it('reports a well-formed endpoint as ready', () => {
    expect(customRow('http://192.168.1.10:8002').ready).toBe(true);
  });
});

describe('recent searches', () => {
  it('pushes newest first, dedupes by label and proximity, and caps at MAX_RECENTS', () => {
    const s = memStore();
    pushRecent({ pos: [-114.07, 51.05], label: 'Calgary Tower' }, s);
    pushRecent({ pos: [-114.13, 51.08], label: 'University' }, s);
    // Same label (different case) moves to top without duplicating.
    pushRecent({ pos: [-114.07, 51.05], label: 'calgary tower' }, s);
    const list = readRecents(s);
    expect(list.map((r) => r.label)).toEqual(['calgary tower', 'University']);

    // Proximity dedupe (~5 m away with different label) replaces the old entry.
    pushRecent({ pos: [-114.13001, 51.08001], label: 'U of C' }, s);
    expect(readRecents(s).map((r) => r.label)).toEqual(['U of C', 'calgary tower']);

    // Cap at MAX_RECENTS (8).
    for (let i = 0; i < 12; i += 1) {
      pushRecent({ pos: [-114 + i * 0.1, 51 + i * 0.1], label: `Place ${i}` }, s);
    }
    const capped = readRecents(s);
    expect(capped).toHaveLength(MAX_RECENTS);
    expect(capped[0].label).toBe('Place 11');
  });

  it('ignores invalid coordinates or blank labels and clears cleanly', () => {
    const s = memStore();
    pushRecent({ pos: [999, 0], label: 'Nowhere' }, s);
    pushRecent({ pos: [-114.07, 51.05], label: '   ' }, s);
    expect(readRecents(s)).toEqual([]);

    pushRecent({ pos: [-114.07, 51.05], label: 'Home' }, s);
    expect(readRecents(s)).toHaveLength(1);
    clearRecents(s);
    expect(readRecents(s)).toEqual([]);
    expect(s.data.has(SETTINGS_KEYS.recents)).toBe(false);
  });

  it('survives corrupt entries and null store', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.recents, '{bad json');
    expect(readRecents(s)).toEqual([]);
    s.setItem(SETTINGS_KEYS.recents, JSON.stringify([{ pos: 'bad', label: 'x' }, { pos: [-114, 51], label: 'Valid', ts: 1 }]));
    expect(readRecents(s)).toEqual([{ pos: [-114, 51], label: 'Valid', ts: 1 }]);
    expect(readRecents(null)).toEqual([]);
  });
});

describe('route avoidances', () => {
  it('defaults to all false and round-trips booleans', () => {
    const s = memStore();
    expect(readAvoidances(s)).toEqual(DEFAULT_AVOIDANCES);
    writeAvoidances({ avoidTolls: true, avoidHighways: false, avoidFerries: true }, s);
    expect(readAvoidances(s)).toEqual({ avoidTolls: true, avoidHighways: false, avoidFerries: true });
  });

  it('validates fields independently and survives corrupt input', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.avoidances, JSON.stringify({ avoidTolls: true, avoidHighways: 'yes', avoidFerries: 1 }));
    expect(readAvoidances(s)).toEqual({ avoidTolls: true, avoidHighways: false, avoidFerries: false });
    s.setItem(SETTINGS_KEYS.avoidances, 'not json');
    expect(readAvoidances(s)).toEqual(DEFAULT_AVOIDANCES);
    expect(readAvoidances(null)).toEqual(DEFAULT_AVOIDANCES);
  });
});

describe('audio mode', () => {
  it('defaults to on, cycles on -> alerts -> muted -> on, and persists', () => {
    const s = memStore();
    expect(readAudioMode(s)).toBe(DEFAULT_AUDIO_MODE);
    expect(nextAudioMode('on')).toBe('alerts');
    expect(nextAudioMode('alerts')).toBe('muted');
    expect(nextAudioMode('muted')).toBe('on');

    writeAudioMode('alerts', s);
    expect(readAudioMode(s)).toBe('alerts');
    writeAudioMode('muted', s);
    expect(readAudioMode(s)).toBe('muted');
    writeAudioMode('on', s);
    expect(readAudioMode(s)).toBe('on');
  });

  it('falls back to default on unknown values or null store', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.audioMode, 'loud');
    expect(readAudioMode(s)).toBe('on');
    expect(readAudioMode(null)).toBe('on');
  });
});

describe('first-run OOBE persistence', () => {
  it('defaults to false and round-trips true/false under canopy.oobe.done', () => {
    const s = memStore();
    expect(SETTINGS_KEYS.oobeDone).toBe('canopy.oobe.done');
    expect(readOobeDone(s)).toBe(false);

    writeOobeDone(true, s);
    expect(s.data.get('canopy.oobe.done')).toBe('1');
    expect(readOobeDone(s)).toBe(true);

    writeOobeDone(false, s);
    expect(s.data.has('canopy.oobe.done')).toBe(false);
    expect(readOobeDone(s)).toBe(false);
  });

  it('returns false for null store or unexpected values', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.oobeDone, 'nope');
    expect(readOobeDone(s)).toBe(false);
    expect(readOobeDone(null)).toBe(false);
    expect(() => writeOobeDone(true, null)).not.toThrow();
  });

  it('returns true automatically when navigator.webdriver is true', () => {
    const s = memStore();
    const hadNav = 'navigator' in globalThis;
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { ...(origNav ?? {}), webdriver: true },
      configurable: true,
      writable: true,
    });
    try {
      expect(readOobeDone(s)).toBe(true);
      expect(readOobeDone(null)).toBe(true);
    } finally {
      if (hadNav) {
        Object.defineProperty(globalThis, 'navigator', {
          value: origNav,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });
});

describe('theme mode persistence', () => {
  it('defaults to night and round-trips night/day/auto under canopy.theme.mode', () => {
    const s = memStore();
    expect(SETTINGS_KEYS.themeMode).toBe('canopy.theme.mode');
    expect(readThemeMode(s)).toBe(DEFAULT_THEME_MODE);
    expect(readThemeMode(s)).toBe('night');

    writeThemeMode('day', s);
    expect(s.data.get('canopy.theme.mode')).toBe('day');
    expect(readThemeMode(s)).toBe('day');

    writeThemeMode('auto', s);
    expect(readThemeMode(s)).toBe('auto');
  });

  it('falls back to night for invalid values or null store', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.themeMode, 'sepia');
    expect(readThemeMode(s)).toBe('night');
    expect(readThemeMode(null)).toBe('night');
  });
});

describe('basemap mode persistence', () => {
  it('defaults to default and round-trips default/satellite/terrain under canopy.map.basemap', () => {
    const s = memStore();
    expect(SETTINGS_KEYS.basemap).toBe('canopy.map.basemap');
    expect(readBasemapMode(s)).toBe(DEFAULT_BASEMAP_MODE);
    expect(readBasemapMode(s)).toBe('default');

    writeBasemapMode('satellite', s);
    expect(s.data.get('canopy.map.basemap')).toBe('satellite');
    expect(readBasemapMode(s)).toBe('satellite');

    writeBasemapMode('terrain', s);
    expect(readBasemapMode(s)).toBe('terrain');
  });

  it('falls back to default for invalid values or null store', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.basemap, 'topo');
    expect(readBasemapMode(s)).toBe('default');
    expect(readBasemapMode(null)).toBe('default');
  });
});

describe('bluetooth SCO audio persistence', () => {
  it('defaults to false and persists "1" under canopy.audio.bluetooth_sco', () => {
    const s = memStore();
    expect(SETTINGS_KEYS.bluetoothSco).toBe('canopy.audio.bluetooth_sco');
    expect(readBluetoothSco(s)).toBe(false);

    writeBluetoothSco(true, s);
    expect(s.data.get('canopy.audio.bluetooth_sco')).toBe('1');
    expect(readBluetoothSco(s)).toBe(true);

    writeBluetoothSco(false, s);
    expect(s.data.has('canopy.audio.bluetooth_sco')).toBe(false);
    expect(readBluetoothSco(s)).toBe(false);
  });

  it('returns false for unexpected values or null store', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.bluetoothSco, 'yes');
    expect(readBluetoothSco(s)).toBe(false);
    expect(readBluetoothSco(null)).toBe(false);
  });
});

describe('saved place lists persistence', () => {
  it('provides default Favorites and Want to go lists', () => {
    const s = memStore();
    const lists = readSavedLists(s);
    expect(lists.map((l) => ({ id: l.id, name: l.name }))).toEqual([
      { id: 'favorites', name: 'Favorites' },
      { id: 'want-to-go', name: 'Want to go' },
    ]);
    expect(lists[0].places).toEqual([]);
    expect(lists[1].places).toEqual([]);
  });

  it('creates custom lists, saves places (deduping), and removes places', () => {
    const s = memStore();
    let lists = createSavedList('Road Trips', s);
    expect(lists.map((l) => l.name)).toEqual(['Favorites', 'Want to go', 'Road Trips']);

    // Blank or duplicate names are ignored.
    expect(createSavedList('   ', s)).toHaveLength(3);
    expect(createSavedList('road trips', s)).toHaveLength(3);

    const customId = lists[2].id;
    lists = savePlaceToList('favorites', { pos: [-114.07, 51.05], label: 'Calgary Tower' }, s);
    // Saving duplicate place dedupes instead of duplicating.
    lists = savePlaceToList('favorites', { pos: [-114.07001, 51.05001], label: 'calgary tower' }, s);
    expect(lists[0].places).toHaveLength(1);

    lists = savePlaceToList(customId, { pos: [-115.57, 51.18], label: 'Banff' }, s);
    expect(lists[2].places).toHaveLength(1);

    // Invalid coordinates are ignored.
    lists = savePlaceToList('want-to-go', { pos: [999, 0], label: 'Bad' }, s);
    expect(lists[1].places).toHaveLength(0);

    // Remove by place id.
    const placeId = lists[0].places[0].id;
    lists = removePlaceFromList('favorites', placeId, s);
    expect(lists[0].places).toHaveLength(0);
    expect(readSavedLists(s)[2].places[0].label).toBe('Banff');
  });

  it('exports and imports JSON while merging and deduplicating', () => {
    const s1 = memStore();
    savePlaceToList('favorites', { pos: [-114.07, 51.05], label: 'Calgary Tower' }, s1);
    const created = createSavedList('Coffee Spots', s1);
    savePlaceToList(created[2].id, { pos: [-114.08, 51.04], label: 'Phil & Sebastian' }, s1);
    const json = exportSavedPlacesJson(undefined, s1);

    const s2 = memStore();
    savePlaceToList('favorites', { pos: [-114.07, 51.05], label: 'Calgary Tower' }, s2);
    savePlaceToList('want-to-go', { pos: [-113.49, 53.54], label: 'Edmonton' }, s2);

    const res = importSavedPlacesJson(json, s2);
    expect(res.error).toBeUndefined();
    expect(res.added).toBe(1); // Calgary Tower already existed, Phil & Sebastian is new
    expect(res.lists.map((l) => l.name)).toEqual(['Favorites', 'Want to go', 'Coffee Spots']);
    expect(res.lists[0].places).toHaveLength(1);
    expect(res.lists[1].places).toHaveLength(1);
    expect(res.lists[2].places).toHaveLength(1);
  });

  it('handles corrupt saved lists and invalid import JSON gracefully', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.savedLists, '{broken');
    expect(readSavedLists(s).map((l) => l.id)).toEqual(['favorites', 'want-to-go']);

    const badImport = importSavedPlacesJson('not json', s);
    expect(badImport.added).toBe(0);
    expect(badImport.error).toBeTruthy();

    const wrongShape = importSavedPlacesJson('{"foo": 123}', s);
    expect(wrongShape.added).toBe(0);
    expect(wrongShape.error).toBeTruthy();

    writeSavedLists([{ id: 'favorites', name: 'Favorites', places: [] }], s);
    expect(readSavedLists(s).map((l) => l.id)).toEqual(['favorites', 'want-to-go']);
  });

  it('preserves in-memory edits across calls when store is null via currentLists fallback', () => {
    let lists = createSavedList('Road Trips', null);
    expect(lists.map((l) => l.name)).toEqual(['Favorites', 'Want to go', 'Road Trips']);
    const customId = lists[2].id;

    lists = savePlaceToList(customId, { pos: [-115.57, 51.18], label: 'Banff' }, null, lists);
    expect(lists[2].places).toHaveLength(1);
    expect(lists[2].places[0].label).toBe('Banff');

    lists = savePlaceToList('favorites', { pos: [-114.07, 51.05], label: 'Calgary Tower' }, null, lists);
    expect(lists).toHaveLength(3);
    expect(lists[0].places).toHaveLength(1);
    expect(lists[2].places).toHaveLength(1);

    const banffId = lists[2].places[0].id;
    lists = removePlaceFromList(customId, banffId, null, lists);
    expect(lists[2].places).toHaveLength(0);
    expect(lists[0].places).toHaveLength(1);

    let errMsg: string | null = null;
    lists = createSavedList('Camping', null, lists, (msg) => { errMsg = msg; });
    expect(lists.map((l) => l.name)).toEqual(['Favorites', 'Want to go', 'Road Trips', 'Camping']);
    expect(errMsg).toMatch(/save|reset/i);
  });
});

describe('online search settings', () => {
  it('defaults to photon and persists trimmed provider, key, and endpoint', () => {
    const s = memStore();
    expect(readSearchSettings(s)).toEqual(DEFAULT_SEARCH_SETTINGS);
    expect(readSearchSettings(null)).toEqual(DEFAULT_SEARCH_SETTINGS);

    const err = writeSearchSettings({
      provider: 'here',
      apiKey: '  here-key-123\n',
      endpoint: '  https://example.org/search  ',
    }, s);
    expect(err).toBeNull();
    expect(readSearchSettings(s)).toEqual({
      provider: 'here',
      apiKey: 'here-key-123',
      endpoint: 'https://example.org/search',
    });

    writeSearchSettings({ provider: 'photon', apiKey: '  ', endpoint: '' }, s);
    expect(readSearchSettings(s)).toEqual(DEFAULT_SEARCH_SETTINGS);
    expect(s.data.has(SETTINGS_KEYS.searchApiKey)).toBe(false);
    expect(s.data.has(SETTINGS_KEYS.searchEndpoint)).toBe(false);
  });

  it('falls back to photon when stored provider is unknown', () => {
    const s = memStore();
    s.setItem(SETTINGS_KEYS.searchProvider, 'unknown-vendor');
    expect(readSearchSettings(s).provider).toBe('photon');
  });
});
