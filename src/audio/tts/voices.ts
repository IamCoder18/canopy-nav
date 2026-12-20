/**
 * The voices, and the prosody styles that make them sound like someone.
 *
 * ## What a "voice" is in this engine
 *
 * Not audio. Each voice is a 510×256 matrix of style vectors — one per
 * possible length of input — and the synthesizer reads the row that matches the
 * length of what it is about to say. That row is the *style*: the pitch
 * contour, the pacing, the timbre that make the same words from Bella sound
 * urgent and from Heart sound warm. It is 522 kB of numbers instead of minutes
 * of recordings, which is why the app can afford six voices offline.
 *
 * ## Why blending is here
 *
 * The style row is just a vector, so two voices can be mixed before synthesis —
 * 70% Heart and 30% Bella speaks warm-but-decided, which no recording of either
 * voice alone would say. The engine's emotion profiles use single voices by
 * default because blending is a spice, not a meal; the primitive exists so the
 * profiles *can* express "reassuring but firm" and so the difference is a
 * weighted average a test can check, not a claim about listening.
 */

import type { Dialect } from './phonemize';

/** The voices bundled in `public/tts/kokoro/voices/` (see tools/fetch-tts.mjs). */
export type VoiceId = 'af_heart' | 'af_bella' | 'af_nicole' | 'am_michael' | 'am_fenrir' | 'bf_emma';

export interface VoiceInfo {
  id: VoiceId;
  dialect: Dialect;
  gender: 'female' | 'male';
  /** What this voice is *for*, in the words of its graded evaluation. */
  character: string;
}

export const VOICES: Record<VoiceId, VoiceInfo> = {
  af_heart: { id: 'af_heart', dialect: 'en-us', gender: 'female', character: 'warm, expressive — the default' },
  af_bella: { id: 'af_bella', dialect: 'en-us', gender: 'female', character: 'fiery, energetic — the urgent one' },
  af_nicole: { id: 'af_nicole', dialect: 'en-us', gender: 'female', character: 'clear, even — the neutral one' },
  am_michael: { id: 'am_michael', dialect: 'en-us', gender: 'male', character: 'calm male' },
  am_fenrir: { id: 'am_fenrir', dialect: 'en-us', gender: 'male', character: 'energetic male' },
  bf_emma: { id: 'bf_emma', dialect: 'en-gb', gender: 'female', character: 'British female' },
};

/** Style matrices are float32, 256 wide, 510 rows. */
export const STYLE_DIM = 256;
export const STYLE_FRAMES = 510;

/**
 * Load a voice's style matrix. Injected rather than fetched here so tests can
 * supply the bytes from disk and the browser can supply them from the APK's
 * assets — the same numbers either way.
 */
export type VoiceProvider = (id: VoiceId) => Promise<Float32Array>;

/** The browser's provider: the voices shipped inside the app. */
export function createFetchVoiceProvider(baseUrl = './tts/kokoro/voices/'): VoiceProvider {
  const cache = new Map<VoiceId, Promise<Float32Array>>();
  return (id) => {
    let p = cache.get(id);
    if (!p) {
      p = (async () => {
        const res = await fetch(`${baseUrl}${id}.bin`);
        if (!res.ok) throw new Error(`voice ${id}: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const floats = new Float32Array(buf);
        if (floats.length !== STYLE_DIM * STYLE_FRAMES) {
          throw new Error(`voice ${id}: expected ${STYLE_DIM * STYLE_FRAMES} floats, got ${floats.length}`);
        }
        return floats;
      })();
      cache.set(id, p);
      // Never cache a rejection: a transient fetch failure must not make the
      // voice permanently unavailable for the life of the page.
      p.catch(() => {
        if (cache.get(id) === p) cache.delete(id);
      });
    }
    return p;
  };
}

/**
 * The style row for a given input length, ready for the model.
 *
 * The index is the number of tokens minus the two boundary tokens the
 * tokenizer adds — a longer sentence uses a later row. Inputs longer than the
 * matrix has rows for use the last one: past ~500 tokens the model is being
 * asked to say something no navigation prompt ever says.
 */
export function styleFor(voice: Float32Array, tokenCount: number): Float32Array {
  const frame = Math.min(Math.max(tokenCount - 2, 0), STYLE_FRAMES - 1);
  return voice.slice(frame * STYLE_DIM, frame * STYLE_DIM + STYLE_DIM);
}

/** One layer of a blend: a style row and its weight. Weights are normalized. */
export interface StyleLayer {
  style: Float32Array;
  weight: number;
}

/**
 * Weighted mix of style rows — the "warm but firm" primitive.
 *
 * Straight linear interpolation in style space: the synthesizer treats the row
 * as a conditioning vector, so the mix is a real mix and not a crossfade of two
 * audio signals (which would sound like two people talking at once).
 */
export function blendStyles(layers: StyleLayer[]): Float32Array {
  if (layers.length === 0) throw new Error('blendStyles: no layers');
  const out = new Float32Array(STYLE_DIM);
  let total = 0;
  for (const l of layers) total += Math.max(0, l.weight);
  if (total <= 0) throw new Error('blendStyles: weights sum to zero');
  for (const l of layers) {
    const w = Math.max(0, l.weight) / total;
    if (l.style.length !== STYLE_DIM) throw new Error('blendStyles: wrong style width');
    for (let i = 0; i < STYLE_DIM; i += 1) out[i] += l.style[i] * w;
  }
  return out;
}
