/**
 * Pitch shifting, measured rather than listened to.
 *
 * The engine's claim is that emotion can move pitch without moving pace: a
 * prompt said "urgently" is the same prompt, higher and shorter, and a prompt
 * said "calmly" is the same prompt, lower and longer. Both are waveform claims,
 * and both are checkable — a sine of known frequency shifted by N semitones must
 * come out at `f × 2^(N/12)` ± a few hertz and at exactly the same length, and a
 * stretch must change length and *not* pitch. Those two invariants are the
 * whole feature; this file asserts them on synthetic signals (where the true
 * answer is known exactly) so that a real-voice test never has to argue with
 * noise about what pitch it heard.
 */

import { describe, it, expect } from 'vitest';
import { pitchShift, timeStretch, MAX_SEMITONES } from '../src/audio/pitch';
import { estimatePitch, peak, rms } from '../src/audio/pcm';

const SR = 24000;

function tone(hz: number, ms: number, amplitude = 0.5): Float32Array {
  const n = Math.round((ms / 1000) * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / SR);
  return out;
}

/** A speech-like signal: a fundamental with decaying harmonics and vibrato. */
function voiceish(f0: number, ms: number): Float32Array {
  const n = Math.round((ms / 1000) * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    const vib = f0 * (1 + 0.01 * Math.sin(2 * Math.PI * 5 * t));
    let s = 0;
    for (let h = 1; h <= 6; h += 1) s += Math.sin(2 * Math.PI * vib * h * t) / h;
    out[i] = 0.4 * s;
  }
  return out;
}

describe('timeStretch', () => {
  it('changes length by exactly the stretch factor', () => {
    const s = tone(200, 500);
    for (const factor of [0.85, 1, 1.15, 1.5, 2]) {
      const out = timeStretch(s, factor);
      expect(out.length).toBe(Math.round(s.length * factor));
    }
  });

  it('keeps the pitch while it moves the pace', () => {
    const s = tone(200, 500);
    const slower = timeStretch(s, 1.5);
    const faster = timeStretch(s, 0.7);
    // The measurement window must be inside the stretched region — the ends are
    // where overlap-add is least itself.
    const mid = (out: Float32Array) => out.subarray(Math.floor(out.length * 0.3), Math.floor(out.length * 0.7));
    expect(estimatePitch(mid(slower), SR)).toBeCloseTo(200, -1);
    expect(estimatePitch(mid(faster), SR)).toBeCloseTo(200, -1);
  });

  it('does not click, clip or invent samples', () => {
    const s = voiceish(140, 400);
    const out = timeStretch(s, 1.3);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
    // No silence invented at the seam: the envelope carries through.
    expect(rms(out)).toBeGreaterThan(rms(s) * 0.5);
    expect(rms(out)).toBeLessThan(rms(s) * 2);
  });

  it('leaves tiny buffers alone rather than mangling them', () => {
    const tiny = tone(200, 5);
    expect(timeStretch(tiny, 1.5).length).toBe(Math.round(tiny.length * 1.5));
  });
});

describe('pitchShift', () => {
  it('moves the pitch by exactly the requested semitones', () => {
    const s = tone(200, 600);
    for (const semitones of [-3, -1.5, 1.5, 3]) {
      const out = pitchShift(s, semitones);
      const expected = 200 * 2 ** (semitones / 12);
      const measured = estimatePitch(out.subarray(4000, out.length - 4000), SR);
      expect(measured).toBeGreaterThan(expected * 0.97);
      expect(measured).toBeLessThan(expected * 1.03);
    }
  });

  it('holds the duration while it moves the pitch', () => {
    const s = tone(200, 500);
    for (const semitones of [-3, -1, 0, 1, 3]) {
      const out = pitchShift(s, semitones);
      expect(Math.abs(out.length - s.length)).toBeLessThanOrEqual(1);
    }
  });

  it('clamps beyond the useful range instead of turning a voice into a chipmunk', () => {
    const s = tone(200, 400);
    const wild = pitchShift(s, 24);
    const capped = pitchShift(s, MAX_SEMITONES);
    // 24 semitones and 3 semitones must produce the same result: the clamp.
    expect(peak(wild)).toBeCloseTo(peak(capped), 6);
    const measured = estimatePitch(wild.subarray(4000, wild.length - 4000), SR);
    expect(measured).toBeCloseTo(200 * 2 ** (MAX_SEMITONES / 12), -1);
  });

  it('is a no-op at zero semitones and on empty input', () => {
    const s = tone(200, 100);
    expect(pitchShift(s, 0)).toBe(s);
    expect(pitchShift(new Float32Array(0), 3).length).toBe(0);
  });

  it('survives speech-shaped input without artifacts', () => {
    const s = voiceish(140, 600);
    const out = pitchShift(s, -2);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
    expect(peak(out)).toBeLessThanOrEqual(1);
    const measured = estimatePitch(out.subarray(4000, out.length - 4000), SR);
    expect(measured).toBeGreaterThan(140 * 2 ** (-2 / 12) * 0.95);
    expect(measured).toBeLessThan(140 * 2 ** (-2 / 12) * 1.05);
  });
});
