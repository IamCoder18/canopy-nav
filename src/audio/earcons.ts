/**
 * Earcons: the small synthesized sounds that stand beside speech.
 *
 * ## Why these are generated and not recorded
 *
 * A navigation app needs three or four sounds — a chime before an urgent
 * instruction, a warning, an arrival flourish, a soft note before a reroute —
 * and every one of them can be written as a few decaying sine partials. So they
 * are: no audio files to bundle, no decoder to wait for, and the *same* bytes on
 * every device because the math is the samples. It also makes them testable in
 * the exact way a recording is not: a test can assert the pitch, the decay, the
 * duration and the absence of clipping without a speaker.
 *
 * ## What they are for
 *
 * The chime buys attention *before* the words, which is the difference between
 * "Turn left now" landing in an ear that is ready and landing in conversation.
 * Google Maps plays its two-note chime before every instruction for exactly
 * this reason. These follow the same grammar:
 *
 *  - `alert`  — a quick rising two-note. "Something is about to be said that
 *    you must act on." Precedes urgent prompts.
 *  - `warning` — two short low pulses. Stern, unmistakable, no melody to
 *    ignore. Precedes off-route and safety-critical announcements.
 *  - `arrive` — a slow major arpeggio, warm and resolving. Precedes arrival.
 *  - `reroute` — a soft descending pair. Apologetic without being cute.
 *
 * All are generated at `SAMPLE_RATE` mono, peak below full scale, with
 * fade-out envelopes — silence at the very start and end so splicing one into
 * the speech queue cannot click.
 */

import { fadeEdges, normalizeTo, peak } from './pcm';

/** The engine's sample rate — the synthesizer speaks at 24 kHz, so everything does. */
export const SAMPLE_RATE = 24000;

export type EarconKind = 'alert' | 'warning' | 'arrive' | 'reroute';

/** A note to sound: frequency in Hz, when it starts, how long it lasts. */
interface Note {
  hz: number;
  atMs: number;
  durMs: number;
  /** Relative loudness within the earcon; the whole is normalized after. */
  gain?: number;
  /**
   * Harmonic partials as [multiple, amplitude]. Sine alone sounds like a test
   * tone; a weak second partial is what makes a chime sound like a chime.
   */
  partials?: [number, number][];
}

/**
 * The four earcons, as note lists.
 *
 * Frequencies are drawn from a major pentatonic set (C5 523, D5 587, E5 659,
 * G5 784, A5 880): every interval in the set is consonant, so no sequence of
 * them can sound an alarm — which matters for `arrive` and `reroute`, heard
 * repeatedly over a long trip.
 */
const SCORES: Record<EarconKind, Note[]> = {
  alert: [
    { hz: 659, atMs: 0, durMs: 110, gain: 0.9, partials: [[2, 0.25]] },
    { hz: 880, atMs: 105, durMs: 150, gain: 1, partials: [[2, 0.25]] },
  ],
  warning: [
    { hz: 392, atMs: 0, durMs: 120, gain: 1, partials: [[2, 0.35], [3, 0.12]] },
    { hz: 392, atMs: 180, durMs: 160, gain: 1, partials: [[2, 0.35], [3, 0.12]] },
  ],
  arrive: [
    { hz: 523, atMs: 0, durMs: 220, gain: 0.8, partials: [[2, 0.2]] },
    { hz: 659, atMs: 130, durMs: 220, gain: 0.85, partials: [[2, 0.2]] },
    { hz: 784, atMs: 260, durMs: 380, gain: 1, partials: [[2, 0.2]] },
  ],
  reroute: [
    { hz: 659, atMs: 0, durMs: 150, gain: 0.9, partials: [[2, 0.2]] },
    { hz: 523, atMs: 130, durMs: 240, gain: 0.8, partials: [[2, 0.2]] },
  ],
};

/**
 * Render one earcon to PCM.
 *
 * Each note is its partials with a fast-attack, slow-decay envelope — an
 * exponential tail, because that is how struck things die down and a linear
 * fade sounds like a volume knob. Notes overlap when their scores say so, which
 * is what makes `arrive` roll rather than step.
 */
export function renderEarcon(kind: EarconKind, sampleRate = SAMPLE_RATE): Float32Array {
  const score = SCORES[kind];
  let endMs = 0;
  for (const n of score) endMs = Math.max(endMs, n.atMs + n.durMs);
  const len = Math.ceil(((endMs + 20) / 1000) * sampleRate);
  const out = new Float32Array(len);

  for (const note of score) {
    const start = Math.round((note.atMs / 1000) * sampleRate);
    const dur = Math.round((note.durMs / 1000) * sampleRate);
    const attack = Math.round(0.006 * sampleRate); // 6 ms: instant, but not a click
    const gain = note.gain ?? 1;
    const partials: [number, number][] = note.partials ? [[1, 1], ...note.partials] : [[1, 1]];
    for (let i = 0; i < dur && start + i < out.length; i += 1) {
      const t = i / sampleRate;
      // Exponential decay over the note's life; attack ramp on top.
      const decay = Math.exp((-4 * i) / dur);
      const env = (i < attack ? i / attack : 1) * decay;
      let s = 0;
      for (const [multiple, amp] of partials) s += amp * Math.sin(2 * Math.PI * note.hz * multiple * t);
      out[start + i] += gain * env * s;
    }
  }

  normalizeTo(out, 0.85);
  fadeEdges(out, sampleRate, 6);
  // The assertion is cheap and the failure mode is expensive: an earcon that
  // clips distorts through the car's speakers and sounds broken.
  if (peak(out) > 1) throw new Error(`earcon ${kind} clips`);
  return out;
}
