/**
 * WSOLA pitch shifting and time stretching for the sound engine.
 *
 * ## Why this exists
 *
 * The synthesizer speaks with one pitch per voice and no pitch control — a
 * neural vocoder that only knows *how fast*. But pitch is one of the loudest
 * emotional signals a voice has: urgency rises, calm falls, a warning sits
 * above a reassurance. A sound engine that can only change speed can only
 * sound hurried or sluggish, never *afraid* or *soothing*.
 *
 * So the engine adjusts pitch on the waveform, after synthesis. The algorithm
 * is WSOLA (waveform-similarity overlap-add): stretch time with overlap-add,
 * choosing each frame's position by cross-correlation so neighbouring frames
 * line up in phase instead of beating against each other; then pitch shifting
 * is resampling (pitch up, time down) followed by a stretch that restores the
 * duration. It is the standard tool for speech because speech is
 * quasi-periodic — the correlation search finds the pitch period and glues on
 * it.
 *
 * ## The bounds are part of the design
 *
 * ±3 semitones (a factor of ~1.19) is the useful range: past that WSOLA on a
 * single voice starts to sound processed, and an emotion that needs more than
 * that needs a different *voice*, which is what the voice styles are for. The
 * clamping lives here, at the DSP, so every caller can ask for what it means
 * and trust the result to be safe to play.
 */

/** The useful range of the shifter, in semitones. Clamped, not validated. */
export const MAX_SEMITONES = 3;

function clampSemitones(semitones: number): number {
  return Math.max(-MAX_SEMITONES, Math.min(MAX_SEMITONES, semitones));
}

/**
 * Resample by linear interpolation.
 *
 * `factor` > 1 stretches: the output has `factor` times as many samples and
 * plays at the same volume with every frequency divided by `factor`. Cheap and
 * close to transparent at these ratios — the interpolation error is far below
 * the vocoder's own noise floor.
 */
function resample(samples: Float32Array, factor: number): Float32Array {
  if (factor === 1 || samples.length === 0) return samples;
  const outLen = Math.max(1, Math.round(samples.length * factor));
  const out = new Float32Array(outLen);
  const step = 1 / factor;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

/**
 * Change duration by `stretch` (output length ÷ input length) without changing
 * pitch. Output is exactly `round(samples.length * stretch)` samples.
 *
 * Frames of `frame` samples are laid down every `hopS` output samples, taken
 * from positions `hopA = hopS / stretch` apart in the input. Naive overlap-add
 * of neighbouring frames that are slightly out of phase produces the warble
 * known as phasiness; before laying a frame down, the input position is nudged
 * within ±`search` samples to the alignment that best matches the frame before
 * it (normalized cross-correlation over the overlap). That is the whole of
 * WSOLA, and it is why speech survives this.
 *
 * The search is coarse-to-fine: every fourth lag first, then sample-by-sample
 * around the best of those. The correlation peak of speech is wide compared to
 * four samples, so the refinement lands on the same alignment as an exhaustive
 * search at roughly a tenth of the work — which matters, because the engine
 * stretches every prompt it speaks on a phone.
 *
 * The window is Hann on both analysis and synthesis, and the result is divided
 * by the accumulated window envelope rather than trusting a hop size to make
 * the windows sum to a constant — exact at the edges either way. The input is
 * padded past its end so the final syllable is fully covered, and the result is
 * cut back to the exact stretched length so the duration invariant holds to the
 * sample.
 */
export function timeStretch(samples: Float32Array, stretch: number, frame = 1024, search = 384): Float32Array {
  if (stretch === 1 || samples.length === 0) return samples;
  const targetLen = Math.max(1, Math.round(samples.length * stretch));
  if (samples.length < frame) {
    // Too short to frame; resampling is all that is left to say about it.
    return resample(samples, stretch);
  }
  const hopS = Math.max(1, Math.round(frame / 4));
  const hopA = Math.max(1, Math.round(hopS / stretch));

  // The end pad exists so the last real samples are covered by a full frame
  // even though frames stop at `length - frame`.
  const pad = frame + search;
  const input = new Float32Array(samples.length + pad);
  input.set(samples);

  const outLen = targetLen + frame;
  const out = new Float32Array(outLen);
  const weight = new Float32Array(outLen);
  const window = new Float32Array(frame);
  for (let i = 0; i < frame; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame);
  // The region consecutive frames blend over — the part that must line up.
  const overlap = frame - hopS;

  /** Correlation between the previous frame's tail and a candidate's head. */
  const score = (prevStart: number, cand: number, stride: number): number => {
    let corr = 0;
    for (let i = 0; i < overlap; i += stride) {
      corr += input[prevStart + hopS + i] * input[cand + i];
    }
    return corr;
  };

  let outPos = 0;
  let inPos = 0;
  let prevStart = -1;
  while (inPos + frame < input.length && outPos + frame <= outLen) {
    const base = inPos;
    let best = base;
    if (prevStart >= 0) {
      const coarse = 4;
      let bestScore = -Infinity;
      for (let d = -search; d <= search; d += coarse) {
        const cand = base + d;
        if (cand < 0 || cand + frame > input.length) continue;
        const s = score(prevStart, cand, coarse);
        if (s > bestScore) {
          bestScore = s;
          best = cand;
        }
      }
      const fineFrom = Math.max(0, best - coarse);
      const fineTo = Math.min(input.length - frame, best + coarse);
      for (let cand = fineFrom; cand <= fineTo; cand += 1) {
        const s = score(prevStart, cand, 1);
        if (s > bestScore) {
          bestScore = s;
          best = cand;
        }
      }
    }
    for (let i = 0; i < frame; i += 1) {
      const w = window[i];
      out[outPos + i] += input[best + i] * w;
      weight[outPos + i] += w;
    }
    prevStart = best;
    outPos += hopS;
    inPos += hopA;
  }

  const result = new Float32Array(targetLen);
  for (let i = 0; i < targetLen && i < outLen; i += 1) {
    result[i] = weight[i] > 1e-6 ? out[i] / weight[i] : 0;
  }
  return result;
}

/**
 * Shift pitch by `semitones` keeping the duration.
 *
 * Down (negative) is the calm end: resample *up* (longer, lower), then stretch
 * back down to the original length. Up (positive) is the urgent end. The
 * duration held is the invariant tests check — a driver hears the same prompt
 * at the same pace whatever its emotional colour.
 */
export function pitchShift(samples: Float32Array, semitones: number): Float32Array {
  const s = clampSemitones(semitones);
  if (s === 0 || samples.length === 0) return samples;
  const ratio = 2 ** (s / 12);
  // Resample by 1/ratio: pitch goes up by `ratio`, duration shrinks by it.
  const pitched = resample(samples, 1 / ratio);
  // Stretch back so the prompt lasts exactly as long as it did.
  return timeStretch(pitched, ratio);
}
