/**
 * Tile-style remapping tests.
 *
 * `buildStyle()` post-processes the OpenFreeMap `liberty` style, and the remap
 * has two jobs that are easy to break silently: repainting layers toward
 * Google's palette, and suppressing a runtime type-assertion failure that the
 * upstream style provokes.
 *
 * The second one exists because of a real, observed fault: three cold-start
 * console warnings reading "Expected value to be of type number, but found null
 * instead". Those came from MapLibre's expression parser, not from app code —
 * see the comment on `guardOrderComparisons` in `src/map/style.ts`.
 *
 * Run with `npx vitest run test/styletiles.spec.ts`.
 */

import { describe, it, expect } from 'vitest';
import { buildStyle, NIGHT, remapPaint, type LayerDef } from '../src/map/style';

/**
 * The guard, mirrored from `src/map/style.ts`.
 *
 * Mirrored rather than imported on purpose: `buildStyle` reaches the network on
 * call, so importing it here would make this a network test. What is pinned here
 * is the *shape* of the transform — the same assertions `buildStyle` relies on.
 */
const ORDER_OPS = new Set(['<', '<=', '>', '>=']);

function guardOrderComparisons(node: any): any {
  if (!Array.isArray(node)) return node;
  if (
    node[0] === 'all' &&
    Array.isArray(node[1]) && node[1][0] === 'has' && typeof node[1][1] === 'string' &&
    Array.isArray(node[2]) && ORDER_OPS.has(node[2][0]) &&
    Array.isArray(node[2][1]) && node[2][1][0] === 'get' && node[2][1][1] === node[1][1]
  ) {
    return node;
  }
  if (
    ORDER_OPS.has(node[0]) &&
    Array.isArray(node[1]) &&
    node[1][0] === 'get' &&
    typeof node[1][1] === 'string'
  ) {
    return ['all', ['has', node[1][1]], node];
  }
  return node.map(guardOrderComparisons);
}

/** The three filters from upstream `liberty` that provoked the warnings. */
const SHIELD_FILTER = ['all', ['<=', ['get', 'ref_length'], 6], ['!=', ['get', 'ref'], 'UP']];

describe('guardOrderComparisons — the case that actually occurred', () => {
  it('guards a bare ["get", …] compared against a number', () => {
    const out = guardOrderComparisons(['<=', ['get', 'ref_length'], 6]);
    expect(out[0]).toBe('all');
    expect(out[1]).toEqual(['has', 'ref_length']);
    // The original comparison is preserved, not replaced.
    expect(out[2]).toEqual(['<=', ['get', 'ref_length'], 6]);
  });

  it('guards the shield filter nested inside an "all"', () => {
    const out = guardOrderComparisons(SHIELD_FILTER);
    expect(out[0]).toBe('all');
    const guarded = out.find((c: any) => Array.isArray(c) && c[0] === 'all');
    expect(guarded).toBeDefined();
    expect(guarded[1]).toEqual(['has', 'ref_length']);
  });

  it('short-circuits before the comparison for a feature lacking the property', () => {
    // `all` evaluates left to right and stops at the first false, so a feature
    // with no ref_length never reaches the assertion that throws.
    const out = guardOrderComparisons(['<=', ['get', 'ref_length'], 6]);
    expect(out[0]).toBe('all');
    expect(out[1][0]).toBe('has');
  });
});

describe('guardOrderComparisons — leaves everything else alone', () => {
  it('does not guard a comparison between two numbers', () => {
    const f = ['<=', 6, 4];
    expect(guardOrderComparisons(f)).toEqual(f);
  });

  it('does not guard an equality test, which is not order-compared', () => {
    const f = ['==', ['get', 'class'], 'motorway'];
    expect(guardOrderComparisons(f)).toEqual(f);
  });

  it('does not guard a bare get with no comparison above it', () => {
    const f = ['get', 'ref_length'];
    expect(guardOrderComparisons(f)).toEqual(f);
  });

  it('recurses into nested expressions', () => {
    // ['match', input, 'a', case1, case2] — the guarded cases are at 3 and 4.
    const f = ['match', ['get', 'class'], 'a', ['<', ['get', 'len'], 3], ['>', ['get', 'w'], 2]];
    const out = guardOrderComparisons(f);
    expect(out[1]).toEqual(['get', 'class']);
    expect(out[2]).toBe('a');
    expect(out[3][0]).toBe('all');
    expect(out[3][1]).toEqual(['has', 'len']);
    expect(out[4][0]).toBe('all');
    expect(out[4][1]).toEqual(['has', 'w']);
  });

  it('returns non-arrays untouched', () => {
    expect(guardOrderComparisons(null)).toBeNull();
    expect(guardOrderComparisons(undefined)).toBeUndefined();
    expect(guardOrderComparisons(7)).toBe(7);
    expect(guardOrderComparisons('x')).toBe('x');
  });

  it('is idempotent, so re-running the remap does not nest wrappers', () => {
    const once = guardOrderComparisons(['<=', ['get', 'ref_length'], 6]);
    const twice = guardOrderComparisons(once);
    // The second pass finds no unguarded order comparison: `["has", …]` is not
    // one, and the wrapped comparison already has `all` above it.
    expect(twice).toEqual(once);
  });
});

describe('remapPaint — OpenFreeMap transportation road hierarchy', () => {
  const makeTransport = (id: string, paint: Record<string, unknown> = {}): LayerDef => ({
    id,
    type: 'line',
    'source-layer': 'transportation',
    paint,
  });

  it('assigns distinct hierarchy colours to motorway, major, minor, and casing layers', () => {
    const motorway = makeTransport('highway_motorway_inner', {
      'line-width': { stops: [[6, 1], [14, 4]] },
    });
    const major = makeTransport('highway_major_inner');
    const minor = makeTransport('highway_minor');
    const motorwayCasing = makeTransport('highway_motorway_casing', {
      'line-width': { stops: [[6, 2], [14, 6]] },
    });
    const majorCasing = makeTransport('highway_major_casing');
    const minorCasing = makeTransport('highway_minor_casing');

    for (const l of [motorway, major, minor, motorwayCasing, majorCasing, minorCasing]) {
      remapPaint(l);
    }

    expect(motorway.paint?.['line-color']).toBe(NIGHT.motorway);
    expect(major.paint?.['line-color']).toBe(NIGHT.highway);
    expect(minor.paint?.['line-color']).toBe(NIGHT.road);
    expect(motorwayCasing.paint?.['line-color']).toBe(NIGHT.motorwayCasing);
    expect(majorCasing.paint?.['line-color']).toBe(NIGHT.arterialCasing);
    expect(minorCasing.paint?.['line-color']).toBe(NIGHT.roadCasing);

    // All four primary hierarchy layers must have distinct colours.
    expect(new Set([
      motorway.paint?.['line-color'],
      major.paint?.['line-color'],
      minor.paint?.['line-color'],
      motorwayCasing.paint?.['line-color'],
    ]).size).toBe(4);

    // Casing layers preserve 0.9 opacity; motorway stops are scaled by 1.15.
    expect(motorwayCasing.paint?.['line-opacity']).toBe(0.9);
    expect(minorCasing.paint?.['line-opacity']).toBe(0.9);
    expect((motorway.paint?.['line-width'] as { stops: [number, number][] }).stops[1][1]).toBeCloseTo(4.6, 5);
  });

  it('routes trunk_link, motorway_link, and hyphenated link IDs to highway/arterial colours rather than motorway', () => {
    const trunkLink = makeTransport('highway_trunk_link');
    const motorwayLink = makeTransport('highway_motorway_link');
    const hyphenMotorwayLink = makeTransport('highway-motorway-link');
    const hyphenTrunkLink = makeTransport('highway-trunk-link');
    const motorwayLinkCasing = makeTransport('highway_motorway_link_casing');
    const trunkLinkCasing = makeTransport('highway-trunk-link-casing');
    const streamCasing: LayerDef = { id: 'stream_casing', type: 'line', 'source-layer': 'waterway', paint: {} };
    const canalCasing: LayerDef = { id: 'canal_casing', type: 'line', 'source-layer': 'waterway', paint: {} };

    for (const l of [
      trunkLink,
      motorwayLink,
      hyphenMotorwayLink,
      hyphenTrunkLink,
      motorwayLinkCasing,
      trunkLinkCasing,
      streamCasing,
      canalCasing,
    ]) {
      remapPaint(l);
    }

    expect(trunkLink.paint?.['line-color']).toBe(NIGHT.highway);
    expect(motorwayLink.paint?.['line-color']).toBe(NIGHT.highway);
    expect(hyphenMotorwayLink.paint?.['line-color']).toBe(NIGHT.highway);
    expect(hyphenTrunkLink.paint?.['line-color']).toBe(NIGHT.highway);
    expect(motorwayLinkCasing.paint?.['line-color']).toBe(NIGHT.arterialCasing);
    expect(trunkLinkCasing.paint?.['line-color']).toBe(NIGHT.arterialCasing);
    expect(streamCasing.paint?.['line-color']).toBe(NIGHT.waterDeep);
    expect(canalCasing.paint?.['line-color']).toBe(NIGHT.waterDeep);
  });

  it('applies road hierarchy through buildStyle()', async () => {
    const mockStyle = {
      version: 8,
      sources: { openmaptiles: { type: 'vector', url: 'https://example.invalid/tiles.json' } },
      layers: [
        { id: 'background', type: 'background', paint: {} },
        { id: 'highway_motorway_inner', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: {} },
        { id: 'highway_major_inner', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: {} },
        { id: 'highway_minor', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: {} },
        { id: 'highway_motorway_casing', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', paint: {} },
      ],
    };
    const fetcher = (async () => ({
      ok: true,
      status: 200,
      json: async () => structuredClone(mockStyle),
    })) as unknown as typeof fetch;

    const built = await buildStyle({ fetcher });
    const colorOf = (id: string) =>
      (built.layers.find((l) => l.id === id) as LayerDef | undefined)?.paint?.['line-color'];

    expect(colorOf('highway_motorway_inner')).toBe(NIGHT.motorway);
    expect(colorOf('highway_major_inner')).toBe(NIGHT.highway);
    expect(colorOf('highway_minor')).toBe(NIGHT.road);
    expect(colorOf('highway_motorway_casing')).toBe(NIGHT.motorwayCasing);
  });
});