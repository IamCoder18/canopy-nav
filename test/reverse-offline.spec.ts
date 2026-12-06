import { describe, it, expect } from 'vitest';
import { reverseGeocodeOffline } from '../src/search/reverse';
import type { GazEntry } from '../src/search/gaz';

const base: GazEntry = {
  name: 'Blue Yonder Cafe',
  lat: 51.045,
  lon: -114.07,
  cat: 'cafe',
  rank: 40,
  street: '8 Ave SW',
  city: 'Calgary',
  state: 'Alberta',
};

describe('reverseGeocodeOffline', () => {
  it('returns null for an empty gazetteer', () => {
    expect(reverseGeocodeOffline([-114.07, 51.045], [])).toBeNull();
  });

  it('returns null when all entries are beyond maxDistM', () => {
    // ~11 km north of base
    expect(reverseGeocodeOffline([-114.07, 51.145], [base], 1500)).toBeNull();
    // ~200 m away with a tight 100 m cap
    expect(reverseGeocodeOffline([-114.07, 51.0468], [base], 100)).toBeNull();
  });

  it('finds the nearest match within maxDistM and reports accurate distM', () => {
    const far: GazEntry = {
      name: 'Far Park',
      lat: 51.05,
      lon: -114.07,
      cat: 'park',
      rank: 80,
      city: 'Calgary',
    };
    const near: GazEntry = {
      name: 'Corner Bakery',
      lat: 51.0452,
      lon: -114.07,
      cat: 'bakery',
      rank: 20,
      street: '1 St SW',
      city: 'Calgary',
    };

    const res = reverseGeocodeOffline([-114.07, 51.0451], [far, near]);
    expect(res).not.toBeNull();
    expect(res!.label).toBe('Corner Bakery');
    expect(res!.category).toBe('bakery');
    expect(res!.detail).toBe('1 St SW, Calgary');
    expect(res!.distM).toBeGreaterThan(0);
    expect(res!.distM).toBeLessThan(20);
  });

  it('uses higher rank as a slight tie-break for co-located entries', () => {
    const lowRank: GazEntry = {
      name: 'Small Bench',
      lat: 51.045,
      lon: -114.07,
      cat: 'bench',
      rank: 5,
    };
    const highRank: GazEntry = {
      name: 'Central Library',
      lat: 51.045,
      lon: -114.07,
      cat: 'library',
      rank: 90,
      street: '3 St SE',
      city: 'Calgary',
    };

    const res = reverseGeocodeOffline([-114.07, 51.045], [lowRank, highRank]);
    expect(res).not.toBeNull();
    expect(res!.label).toBe('Central Library');
    expect(res!.distM).toBe(0);
  });

  it('formats detail from street, city, and state and omits detail when absent', () => {
    const full = reverseGeocodeOffline([-114.07, 51.045], [base]);
    expect(full?.detail).toBe('8 Ave SW, Calgary, Alberta');

    const cityOnly: GazEntry = { name: 'Bow River', lat: 51.045, lon: -114.07, cat: 'water', rank: 50, city: 'Calgary' };
    expect(reverseGeocodeOffline([-114.07, 51.045], [cityOnly])?.detail).toBe('Calgary');

    const deduped: GazEntry = { name: 'Downtown', lat: 51.045, lon: -114.07, cat: 'suburb', rank: 50, city: 'Calgary', state: 'Calgary' };
    expect(reverseGeocodeOffline([-114.07, 51.045], [deduped])?.detail).toBe('Calgary');

    const minimal: GazEntry = { name: 'Unnamed Trail', lat: 51.045, lon: -114.07, cat: 'path', rank: 10 };
    const minRes = reverseGeocodeOffline([-114.07, 51.045], [minimal]);
    expect(minRes).toEqual({ label: 'Unnamed Trail', category: 'path', distM: 0 });
    expect('detail' in minRes!).toBe(false);
  });

  it('returns null for non-finite coordinates', () => {
    expect(reverseGeocodeOffline([Number.NaN, 51.045], [base])).toBeNull();
    expect(reverseGeocodeOffline([-114.07, Number.NaN], [base])).toBeNull();
    expect(reverseGeocodeOffline([Number.POSITIVE_INFINITY, 51.045], [base])).toBeNull();
    expect(reverseGeocodeOffline([-114.07, Number.NEGATIVE_INFINITY], [base])).toBeNull();
  });

  it('uses clamped rank consistently when breaking ties', () => {
    const nanRank: GazEntry = { name: 'NaN Rank', lat: 51.045, lon: -114.07, cat: 'poi', rank: Number.NaN };
    const negRank: GazEntry = { name: 'Neg Rank', lat: 51.045, lon: -114.07, cat: 'poi', rank: -50 };
    const zeroRank: GazEntry = { name: 'Zero Rank', lat: 51.045, lon: -114.07, cat: 'poi', rank: 0 };
    // Clamped ranks are all 0, so the first entry wins without NaN/negative comparison quirks
    expect(reverseGeocodeOffline([-114.07, 51.045], [nanRank, zeroRank])?.label).toBe('NaN Rank');
    expect(reverseGeocodeOffline([-114.07, 51.045], [negRank, zeroRank])?.label).toBe('Neg Rank');

    const cappedHigh: GazEntry = { name: 'Capped High', lat: 51.045, lon: -114.07, cat: 'poi', rank: 500 };
    const hundred: GazEntry = { name: 'Hundred', lat: 51.045, lon: -114.07, cat: 'poi', rank: 100 };
    expect(reverseGeocodeOffline([-114.07, 51.045], [hundred, cappedHigh])?.label).toBe('Hundred');
  });
});
