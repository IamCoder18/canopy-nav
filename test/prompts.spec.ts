/**
 * The prompts of a trip: the same sentence, built in the same shape, wherever
 * it is built.
 *
 * `promptFor` is the single source of what a driver hears, and `stepPrompts` is
 * the same source read ahead of time. The assertions here are the contract
 * between three consumers that must agree exactly — the guidance effect that
 * speaks, the pre-synthesis pass that prepares, and the cache that connects
 * them. A prompt built differently in one of them is not a bug in one of them;
 * it is a driver hearing a sentence synthesized live at the worst moment, or a
 * cache full of sentences nobody says.
 */

import { describe, it, expect } from 'vitest';
import { promptFor, stepPrompts, ARRIVAL_PROMPT, NOW_M } from '../src/nav/prompts';
import { ANNOUNCE_RUNGS } from '../src/nav/voice';

describe('promptFor', () => {
  it('says arrival warmly, once', () => {
    const u = promptFor({ instruction: 'Continue', metres: 5, units: 'metric', arriving: true });
    expect(u.text).toBe(ARRIVAL_PROMPT);
    // Keyed on the fact, not the distance: `metres` keeps shrinking after the
    // trip is over and a key built from it re-announces arrival forever.
    expect(u.key).toBe('arrived');
    expect(u.emotion).toBe('warm');
    expect(u.priority).toBe('assertive');
  });

  it('drops the distance and barks the turn when it is arm\'s length', () => {
    const u = promptFor({ instruction: 'Turn right onto Oak Street', metres: 12, units: 'metric' });
    expect(u.text).toBe('Turn right onto Oak Street');
    expect(u.emotion).toBe('urgent');
    expect(u.priority).toBe('assertive');
    // Its own key — "In 25 meters, turn right" was already said at the previous
    // rung, and the turn itself must not be suppressed as a repeat of it.
    expect(u.key).toBe('Turn right onto Oak Street@0');
  });

  it('bands the distance in the sentence it speaks', () => {
    // The rung is the number said: exact at the crossing, held between. It is
    // also what makes the sentence cacheable — a raw distance like "In 483 m"
    // is a different string every tick and a cache miss by construction.
    const at = (m: number) => promptFor({ instruction: 'Turn left', metres: m, units: 'metric' });
    expect(at(500).text).toBe('In 500 m, Turn left');
    expect(at(483).text).toBe('In 500 m, Turn left');
    expect(at(2000).text).toBe('In 2.0 km, Turn left');
    // Same sentence, same key: a repeat is silent.
    expect(at(483).key).toBe(at(500).key);
    expect(at(199).key).not.toBe(at(500).key);
  });

  it('marks the first announcement of a step assertive and neutral', () => {
    const fresh = promptFor({ instruction: 'Turn left', metres: 500, units: 'metric', fresh: true });
    const refresh = promptFor({ instruction: 'Turn left', metres: 500, units: 'metric' });
    // The text is identical — the cache holds one copy — but the *handling* is
    // not: a new instruction cuts in, a distance refresh waits its turn.
    expect(fresh.text).toBe(refresh.text);
    expect(fresh.key).toBe(refresh.key);
    expect(fresh.priority).toBe('assertive');
    expect(refresh.priority).toBe('polite');
    expect(fresh.emotion).toBe('neutral');
    expect(refresh.emotion).toBe('calm');
  });

  it('speaks imperial in imperial', () => {
    const u = promptFor({ instruction: 'Turn left', metres: 483, units: 'imperial' });
    // 483 m bands to 805 (half a mile) on the imperial ladder.
    expect(u.text).toContain('mi');
    expect(u.key).toContain('@805');
  });
});

describe('stepPrompts', () => {
  const rungs = ANNOUNCE_RUNGS.metric;

  it('lists every prompt one maneuver will produce, in the order it will produce them', () => {
    const prompts = stepPrompts({ instruction: 'Turn right onto Oak Street', legMeters: 800, units: 'metric', rungs });
    const texts = prompts.map((p) => p.text);
    // The fresh announcement first: what the driver hears when the step becomes
    // the next one.
    expect(texts[0]).toBe('In 1.0 km, Turn right onto Oak Street');
    // Then the rungs below it, nearest last but the turn itself after that.
    expect(texts).toContain('In 500 m, Turn right onto Oak Street');
    expect(texts).toContain('In 200 m, Turn right onto Oak Street');
    expect(texts[texts.length - 1]).toBe('Turn right onto Oak Street');
    // Arrival is not a step prompt; it belongs to the trip, not the maneuver.
    expect(texts).not.toContain(ARRIVAL_PROMPT);
  });

  it('is exactly the set the guidance effect will ask for', () => {
    // Every prompt the effect could produce at some distance must be in the
    // primed list — that is the whole contract. The effect's strings come from
    // `promptFor`, so walking every band and the now-point is exhaustive.
    const legMeters = 800;
    const prompts = stepPrompts({ instruction: 'Turn left', legMeters, units: 'metric', rungs });
    const primed = new Set(prompts.map((p) => p.key));
    for (const r of [...rungs, 0]) {
      const u = promptFor({ instruction: 'Turn left', metres: r, units: 'metric' });
      // Rungs above the leg's own band are never reached on this step; the
      // fresh announcement covers that band.
      if (r > 800) continue;
      expect(primed.has(u.key), `band ${r} not primed`).toBe(true);
    }
  });

  it('does not duplicate the fresh announcement at its own band', () => {
    const prompts = stepPrompts({ instruction: 'Turn left', legMeters: 800, units: 'metric', rungs });
    const keys = prompts.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('covers a close-in maneuver without pretending there is distance', () => {
    // Two turns 30 m apart: the second one's whole approach is the "now" form.
    const prompts = stepPrompts({ instruction: 'Then turn left', legMeters: 30, units: 'metric', rungs });
    expect(prompts[0].text).toContain('Then turn left');
    expect(prompts[prompts.length - 1].text).toBe('Then turn left');
  });

  it('gives every prompt an emotion — silence about feeling is a decision too', () => {
    const prompts = stepPrompts({ instruction: 'Continue', legMeters: 3000, units: 'metric', rungs });
    for (const p of prompts) expect(p.emotion).toBeDefined();
  });
});

describe('NOW_M', () => {
  it('is where the distance stops being information and starts being a delay', () => {
    // Stated as a test because the number is a claim about a driver's
    // attention span: below it, the sentence says the action and nothing else.
    const just = promptFor({ instruction: 'Turn left', metres: NOW_M + 1, units: 'metric' });
    const now = promptFor({ instruction: 'Turn left', metres: NOW_M, units: 'metric' });
    expect(just.text).toMatch(/^In /);
    expect(now.text).toBe('Turn left');
  });
});
