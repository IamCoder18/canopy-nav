/**
 * Emotion: what the engine changes to make the same words feel different.
 *
 * ## The problem this solves
 *
 * A prompt is not just words. "Turn left onto Main Street" whispered slowly is
 * a suggestion; barked quickly at higher pitch it is an emergency; said warmly
 * at the end of a trip it is a welcome. Navigation has all three situations and
 * only one string to say them with, so the *how* has to live somewhere other
 * than the text.
 *
 * ## What an emotion is, concretely
 *
 * A profile of five measurable knobs — which voice, how fast, how high, how
 * loud, and which chime precedes it — plus how strongly the clauses are run
 * together. Every one of them is checkable without listening: rate moves the
 * duration, volume moves the RMS, pitch moves the autocorrelation peak, the
 * voice moves the waveform itself, and the chime is or is not in the queue.
 * That is deliberate. "Sounds more urgent" is not a test; "18% shorter, 25%
 * louder, two semitones up, preceded by the rising chime" is, and the suite
 * (`test/tts-emotion.spec.ts`, `test/tts-real.spec.ts`) asserts exactly that.
 *
 * ## The mapping, and why
 *
 *  - `calm` — distance refreshes, long straight roads. Lower, slower, softer,
 *    the warm voice. It should recede behind road noise.
 *  - `neutral` — a new instruction at conversational distance. Clear voice, no
 *    chime; the words carry it.
 *  - `urgent` — the turn is imminent. Higher, faster, full volume, the rising
 *    chime, clauses clipped tight. The driver should feel the clock.
 *  - `alert` — off-route, safety. The stern chime, firm pitch, slightly slower
 *    than urgent: clear beats fast when the message is "stop".
 *  - `warm` — arrival. Slower, low, gentle; the arpeggio says the trip is over
 *    before the words do.
 *  - `apologetic` — reroutes and recalculations. Low and soft with the falling
 *    chime: the app is admitting something, and it should sound like it.
 */

import type { EarconKind } from '../earcons';
import { VOICES, type VoiceId } from './voices';

export type Emotion = 'calm' | 'neutral' | 'urgent' | 'alert' | 'warm' | 'apologetic';

export interface Prosody {
  /** The voice style the words are synthesized in. */
  voice: VoiceId;
  /** The model's speed control: 1.18 is ~18% faster speech at the same pitch. */
  rate: number;
  /** Pitch shift in semitones, applied after synthesis (clamped ±3). */
  pitchSemitones: number;
  /** Playback gain for the utterance. */
  volume: number;
  /** Silence between clauses, in milliseconds — how breathless the prompt is. */
  gapMs: number;
  /** A chime to sound before the words, if any. */
  earcon?: EarconKind;
}

/** How a listener describes the voice family to use. */
export type VoicePref = 'female' | 'male' | 'british';

/**
 * The profiles, one column per voice family.
 *
 * The columns differ only in *which* voice: the emotion is the same shape
 * across families, so "urgent" means the same thing to a driver who chose a
 * male voice as to one who did not. The British family shares the GB voice
 * across emotions — it is one voice, moved by rate, pitch and level — because
 * shipping two GB voices for range was measured against the 522 kB each one
 * costs and the second one bought less than the pitch shifter already does.
 */
const PROFILES: Record<Emotion, Record<VoicePref, Prosody>> = {
  calm: {
    female: { voice: 'af_heart', rate: 0.88, pitchSemitones: -1.5, volume: 0.72, gapMs: 220 },
    male: { voice: 'am_michael', rate: 0.88, pitchSemitones: -1.5, volume: 0.72, gapMs: 220 },
    british: { voice: 'bf_emma', rate: 0.88, pitchSemitones: -1.5, volume: 0.72, gapMs: 220 },
  },
  neutral: {
    female: { voice: 'af_nicole', rate: 1, pitchSemitones: 0, volume: 0.9, gapMs: 180 },
    male: { voice: 'am_michael', rate: 1, pitchSemitones: 0, volume: 0.9, gapMs: 180 },
    british: { voice: 'bf_emma', rate: 1, pitchSemitones: 0, volume: 0.9, gapMs: 180 },
  },
  urgent: {
    female: { voice: 'af_bella', rate: 1.18, pitchSemitones: 1.5, volume: 1, gapMs: 110, earcon: 'alert' },
    male: { voice: 'am_fenrir', rate: 1.18, pitchSemitones: 1.5, volume: 1, gapMs: 110, earcon: 'alert' },
    british: { voice: 'bf_emma', rate: 1.18, pitchSemitones: 1.5, volume: 1, gapMs: 110, earcon: 'alert' },
  },
  alert: {
    female: { voice: 'af_bella', rate: 1.06, pitchSemitones: 2, volume: 1, gapMs: 140, earcon: 'warning' },
    male: { voice: 'am_fenrir', rate: 1.06, pitchSemitones: 2, volume: 1, gapMs: 140, earcon: 'warning' },
    british: { voice: 'bf_emma', rate: 1.06, pitchSemitones: 2, volume: 1, gapMs: 140, earcon: 'warning' },
  },
  warm: {
    female: { voice: 'af_heart', rate: 0.95, pitchSemitones: -0.5, volume: 0.85, gapMs: 240, earcon: 'arrive' },
    male: { voice: 'am_michael', rate: 0.95, pitchSemitones: -0.5, volume: 0.85, gapMs: 240, earcon: 'arrive' },
    british: { voice: 'bf_emma', rate: 0.95, pitchSemitones: -0.5, volume: 0.85, gapMs: 240, earcon: 'arrive' },
  },
  apologetic: {
    female: { voice: 'af_heart', rate: 0.92, pitchSemitones: -2, volume: 0.78, gapMs: 260, earcon: 'reroute' },
    male: { voice: 'am_michael', rate: 0.92, pitchSemitones: -2, volume: 0.78, gapMs: 260, earcon: 'reroute' },
    british: { voice: 'bf_emma', rate: 0.92, pitchSemitones: -2, volume: 0.78, gapMs: 260, earcon: 'reroute' },
  },
};

/**
 * The prosody for an emotion.
 *
 * Returns a copy: callers may tune one profile (a settings slider, a test) and
 * must not tune every prompt said afterwards.
 */
export function profileFor(emotion: Emotion, pref: VoicePref = 'female'): Prosody {
  const p = PROFILES[emotion]?.[pref] ?? PROFILES.neutral.female;
  return { ...p };
}

/**
 * A key that identifies everything about a profile that changes the sound.
 *
 * The cache keys on it, so "the same words, said urgently" and "the same words,
 * said calmly" are two entries and never play each other's audio.
 */
export function profileKey(p: Prosody): string {
  return `${p.voice}|${p.rate}|${p.pitchSemitones}|${p.volume}|${p.gapMs}`;
}

/** True for a voice the app bundles; guards profile tables against typos. */
export function isBundledVoice(id: VoiceId): boolean {
  return Object.prototype.hasOwnProperty.call(VOICES, id);
}
