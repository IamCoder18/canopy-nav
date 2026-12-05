/**
 * PCM utilities for the sound engine.
 *
 * Everything the engine speaks — synthesized speech, the chimes that precede
 * it — is a `Float32Array` of samples in [-1, 1] and a sample rate. This module
 * is the small set of operations on that shape, written as pure functions on
 * arrays so they can be tested without an audio device, a browser, or a phone:
 * the same code that shapes the wave a driver hears is the code the tests
 * measure.
 */

/** Peak absolute amplitude. 0 for silence; 1.0 is digital full scale. */
export function peak(samples: Float32Array): number {
  let p = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const a = Math.abs(samples[i]);
    if (a > p) p = a;
  }
  return p;
}

/** Root-mean-square amplitude — how loud the sample *feels*, not its extremes. */
export function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** Multiply in place. `gain` above 1 can clip; see `normalizeTo`. */
export function applyGain(samples: Float32Array, gain: number): Float32Array {
  for (let i = 0; i < samples.length; i += 1) samples[i] *= gain;
  return samples;
}

/**
 * Scale so the loudest sample lands on `target`, never louder.
 *
 * Used for the mixed pieces (an earcon laid under speech) where the generator
 * knows its own shape but not its final level in the mix.
 */
export function normalizeTo(samples: Float32Array, target = 0.9): Float32Array {
  const p = peak(samples);
  return p > 0 ? applyGain(samples, target / p) : samples;
}

/**
 * In-place fade of the first and last `fadeMs`, so nothing clicks.
 *
 * A PCM buffer that starts mid-waveform produces an audible *tick* at the
 * speaker — the same defect as unplugging a jack with the volume up. Speech
 * arriving from the model starts at a zero crossing often enough by luck and
 * never by design; this makes it by design.
 */
export function fadeEdges(samples: Float32Array, sampleRate: number, fadeMs = 8): Float32Array {
  const fade = Math.min(Math.floor((fadeMs / 1000) * sampleRate), Math.floor(samples.length / 2));
  for (let i = 0; i < fade; i += 1) {
    const w = fade === 0 ? 1 : i / fade;
    samples[i] *= w;
    samples[samples.length - 1 - i] *= w;
  }
  return samples;
}

/**
 * Concatenate with `gapMs` of silence between pieces.
 *
 * The gap is part of the prosody: two sentences without a pause run together
 * into one breathless clause, which is exactly how a hurried voice sounds.
 */
export function joinWithGaps(chunks: Float32Array[], sampleRate: number, gapMs: number): Float32Array {
  const gap = Math.max(0, Math.round((gapMs / 1000) * sampleRate));
  let total = gap * Math.max(0, chunks.length - 1);
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let at = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    out.set(chunks[i], at);
    at += chunks[i].length;
    if (i < chunks.length - 1) at += gap; // already zero
  }
  return out;
}

/**
 * Trim leading and trailing silence, keeping `keepMs` of padding on each side.
 *
 * The model leaves a quarter-second of nothing before "Turn left" and after it;
 * played back to back that padding is dead air between a chime and the words it
 * announces. The padding kept here is deliberate and small — enough to not clip
 * a consonant, short enough that the chime and the sentence feel like one event.
 */
export function trimSilence(samples: Float32Array, sampleRate: number, keepMs = 40, threshold = 0.01): Float32Array {
  const keep = Math.round((keepMs / 1000) * sampleRate);
  let start = 0;
  while (start < samples.length && Math.abs(samples[start]) < threshold) start += 1;
  let end = samples.length;
  while (end > start && Math.abs(samples[end - 1]) < threshold) end -= 1;
  if (start === 0 && end === samples.length) return samples;
  const from = Math.max(0, start - keep);
  const to = Math.min(samples.length, end + keep);
  return samples.slice(from, to);
}

/**
 * Estimate the fundamental frequency of a periodic signal, in Hz.
 *
 * Autocorrelation: the lag at which the signal best matches itself is one
 * period. Three refinements over the naive version, each learned from
 * measuring this engine's own output:
 *
 *  - **Octave errors are the default, not the exception.** A periodic signal
 *    also matches itself at *two* times its period — often slightly better,
 *    because the window is longer — so the strongest correlation reports half
 *    the pitch (measured: a 659 Hz chime reported as 329 Hz). The fix is the
 *    standard one: start from the *shortest* lag whose correlation is within
 *    90% of the best.
 *  - **Lags are whole samples.** At 24 kHz an 880 Hz note is a period of 27.3
 *    samples, so the integer peak can only say 923 Hz or 889 Hz — 5% error on
 *    the number a test is asserting. The peak is therefore refined by fitting
 *    a parabola through its two neighbours, which is exact for a smooth peak
 *    and cheap for anything else.
 *  - **The first period is a range, not a point.** The 90% rule can land one
 *    sample *before* the true peak, so the real peak is the best correlation
 *    within the first period-and-a-half, not the first qualifying lag itself.
 *
 * Bounded to speech fundamentals (60–500 Hz by default) because that is what
 * it is used for — measuring what the engine actually did to the pitch of a
 * voice. Returns 0 when the window is not periodic enough to say.
 */
export function estimatePitch(samples: Float32Array, sampleRate: number, minHz = 60, maxHz = 500): number {
  const minLag = Math.floor(sampleRate / maxHz);
  const maxLag = Math.ceil(sampleRate / minHz);
  if (samples.length < maxLag * 2) return 0;
  // Normalized correlation, so a loud signal does not win by being loud.
  let energy = 0;
  for (let i = 0; i < samples.length; i += 1) energy += samples[i] * samples[i];
  if (energy === 0) return 0;

  const corrAt = (lag: number): number => {
    let corr = 0;
    let lagEnergy = 0;
    for (let i = 0; i + lag < samples.length; i += 1) {
      corr += samples[i] * samples[i + lag];
      lagEnergy += samples[i + lag] * samples[i + lag];
    }
    const denom = Math.sqrt(energy * lagEnergy);
    return denom > 0 ? corr / denom : 0;
  };

  const corrs = new Float64Array(maxLag + 1);
  let bestCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    corrs[lag] = corrAt(lag);
    if (corrs[lag] > bestCorr) bestCorr = corrs[lag];
  }
  // Below 0.3 the "period" is noise; there is no pitch to report.
  if (bestCorr < 0.3) return 0;

  let firstLag = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    if (corrs[lag] >= 0.9 * bestCorr) {
      firstLag = lag;
      break;
    }
  }
  // The true peak is somewhere in the first hump: find it before refining.
  const searchTo = Math.min(maxLag, Math.ceil(firstLag * 1.6));
  let peakLag = firstLag;
  for (let lag = firstLag; lag <= searchTo; lag += 1) {
    if (corrs[lag] > corrs[peakLag]) peakLag = lag;
  }

  // Parabolic refinement through the peak's neighbours.
  let period = peakLag;
  if (peakLag - 1 >= minLag && peakLag + 1 <= maxLag) {
    const c0 = corrs[peakLag - 1];
    const c1 = corrs[peakLag];
    const c2 = corrs[peakLag + 1];
    const denom = c0 - 2 * c1 + c2;
    const delta = denom !== 0 ? 0.5 * (c0 - c2) / denom : 0;
    if (Number.isFinite(delta) && Math.abs(delta) <= 1) period = peakLag + delta;
  }
  return period > 0 ? sampleRate / period : 0;
}
