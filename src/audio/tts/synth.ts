/**
 * The synthesizer core: tokenizer in, waveform out.
 *
 * This is the part that touches the neural model, and it is deliberately
 * small and dumb — no caching, no queueing, no policy. Above it, `engine.ts`
 * decides *when* things are said; `src/nav/voice.ts` decides *whether* they
 * are; here, the only question is "given these phonemes in this style, what
 * does the wave sound like".
 *
 * ## Why the ONNX Runtime is injected
 *
 * The model is the same 92 MB graph in the browser and in the tests, but the
 * runtime that executes it is not: the browser runs `onnxruntime-web` (wasm,
 * or WebGPU where the device has it), the tests run `onnxruntime-node` (native,
 * fast enough to synthesize real prompts inside a unit test). Passing the
 * runtime in keeps the core identical across both — the code under test is the
 * code that ships — and keeps a 20 MB wasm runtime out of the unit-test path.
 *
 * ## The tokenizer is vendored on purpose
 *
 * Kokoro's tokenizer is 115 characters of IPA vocabulary with two boundary
 * tokens wrapped around the input, and a normalizer that strips everything it
 * cannot pronounce. That is thirty lines of code, and reimplementing them here
 * replaces a dependency that would drag a full model-hub library (and its
 * native image decoder) into a navigation app. `test/tts-real.spec.ts` pins the
 * output against the reference implementation token for token.
 */

import { STYLE_DIM } from './voices';

/** Everything speaks at 24 kHz — the model's native rate. */
export const SAMPLE_RATE = 24000;

/* ------------------------------------------------------- tokenizer */

/**
 * Phonemes to token ids.
 *
 * Built from the model's own `tokenizer.json` at load time, so the vocabulary
 * can never drift from the weights it was trained against.
 */
export interface Tokenizer {
  tokenize(phonemes: string): BigInt64Array;
  readonly maxLength: number;
}

/** The shape of the model's own `tokenizer.json`, as shipped with the weights. */
export interface TokenizerJson {
  normalizer: { pattern: { Regex: string } };
  model: { vocab: Record<string, number> };
  tokenizer_config?: { model_max_length?: number };
}

/**
 * Compile a tokenizer from its JSON.
 *
 * Two steps, matching the reference implementation exactly: strip every
 * character the normalizer's allow-list rejects, then map the rest character by
 * character, unknown to the boundary token. The input is wrapped in the two
 * boundary tokens, which is what tells the model where speech starts and stops
 * — and what `styleFor` subtracts when picking the style row.
 */
export function createTokenizer(json: TokenizerJson): Tokenizer {
  const vocab = json.model.vocab;
  const unk = vocab['$'] ?? 0;
  const maxLength = json.tokenizer_config?.model_max_length ?? 512;
  // The normalizer's regex is a single character class — `[^<allow-list>]` —
  // that *removes* everything outside the vocabulary. Lift its middle and ask
  // the same question positively: is this character speakable? Kept a character
  // class rather than an alternation because the list contains `(`, `)` and
  // friends that mean different things outside one.
  const inner = json.normalizer.pattern.Regex.replace(/^\[\^/, '').replace(/\]$/, '');
  const allow = new RegExp(`^[${inner}]$`);
  return {
    maxLength,
    tokenize(phonemes: string): BigInt64Array {
      const ids: number[] = [unk];
      for (const ch of phonemes) {
        // The normalizer's job: characters the vocabulary cannot represent are
        // dropped rather than spoken as their unk token mid-word.
        if (!allow.test(ch)) continue;
        const id = vocab[ch];
        ids.push(id === undefined ? unk : id);
      }
      // The closing boundary survives truncation: it is what tells the model
      // where speech *stops*, and a prompt cut mid-way without it is cut
      // mid-sentence. Two slots are therefore reserved for the boundaries and
      // only the phonemes between them are truncated.
      const content = ids.slice(1, Math.max(1, maxLength - 1));
      return BigInt64Array.from([unk, ...content, unk].map(BigInt));
    },
  };
}

/* --------------------------------------------------------- runtime */

/** The slice of ONNX Runtime this engine uses, injected per environment. */
export interface OrtRuntime {
  InferenceSession: {
    create(source: Uint8Array, options?: unknown): Promise<OrtSession>;
  };
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => OrtTensor;
}

export interface OrtTensor {
  /** Element type as the runtime names it: 'int64', 'float32'. */
  type: string;
  data: Float32Array | BigInt64Array;
  dims: number[];
}

export interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  /** Stop the session's backing worker, when it has one. Optional: in-process sessions need nothing. */
  terminate?: () => void;
}

/* ------------------------------------------------------- synthesis */

/** What one synthesis call needs. Assembled by the engine, cached by it too. */
export interface SynthRequest {
  ids: BigInt64Array;
  /** Exactly `STYLE_DIM` floats — the style row for this input length. */
  style: Float32Array;
  /** Kokoro's length regulator: > 1 is faster speech with no pitch change. */
  speed: number;
}

/**
 * Run the model. Returns mono float32 at `SAMPLE_RATE`.
 *
 * `speed` is the model's own length control — it changes how long the prompt
 * takes to say, not how high it sounds. Pitch is the engine's job, after this
 * (see `audio/pitch.ts`), because the model has no pitch input at all.
 */
export async function synthesize(session: OrtSession, ort: OrtRuntime, req: SynthRequest): Promise<Float32Array> {
  if (req.style.length !== STYLE_DIM) throw new Error(`synthesize: style must be ${STYLE_DIM} floats`);
  const n = req.ids.length;
  const feeds = {
    input_ids: new ort.Tensor('int64', req.ids, [1, n]),
    style: new ort.Tensor('float32', req.style, [1, STYLE_DIM]),
    speed: new ort.Tensor('float32', Float32Array.from([req.speed]), [1]),
  };
  const out = await session.run(feeds);
  const wave = out.waveform ?? out[Object.keys(out)[0]];
  if (!wave || wave.data.length === 0) throw new Error('synthesize: empty waveform');
  return wave.data as Float32Array;
}
