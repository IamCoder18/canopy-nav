/**
 * Guidance text to speakable text.
 *
 * Every case here is a string a driver has heard a text-to-speech engine say
 * wrong: "three hundred em" for 300 m, "saint" for a street, the letter "en"
 * for north. The rules are few and the table is the specification — a change to
 * one of these lines changes what a driver hears, so the line is where the
 * review happens.
 */

import { describe, it, expect } from 'vitest';
import { normalizeForSpeech, splitClauses } from '../src/audio/tts/normalize';

describe('distances', () => {
  it.each([
    ['In 300 m, turn left', 'In 300 meters, turn left'],
    ['In 1.2 km, continue', 'In 1.2 kilometers, continue'],
    ['In 1 km, continue', 'In 1 kilometer, continue'],
    ['In 0.4 mi, turn right', 'In 0.4 miles, turn right'],
    ['In 500 ft, turn right', 'In 500 feet, turn right'],
    ['In 50 yd, arrive', 'In 50 yards, arrive'],
    // A whole number is not read as "point zero" — that is a robot, not a voice.
    ['In 5.0 km, continue', 'In 5 kilometers, continue'],
    ['In 1.0 mi, continue', 'In 1 mile, continue'],
    // Grouped thousands lose their commas: "one thousand two hundred", not
    // "one comma two hundred".
    ['In 1,200 m, turn', 'In 1200 meters, turn'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeForSpeech(input)).toBe(expected);
  });

  it('leaves a lone word starting with a unit letter alone', () => {
    // "3 Main St" is not "3 meters Main": the unit needs a boundary after it.
    expect(normalizeForSpeech('Turn onto 3 Main St')).toContain('Main Street');
  });
});

describe('street names', () => {
  it.each([
    ['Turn right onto N Main St', 'Turn right onto North Main Street'],
    ['Take exit toward Oak Ave', 'Take exit toward Oak Avenue'],
    ['Continue on US 101 N', 'Continue on US 101 North'],
    ['Merge onto I-95 S', 'Merge onto I-95 South'],
    ['Follow Martin Luther King Jr Dr', 'Follow Martin Luther King Jr Drive'],
    ['Head east on E 42nd St', 'Head east on East 42nd Street'],
    ['Take the Hwy 1 exit', 'Take the Highway 1 exit'],
    ['Turn onto River Rd', 'Turn onto River Road'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeForSpeech(input)).toBe(expected);
  });

  it('knows a saint from a street', () => {
    // Position decides: "St Louis" is a city, "Main St" is a suffix.
    expect(normalizeForSpeech('Continue to St Louis')).toBe('Continue to St Louis');
    expect(normalizeForSpeech('Turn left onto St Charles Ave')).toBe('Turn left onto St Charles Avenue');
  });

  it('expands the two-letter directions but not ordinary words', () => {
    expect(normalizeForSpeech('Continue on Route 1 NE')).toBe('Continue on Route 1 Northeast');
    // "E" as a lone word is a direction; "Exit" is not its first letter.
    expect(normalizeForSpeech('Take the exit')).toBe('Take the exit');
  });
});

describe('robustness', () => {
  it('is total: any string in, a string out', () => {
    for (const s of ['', '   ', 'm', 'N', 'St', '1', '1.', '—', '🙂', '5 m 5 m', 'St St']) {
      expect(typeof normalizeForSpeech(s)).toBe('string');
    }
  });

  it('collapses whitespace and keeps the words', () => {
    expect(normalizeForSpeech('  turn   left  ')).toBe('turn left');
  });

  it('turns dashes into pauses rather than leaving them to the phonemizer', () => {
    expect(normalizeForSpeech('Turn left—then right')).toBe('Turn left, then right');
  });
});

describe('clause splitting', () => {
  it('splits at sentence ends and keeps the punctuation with its clause', () => {
    expect(splitClauses('Turn left. Then arrive.')).toEqual(['Turn left.', 'Then arrive.']);
    expect(splitClauses('Recalculating. In 500 feet, make a U-turn!')).toEqual([
      'Recalculating.',
      'In 500 feet, make a U-turn!',
    ]);
  });

  it('does not split at commas: a comma is a breath, not a clause', () => {
    expect(splitClauses('In 300 meters, turn left onto Main Street.')).toEqual([
      'In 300 meters, turn left onto Main Street.',
    ]);
  });

  it('handles a trailing fragment and an empty input', () => {
    expect(splitClauses('Turn left, then')).toEqual(['Turn left, then']);
    expect(splitClauses('')).toEqual(['']);
  });
});
