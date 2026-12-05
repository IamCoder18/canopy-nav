/**
 * Emotion profiles: the numbers behind "soft" and "urgent".
 *
 * "Sounds more urgent" is not a testable claim. "18% faster, a fifth louder,
 * two and a half semitones higher, and preceded by the rising chime" is — and
 * that is exactly what `urgent` *is*, in numbers that the synthesizer and the
 * pitch shifter act on directly. This file asserts the mapping's structure:
 * that the emotions are ordered the way an ear expects, that every knob is in
 * the range the DSP actually honours, and that two different emotions can never
 * collide into one cached sound.
 */

import { describe, it, expect } from 'vitest';
import { profileFor, profileKey, isBundledVoice, type Emotion, type VoicePref } from '../src/audio/tts/emotion';
import { MAX_SEMITONES } from '../src/audio/pitch';
import { VOICES } from '../src/audio/tts/voices';

const EMOTIONS: Emotion[] = ['calm', 'neutral', 'urgent', 'alert', 'warm', 'apologetic'];
const PREFS: VoicePref[] = ['female', 'male', 'british'];

describe('the profiles', () => {
  it('exist for every emotion and voice family, and point at bundled voices', () => {
    for (const e of EMOTIONS) {
      for (const p of PREFS) {
        const prof = profileFor(e, p);
        expect(isBundledVoice(prof.voice), `${e}/${p}`).toBe(true);
        expect(VOICES[prof.voice].id).toBe(prof.voice);
      }
    }
  });

  it('keep every knob inside the range the DSP honours', () => {
    for (const e of EMOTIONS) {
      for (const p of PREFS) {
        const prof = profileFor(e, p);
        expect(prof.rate, `${e}/${p}`).toBeGreaterThan(0.5);
        expect(prof.rate, `${e}/${p}`).toBeLessThanOrEqual(2);
        expect(Math.abs(prof.pitchSemitones), `${e}/${p}`).toBeLessThanOrEqual(MAX_SEMITONES);
        expect(prof.volume, `${e}/${p}`).toBeGreaterThan(0);
        expect(prof.volume, `${e}/${p}`).toBeLessThanOrEqual(1);
        expect(prof.gapMs, `${e}/${p}`).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('orders the emotions the way an ear expects', () => {
    // Urgency is faster, louder and higher than calm — the three things a voice
    // does when something must be acted on now.
    const calm = profileFor('calm');
    const urgent = profileFor('urgent');
    expect(urgent.rate).toBeGreaterThan(calm.rate);
    expect(urgent.volume).toBeGreaterThan(calm.volume);
    expect(urgent.pitchSemitones).toBeGreaterThan(calm.pitchSemitones);
    // And breathless: clauses run together tighter.
    expect(urgent.gapMs).toBeLessThan(calm.gapMs);

    // Warmth is slower and softer than the neutral middle.
    const warm = profileFor('warm');
    const neutral = profileFor('neutral');
    expect(warm.rate).toBeLessThan(neutral.rate);
    expect(warm.volume).toBeLessThan(neutral.volume);

    // An apology sits lowest of all: the app admitting something should not
    // sound like it is shouting.
    const apologetic = profileFor('apologetic');
    expect(apologetic.pitchSemitones).toBeLessThan(neutral.pitchSemitones);
    expect(apologetic.volume).toBeLessThan(neutral.volume);
  });

  it('gives each emotion its chime — or deliberately none', () => {
    expect(profileFor('calm').earcon).toBeUndefined();
    expect(profileFor('neutral').earcon).toBeUndefined();
    // Words alone for a plain instruction; a chime buys attention where the
    // words are about to demand it.
    expect(profileFor('urgent').earcon).toBe('alert');
    expect(profileFor('alert').earcon).toBe('warning');
    expect(profileFor('warm').earcon).toBe('arrive');
    expect(profileFor('apologetic').earcon).toBe('reroute');
  });

  it('keeps the emotion the same across voice families', () => {
    // "Urgent" must mean the same thing to a driver who chose a male voice.
    for (const e of EMOTIONS) {
      const female = profileFor(e, 'female');
      const male = profileFor(e, 'male');
      expect(male.rate).toBe(female.rate);
      expect(male.pitchSemitones).toBe(female.pitchSemitones);
      expect(male.volume).toBe(female.volume);
      expect(male.earcon).toBe(female.earcon);
    }
  });

  it('hands out copies: tuning one prompt does not tune the next', () => {
    const a = profileFor('urgent');
    a.volume = 0.1;
    const b = profileFor('urgent');
    expect(b.volume).toBe(1);
  });
});

describe('the cache key', () => {
  it('changes with everything that changes the sound, and nothing else', () => {
    const base = profileFor('neutral');
    const changed = { ...base, rate: base.rate + 0.01 };
    expect(profileKey(changed)).not.toBe(profileKey(base));
    expect(profileKey({ ...base })).toBe(profileKey(base));
  });

  it('separates the same words said with different feelings', () => {
    // This is the line between "said urgently" and "said calmly" being two
    // different sounds in the cache instead of two ways to hear one.
    const keys = EMOTIONS.map((e) => profileKey(profileFor(e)));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
