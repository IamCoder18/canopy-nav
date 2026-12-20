import { describe, it, expect } from 'vitest';
import {
  shieldOf,
  exitToOf,
  spokenInstructionOf,
  shortInstruction,
  parseLanes,
  type LegStep,
} from '../src/nav/maneuver';

describe('shieldOf', () => {
  it('joins exit_number_elements text and trims whitespace', () => {
    expect(shieldOf({ sign: { exit_number_elements: [{ text: ' 42 ' }, { text: 'A' }] } })).toBe('42 A');
    expect(shieldOf({ sign: { exit_number_elements: [{ text: 'I-95' }] } })).toBe('I-95');
  });

  it('returns undefined when absent or blank', () => {
    expect(shieldOf({})).toBeUndefined();
    expect(shieldOf({ sign: {} })).toBeUndefined();
    expect(shieldOf({ sign: { exit_number_elements: [] } })).toBeUndefined();
    expect(shieldOf({ sign: { exit_number_elements: [{ text: '   ' }] } })).toBeUndefined();
  });
});

describe('exitToOf', () => {
  it('extracts single and multiple highway signposts cleanly', () => {
    expect(exitToOf({ sign: { exit_to_elements: [{ text: 'Downtown' }] } })).toBe('Downtown');
    expect(
      exitToOf({
        sign: {
          exit_to_elements: [{ text: ' Calgary ' }, { text: 'Banff' }],
        },
      }),
    ).toBe('Calgary / Banff');
  });

  it('skips blank elements and returns undefined when none remain', () => {
    expect(
      exitToOf({
        sign: {
          exit_to_elements: [{ text: '  ' }, { text: 'Airport' }, { text: '' }],
        },
      }),
    ).toBe('Airport');
    expect(exitToOf({})).toBeUndefined();
    expect(exitToOf({ sign: {} })).toBeUndefined();
    expect(exitToOf({ sign: { exit_to_elements: [] } })).toBeUndefined();
    expect(exitToOf({ sign: { exit_to_elements: [{ text: '   ' }] } })).toBeUndefined();
  });
});

describe('spokenInstructionOf', () => {
  it('prefers verbal_pre_transition_instruction when non-empty', () => {
    expect(
      spokenInstructionOf({
        instruction: 'Turn right onto 1st Ave SW.',
        verbal_pre_transition_instruction: 'Turn right onto First Avenue Southwest.',
      }),
    ).toBe('Turn right onto First Avenue Southwest.');
  });

  it('falls back to the visual instruction when verbal is absent or blank', () => {
    expect(spokenInstructionOf({ instruction: 'Turn left onto   Main St.' })).toBe(
      shortInstruction('Turn left onto   Main St.'),
    );
    expect(
      spokenInstructionOf({
        instruction: 'Take exit 12.',
        verbal_pre_transition_instruction: '   ',
      }),
    ).toBe('Take exit 12.');
  });
});

describe('parseLanes', () => {
  it('normalizes Valhalla directions/active lane objects', () => {
    expect(
      parseLanes([
        { directions: ['left'], active: true },
        { directions: ['through', 'right'], active: false },
      ]),
    ).toEqual([
      { directions: ['left'], active: true },
      { directions: ['through', 'right'], active: false },
    ]);
  });

  it('decodes real Valhalla numeric bitmask lanes (verified live)', () => {
    // Live 3.9.3 payloads: directions/active/valid are bitmasks
    // (2=through, 8=left, 32=slight-right, 64=right; 66 = through+right).
    expect(
      parseLanes([
        { directions: 2 },
        { directions: 66 },
        { directions: 64, active: 64 },
      ]),
    ).toEqual([
      { directions: ['straight'], active: false },
      { directions: ['straight', 'right'], active: false },
      { directions: ['right'], active: true, activeDirection: 'right' },
    ]);

    // valid-but-not-active: no highlight, but the arrow direction is the
    // valid one — a through+right lane taking the slight-right here.
    expect(parseLanes([{ directions: 34, valid: 32 }])).toEqual([
      { directions: ['straight', 'slight_right'], active: false, activeDirection: 'slight_right' },
    ]);

    // Unknown bits alone are not a lane.
    expect(parseLanes([{ directions: 1 }, { directions: 0 }, { directions: 10, active: 8 }])).toEqual([
      { directions: ['straight', 'left'], active: true, activeDirection: 'left' },
    ]);
  });

  it('normalizes OSRM/Mapbox indications/valid and state-based lanes', () => {
    expect(
      parseLanes([
        { indications: ['slight_left', 'through'], valid: true },
        { indications: ['right'], valid: false },
      ]),
    ).toEqual([
      { directions: ['slight_left', 'through'], active: true },
      { directions: ['right'], active: false },
    ]);

    expect(
      parseLanes([
        { directions: ['straight'], state: 'active' },
        { directions: ['right'], state: 'invalid' },
        { direction: 'left', state: 'valid' },
      ]),
    ).toEqual([
      { directions: ['straight'], active: true },
      { directions: ['right'], active: false },
      { directions: ['left'], active: true },
    ]);
  });

  it('returns an empty array for non-arrays and skips malformed entries', () => {
    expect(parseLanes(undefined)).toEqual([]);
    expect(parseLanes(null)).toEqual([]);
    expect(parseLanes('left')).toEqual([]);
    expect(parseLanes({})).toEqual([]);
    expect(
      parseLanes([
        null,
        42,
        {},
        { directions: [] },
        { directions: ['  ', 123] },
        { directions: [' left '], active: true },
      ]),
    ).toEqual([{ directions: ['left'], active: true }]);
  });

  it('allows optional lanes and speedLimitKph on LegStep', () => {
    const step: LegStep = {
      icon: 'right',
      major: false,
      title: 'Turn right onto Main St',
      distanceLabel: '200 m',
      distanceMeters: 200,
      shapeIndex: 2,
      lanes: parseLanes([{ directions: ['right'], active: true }]),
      speedLimitKph: 50,
    };
    expect(step.lanes).toEqual([{ directions: ['right'], active: true }]);
    expect(step.speedLimitKph).toBe(50);
  });
});
