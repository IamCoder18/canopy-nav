/**
 * PCM operations: the level, the edges, and the joins.
 *
 * Everything the engine plays passes through these functions — a chime is
 * normalized and faded by them, a synthesized clause is trimmed and gained by
 * them — so a defect here is audible in *everything*. They are pure functions
 * on arrays, which is why this file can assert what a speaker would hear
 * without a speaker: peak and RMS are the numbers "too loud" and "too quiet"
 * mean, and the fade and trim tests are the click and the dead-air tests in
 * disguise.
 */

import { describe, it, expect } from 'vitest';
import {
  peak, rms, applyGain, normalizeTo, fadeEdges, joinWithGaps, trimSilence, estimatePitch,
} from '../src/audio/pcm';

const SR = 24000;

/** A pure tone: the simplest signal with a pitch to measure. */
function tone(hz: number, ms: number, amplitude = 0.5, sampleRate = SR): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  return out;
}

describe('levels', () => {
  it('measures peak and RMS for what they are', () => {
    const s = Float32Array.from([0, 0.5, -1, 0.25]);
    expect(peak(s)).toBe(1);
    // sqrt((0 + 0.25 + 1 + 0.0625) / 4)
    expect(rms(s)).toBeCloseTo(Math.sqrt(1.3125 / 4), 6);
    expect(peak(new Float32Array(0))).toBe(0);
    expect(rms(new Float32Array(0))).toBe(0);
  });

  it('gains in place and normalizes to a target without exceeding it', () => {
    const s = Float32Array.from([0.1, -0.2, 0.4]);
    applyGain(s, 2);
    expect([...s]).toEqual([0.2, -0.4, 0.8].map((v) => Math.fround(v)));

    const loud = Float32Array.from([0.1, -0.2, 0.4]);
    normalizeTo(loud, 0.5);
    expect(peak(loud)).toBeCloseTo(0.5, 6);
    // Silence normalizes to itself rather than dividing by zero.
    const silence = new Float32Array(8);
    expect(normalizeTo(silence, 0.5)).toBe(silence);
    expect(peak(silence)).toBe(0);
  });
});

describe('edges', () => {
  it('fades the very first and last sample to zero, so nothing clicks', () => {
    const s = new Float32Array(1000).fill(1);
    fadeEdges(s, SR, 8);
    expect(s[0]).toBe(0);
    expect(s[s.length - 1]).toBe(0);
    // The fade is short: the middle is untouched.
    expect(s[500]).toBe(1);
    // Ramp is monotonic up to full level, not a step.
    expect(s[1]).toBeLessThan(s[5]);
  });

  it('does nothing in the middle of a buffer that is all fade', () => {
    // A 10-sample buffer at 8 ms is 192 samples of fade — capped at half.
    const s = new Float32Array(10).fill(1);
    fadeEdges(s, SR, 8);
    expect(peak(s)).toBeLessThanOrEqual(1);
    expect(s.every((v) => Number.isFinite(v))).toBe(true);
  });
});

describe('joining', () => {
  it('puts exactly the requested silence between clauses', () => {
    const a = tone(200, 50, 0.5);
    const b = tone(300, 50, 0.5);
    const joined = joinWithGaps([a, b], SR, 200);
    // 50 ms + 200 ms gap + 50 ms.
    expect(joined.length).toBe(a.length + Math.round(0.2 * SR) + b.length);
    // The gap is real silence, not noise.
    const gapStart = a.length;
    for (let i = gapStart; i < gapStart + 100; i += 1) expect(joined[i]).toBe(0);
    // And the pieces are where they should be.
    expect(joined[a.length - 1]).toBeCloseTo(a[a.length - 1], 6);
  });

  it('joins one piece unchanged and no pieces into nothing', () => {
    const a = tone(200, 10, 0.5);
    expect(joinWithGaps([a], SR, 500).length).toBe(a.length);
    expect(joinWithGaps([], SR, 500).length).toBe(0);
  });
});

describe('trailing silence', () => {
  it('trims the model\'s padding but keeps a breath around the words', () => {
    const s = new Float32Array(SR); // 1 s
    // Speech from 0.2 s to 0.75 s, silence before and after.
    for (let i = 4800; i < 18000; i += 1) s[i] = 0.5;
    const trimmed = trimSilence(s, SR, 40);
    // 0.55 s of speech plus 40 ms of kept padding on each side.
    expect(trimmed.length).toBeCloseTo(13200 + 2 * 0.04 * SR, -1);
    expect(trimmed[0]).toBe(0); // the kept padding is silence
    expect(peak(trimmed)).toBeCloseTo(0.5, 6);
  });

  it('returns the same buffer when there is nothing to trim', () => {
    // A buffer loud at both edges — a sine starts at zero and would be trimmed
    // by a single sample, which is correct but is not what this asserts.
    const s = new Float32Array(500).fill(0.5);
    expect(trimSilence(s, SR, 40)).toBe(s);
  });

  it('trims an all-silence buffer to (almost) nothing rather than looping forever', () => {
    const s = new Float32Array(1000);
    const trimmed = trimSilence(s, SR, 40);
    expect(trimmed.length).toBeLessThanOrEqual(2 * 0.04 * SR + 1);
  });
});

describe('pitch measurement', () => {
  it('finds the fundamental of a tone', () => {
    expect(estimatePitch(tone(200, 200), SR)).toBeCloseTo(200, 0);
    expect(estimatePitch(tone(120, 200), SR)).toBeCloseTo(120, 0);
  });

  it('says nothing about silence or noise rather than guessing', () => {
    expect(estimatePitch(new Float32Array(5000), SR)).toBe(0);
    const noise = new Float32Array(5000);
    let seed = 42;
    for (let i = 0; i < noise.length; i += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      noise[i] = seed / 2147483648 - 0.5;
    }
    expect(estimatePitch(noise, SR)).toBe(0);
  });
});
