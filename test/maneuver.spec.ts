import { describe, it, expect } from 'vitest';
import {
  shieldOf,
  exitToOf,
  spokenInstructionOf,
  shortInstruction,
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
