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
import { promptFor, stepPrompts, nowThresholdM, ARRIVAL_PROMPT, NOW_M, NOW_MAX_M } from '../src/nav/prompts';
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

  it('omits rungs at or below nowThresholdM(speedMps) and stays aligned with promptFor', () => {
    const speedMps = 25;
    const threshold = nowThresholdM(speedMps); // 80 m at 25 m/s
    const legMeters = 800;
    const prompts = stepPrompts({
      instruction: 'Take exit 12',
      legMeters,
      units: 'metric',
      rungs,
      speedMps,
    });

    // Rungs <= threshold (e.g. 50 m, 25 m) must not be emitted as distance-prefixed prompts.
    const keys = new Set(prompts.map((p) => p.key));
    for (const r of rungs) {
      if (r <= threshold) {
        expect(keys.has(`Take exit 12@${r}`), `rung ${r} <= ${threshold} should be omitted`).toBe(false);
      }
    }

    // Every distance on the approach must map to a primed key in stepPrompts.
    for (const r of [...rungs, 0]) {
      if (r > legMeters) continue;
      const u = promptFor({ instruction: 'Take exit 12', metres: r, units: 'metric', speedMps });
      expect(keys.has(u.key), `distance ${r} not primed at speed ${speedMps}`).toBe(true);
    }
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

describe('nowThresholdM', () => {
  it('returns NOW_M when speed is unknown, non-positive, or low city speed', () => {
    expect(nowThresholdM()).toBe(NOW_M);
    expect(nowThresholdM(undefined)).toBe(NOW_M);
    expect(nowThresholdM(0)).toBe(NOW_M);
    expect(nowThresholdM(-10)).toBe(NOW_M);
    expect(nowThresholdM(Number.NaN)).toBe(NOW_M);
    expect(nowThresholdM(5)).toBe(NOW_M);
  });

  it('scales smoothly at arterial and highway speeds and caps at NOW_MAX_M', () => {
    const arterial = nowThresholdM(15); // 54 km/h -> ~48 m (3.2 s)
    const highway = nowThresholdM(25); // 90 km/h -> ~80 m (3.2 s)
    const motorway = nowThresholdM(30); // 108 km/h -> ~96 m (3.2 s)
    expect(arterial).toBeGreaterThan(NOW_M);
    expect(highway).toBeGreaterThan(arterial);
    expect(motorway).toBeGreaterThan(highway);
    // ~3 to 3.5 s of lead time at highway speed
    expect(highway / 25).toBeGreaterThanOrEqual(3);
    expect(highway / 25).toBeLessThanOrEqual(3.5);
    expect(nowThresholdM(100)).toBe(NOW_MAX_M);
  });

  it('triggers the imminent prompt earlier at highway speed than when stopped', () => {
    const slow = promptFor({ instruction: 'Take exit 12', metres: 75, units: 'metric', speedMps: 5 });
    const fast = promptFor({ instruction: 'Take exit 12', metres: 75, units: 'metric', speedMps: 25 });
    expect(slow.text).toMatch(/^In /);
    expect(slow.emotion).toBe('calm');
    expect(fast.text).toBe('Take exit 12');
    expect(fast.emotion).toBe('urgent');
    expect(fast.priority).toBe('assertive');
  });
});

describe('verbalInstruction preference', () => {
  it('prefers verbalInstruction over visual banner instruction when provided', () => {
    const verbal = 'Turn right onto First Avenue Southwest.';
    const u = promptFor({
      instruction: 'Turn right onto 1st Ave SW',
      verbalInstruction: verbal,
      metres: 500,
      units: 'metric',
    });
    expect(u.text).toBe(`In 500 m, ${verbal}`);
    expect(u.key).toBe(`${verbal}@500`);

    const now = promptFor({
      instruction: 'Turn right onto 1st Ave SW',
      verbalInstruction: verbal,
      metres: 10,
      units: 'metric',
    });
    expect(now.text).toBe(verbal);
    expect(now.key).toBe(`${verbal}@0`);
  });

  it('falls back to instruction when verbalInstruction is blank', () => {
    const u = promptFor({
      instruction: 'Turn left',
      verbalInstruction: '   ',
      metres: 200,
      units: 'metric',
    });
    expect(u.text).toBe('In 200 m, Turn left');
  });

  it('strips a leading distance prefix from verbalInstruction so "In ..." is never duplicated', () => {
    const u = promptFor({
      instruction: 'Turn right onto Main Street',
      verbalInstruction: 'In 200 meters, turn right onto Main Street',
      metres: 200,
      units: 'metric',
    });
    expect(u.text).toBe('In 200 m, turn right onto Main Street');
    expect(u.text).not.toMatch(/^In .*, In /i);

    const imperial = promptFor({
      instruction: 'Keep left',
      verbalInstruction: 'In 0.5 miles, keep left',
      metres: 500,
      units: 'metric',
    });
    expect(imperial.text).toBe('In 500 m, keep left');

    const now = promptFor({
      instruction: 'Turn right onto Main Street',
      verbalInstruction: 'In 200 meters, turn right onto Main Street',
      metres: 10,
      units: 'metric',
    });
    expect(now.text).toBe('turn right onto Main Street');
  });

  it('keeps stepPrompts and promptFor aligned when verbalInstruction is set', () => {
    const rungs = ANNOUNCE_RUNGS.metric;
    const verbal = 'Take exit 12 toward Banff.';
    const prompts = stepPrompts({
      instruction: 'Take exit 12',
      verbalInstruction: verbal,
      legMeters: 800,
      units: 'metric',
      rungs,
    });
    const keys = new Set(prompts.map((p) => p.key));
    for (const r of [500, 200, 100, 50, 25, 0]) {
      const u = promptFor({ instruction: 'Take exit 12', verbalInstruction: verbal, metres: r, units: 'metric' });
      expect(keys.has(u.key)).toBe(true);
    }
  });
});
