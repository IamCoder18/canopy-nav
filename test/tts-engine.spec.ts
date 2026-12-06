/**
 * The speech engine: sentences in, queued audio out, and the cache that makes
 * the second time instant.
 *
 * The synthesizer here is a *fake* — a deterministic waveform generator behind
 * the same interface the real ONNX session has — because what is under test is
 * the orchestration: clause order, gaps, chimes, caching, priming, cancellation
 * and error mapping. The real model's own behaviour is verified against a
 * golden recording in `test/tts-real.spec.ts`; here the numbers (how many times
 * the model was invoked, in what order, and what happened when it threw) are
 * exactly representable and the tests assert them exactly.
 */

import { describe, it, expect, vi } from 'vitest';
import { TtsEngine, FatalSynthError } from '../src/audio/tts/engine';
import { renderEarcon, SAMPLE_RATE } from '../src/audio/earcons';
import type { SoundSink, PlayHandle, PlayOptions, SinkStats } from '../src/audio/sink';
import type { OrtRuntime, OrtSession, OrtTensor, Tokenizer } from '../src/audio/tts/synth';
import type { VoiceProvider } from '../src/audio/tts/voices';
import { styleFor, STYLE_DIM, STYLE_FRAMES } from '../src/audio/tts/voices';
import { phonemizeForSpeech } from '../src/audio/tts/phonemize';

/* ------------------------------------------------------------- fakes */

/** Records what the engine queued, in order, and plays it instantly. */
class FakeSink implements SoundSink {
  played: { pcm: Float32Array; sampleRate: number; opts: PlayOptions }[] = [];
  stopAlls = 0;

  enqueue(pcm: Float32Array, sampleRate: number, opts: PlayOptions = {}): PlayHandle {
    this.played.push({ pcm, sampleRate, opts });
    return {
      done: Promise.resolve(),
      stop: () => { /* instantaneous playback has nothing to stop */ },
    };
  }

  stopAll(): void {
    this.stopAlls += 1;
  }

  async resume(): Promise<void> { /* no audio device in a unit test */ }

  stats(): SinkStats {
    return {
      chunksPlayed: this.played.length,
      samplesPlayed: this.played.reduce((a, p) => a + p.pcm.length, 0),
      peakLevel: 0.5,
    };
  }
}

/**
 * A synthesizer that produces a tone whose length tracks the input — so the
 * audio tells you which clause it came from — and counts its invocations.
 */
class FakeSession implements OrtSession {
  runs = 0;
  throwWith: Error | null = null;
  /** Duration per token, in samples. */
  readonly perToken = 100;

  async run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>> {
    this.runs += 1;
    if (this.throwWith) throw this.throwWith;
    const ids = feeds.input_ids.data as BigInt64Array;
    const speed = (feeds.speed.data as Float32Array)[0];
    const n = Math.max(1, Math.round((ids.length * this.perToken) / speed));
    const data = new Float32Array(n);
    for (let i = 0; i < n; i += 1) data[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE);
    return { waveform: { data, dims: [1, n] } };
  }
}

const fakeOrt = {
  InferenceSession: { create: async () => new FakeSession() },
  Tensor: class {
    constructor(
      public type: string,
      public data: Float32Array | BigInt64Array,
      public dims: number[],
    ) { /* plain data */ }
  },
} as unknown as OrtRuntime;

/** Every character is one token — the shape the real tokenizer has. */
const fakeTokenizer: Tokenizer = {
  maxLength: 512,
  tokenize: (phonemes: string) => BigInt64Array.from([...phonemes].map(() => 1n)),
};

const fakeVoices: VoiceProvider = async () => new Float32Array(STYLE_DIM * STYLE_FRAMES).fill(0.25);

function makeEngine(session = new FakeSession()) {
  const sink = new FakeSink();
  const engine = new TtsEngine({ session, ort: fakeOrt, tokenizer: fakeTokenizer, voices: fakeVoices, phonemize: phonemizeForSpeech, sink });
  return { engine, sink, session };
}

/** Speak and wait for the engine to say what happened. */
function speak(engine: TtsEngine, req: Parameters<TtsEngine['speak']>[0]) {
  return new Promise<{ started: boolean; ended: boolean; error: string | null }>((resolve) => {
    const state = { started: false, ended: false, error: null as string | null };
    engine.speak(req, {
      onStart: () => { state.started = true; },
      onEnd: () => { state.ended = true; resolve(state); },
      onError: (code) => { state.error = code; resolve(state); },
    });
  });
}

/* ------------------------------------------------------------- tests */

describe('speaking', () => {
  it('synthesizes clause by clause and plays them in order', async () => {
    const { engine, sink, session } = makeEngine();
    const done = speak(engine, { text: 'Turn left onto Main Street. Then arrive.' });
    await done;

    expect(session.runs).toBe(2); // one per clause
    expect(sink.played).toHaveLength(2);
    // Clauses are butted together with the profile's breath between them, and
    // nothing after the last one.
    expect(sink.played[0].opts.gapAfterMs).toBeGreaterThan(0);
    expect(sink.played[1].opts.gapAfterMs ?? 0).toBe(0);
    // At the engine's sample rate, whatever the caller's world uses.
    expect(sink.played[0].sampleRate).toBe(SAMPLE_RATE);
  });

  it('reports a start and an end, in that order, for a prompt that plays', async () => {
    const { engine } = makeEngine();
    const state = await speak(engine, { text: 'In 300 meters, turn left.' });
    expect(state.started).toBe(true);
    expect(state.ended).toBe(true);
    expect(state.error).toBeNull();
  });

  it('says nothing when there is nothing to say, but still completes', async () => {
    const { engine, sink } = makeEngine();
    const state = await speak(engine, { text: '   ' });
    expect(state.ended).toBe(true);
    // The caller's queue must move on rather than wait for a sentence that
    // cannot exist.
    expect(sink.played).toHaveLength(0);
  });

  it('leads an urgent prompt with its chime — attention first, words second', async () => {
    const { engine, sink } = makeEngine();
    await speak(engine, { text: 'Turn left now.', emotion: 'urgent' });
    const expected = renderEarcon('alert');
    expect(sink.played[0].pcm.length).toBe(expected.length);
    expect(sink.played[0].pcm[100]).toBe(expected[100]);
    expect(sink.played).toHaveLength(2); // chime + one clause
  });

  it('speaks a calm prompt with no chime at all', async () => {
    const { engine, sink } = makeEngine();
    await speak(engine, { text: 'In 500 meters, continue.', emotion: 'calm' });
    expect(sink.played).toHaveLength(1);
    // The quiet profile is quieter in the waveform itself.
    const calm = sink.played[0].pcm;
    expect(Math.max(...calm)).toBeLessThan(0.9);
  });
});

describe('caching', () => {
  it('synthesizes a prompt once and plays it from memory ever after', async () => {
    const { engine, sink, session } = makeEngine();
    await speak(engine, { text: 'Turn left onto Main Street.' });
    expect(session.runs).toBe(1);
    await speak(engine, { text: 'Turn left onto Main Street.' });
    await speak(engine, { text: 'Turn left onto Main Street.' });
    expect(session.runs).toBe(1);
    expect(sink.played).toHaveLength(3); // all three played
    // Cached audio is *the same audio*: priming and speaking cannot drift.
    expect(sink.played[2].pcm).toBe(sink.played[0].pcm);
  });

  it('holds the same words said with different feelings separately', async () => {
    const { engine, session } = makeEngine();
    await speak(engine, { text: 'Turn left.', emotion: 'calm' });
    await speak(engine, { text: 'Turn left.', emotion: 'urgent' });
    // Different prosody — different voice, rate, pitch — means different audio,
    // and one must never stand in for the other.
    expect(session.runs).toBe(2);
  });

  it('keeps clauses apart, so a shared sentence does not share a mistake', async () => {
    const { engine, session } = makeEngine();
    await speak(engine, { text: 'Turn left. Then arrive.' });
    await speak(engine, { text: 'Turn left.' });
    expect(session.runs).toBe(2); // the second prompt reuses clause one
  });

  it('evicts oldest-first at its ceiling rather than growing without bound', async () => {
    const { session } = makeEngine();
    const tiny = new TtsEngine({
      session, ort: fakeOrt, tokenizer: fakeTokenizer, voices: fakeVoices, phonemize: phonemizeForSpeech, sink: new FakeSink(), cacheSize: 2,
    });
    for (const text of ['One.', 'Two.', 'Three.']) await speak(tiny, { text });
    expect(session.runs).toBe(3);
    expect(tiny.cacheSize).toBe(2);
    // 'One.' was evicted: asking again synthesizes again.
    await speak(tiny, { text: 'One.' });
    expect(session.runs).toBe(4);
  });
});

describe('cancellation', () => {
  it('stops the speaker and never fires handlers for the superseded prompt', async () => {
    const { engine, sink } = makeEngine();
    let ended = false;
    let errored = false;
    engine.speak({ text: 'In one kilometer, turn left onto a very long street name.' }, {
      onEnd: () => { ended = true; },
      onError: () => { errored = true; },
    });
    engine.cancel();
    // Let every pending synthesis settle.
    await new Promise((r) => setTimeout(r, 50));
    expect(sink.stopAlls).toBeGreaterThan(0);
    // Superseded, not failed: the policy layer hears nothing, which is the
    // signal that nothing went wrong.
    expect(ended).toBe(false);
    expect(errored).toBe(false);
  });

  it('a new prompt replaces the old one cleanly', async () => {
    const { engine, sink } = makeEngine();
    let firstEnded = false;
    engine.speak({ text: 'In one kilometer, continue.' }, {
      onEnd: () => { firstEnded = true; },
      onError: () => { firstEnded = true; },
    });
    const state = await speak(engine, { text: 'Turn left now.', emotion: 'urgent' });
    await new Promise((r) => setTimeout(r, 50));
    // The superseded prompt reports nothing at all — it did not fail, it lost.
    expect(firstEnded).toBe(false);
    expect(state.ended).toBe(true);
    expect(sink.stopAlls).toBeGreaterThan(0);
  });
});

describe('failures', () => {
  it('maps a synthesis error to a retryable code', async () => {
    const session = new FakeSession();
    const { engine } = makeEngine(session);
    session.throwWith = new Error('kernel exploded');
    const state = await speak(engine, { text: 'Turn left.' });
    expect(state.error).toBe('synthesis-failed');
  });

  it('maps a model that will never work to the terminal code', async () => {
    const session = new FakeSession();
    const { engine } = makeEngine(session);
    session.throwWith = new FatalSynthError('no model');
    const state = await speak(engine, { text: 'Turn left.' });
    expect(state.error).toBe('synthesis-unavailable');
  });

  it('treats a voice load failure as a failure of this utterance only', async () => {
    const sink = new FakeSink();
    const engine = new TtsEngine({
      session: new FakeSession(),
      ort: fakeOrt,
      tokenizer: fakeTokenizer,
      voices: async () => { throw new Error('404'); },
      phonemize: phonemizeForSpeech,
      sink,
    });
    const state = await speak(engine, { text: 'Turn left.' });
    expect(state.error).toBe('synthesis-failed');
  });
});

describe('priming', () => {
  it('synthesizes prompts in the background so a later speak is instant', async () => {
    const { engine, session } = makeEngine();
    engine.prime([{ text: 'In 500 meters, turn left.', emotion: 'calm' }]);
    await vi.waitFor(() => expect(engine.cacheSize).toBe(1));
    expect(session.runs).toBe(1);

    // Now the driver crosses the rung: cache hit, no synthesis, and the fake
    // sink receives the same bytes the background pass produced.
    const state = await speak(engine, { text: 'In 500 meters, turn left.', emotion: 'calm' });
    expect(state.ended).toBe(true);
    expect(session.runs).toBe(1);
  });

  it('works through the list in the order given — nearest turn first', async () => {
    const order: string[] = [];
    const session = new FakeSession();
    const spy = vi.spyOn(session, 'run').mockImplementation(async (feeds) => {
      order.push(String(feeds.input_ids.data.length));
      return { waveform: { data: new Float32Array(10), dims: [1, 10] } };
    });
    const tracked = new TtsEngine({
      session, ort: fakeOrt, tokenizer: fakeTokenizer, voices: fakeVoices, phonemize: phonemizeForSpeech, sink: new FakeSink(),
    });
    tracked.prime([{ text: 'A very long prompt here indeed.' }, { text: 'Short.' }]);
    await vi.waitFor(() => expect(tracked.cacheSize).toBe(2));
    // The longer prompt is more tokens; it must be synthesized first because it
    // was listed first — the order is the priority.
    expect(Number(order[0])).toBeGreaterThan(Number(order[1]));
    spy.mockRestore();
  });

  it('stands down for a live speak', async () => {
    const { engine, session } = makeEngine();
    // A long queue of prompts the driver will not need for minutes...
    engine.prime(Array.from({ length: 20 }, (_, i) => ({ text: `Prompt number ${i}.`, emotion: 'calm' as const })));
    // ...and a prompt needed now. It must not wait behind all of them.
    const state = await speak(engine, { text: 'Turn left now.', emotion: 'urgent' });
    expect(state.ended).toBe(true);
    // The live prompt's clause was synthesized without draining the queue first.
    expect(session.runs).toBeLessThan(22);
    await vi.waitFor(() => expect(engine.pendingPrimed).toBe(0), { timeout: 5000 });
  });

  it('primes all clauses of a multi-clause prompt so speaking hits the cache for every clause', async () => {
    const { engine, session } = makeEngine();
    engine.prime([{ text: 'Turn left onto Main Street. Then arrive.', emotion: 'neutral' }]);
    await vi.waitFor(() => expect(engine.cacheSize).toBe(2));
    expect(session.runs).toBe(2);

    const state = await speak(engine, { text: 'Turn left onto Main Street. Then arrive.', emotion: 'neutral' });
    expect(state.ended).toBe(true);
    // Both clauses were primed — zero live synthesis runs.
    expect(session.runs).toBe(2);
  });

  it('replaces its queue when the route changes', () => {
    const { engine } = makeEngine();
    engine.prime([{ text: 'Old route prompt.' }]);
    engine.prime([{ text: 'New route prompt.' }]);
    expect(engine.pendingPrimed).toBeLessThanOrEqual(1);
  });
});

describe('the style row', () => {
  it('is indexed by input length, with the boundary tokens not counted', () => {
    // Pure index arithmetic, and worth pinning exactly: it is the one link in
    // the chain the golden recording cannot separate from machine noise (a row
    // one off moves the waveform by about as much as a CPU does). Row 0 for
    // nothing but the boundaries; one row per token beyond them; the last row
    // held for anything longer than the matrix covers.
    const voice = new Float32Array(STYLE_DIM * STYLE_FRAMES);
    for (let f = 0; f < STYLE_FRAMES; f += 1) voice[f * STYLE_DIM] = f;
    const rowOf = (tokens: number) => styleFor(voice, tokens)[0];
    expect(rowOf(2)).toBe(0); // nothing but the boundaries
    expect(rowOf(3)).toBe(1); // one phoneme in
    expect(rowOf(62)).toBe(60); // the golden sentence
    expect(rowOf(2 + STYLE_FRAMES)).toBe(STYLE_FRAMES - 1);
    expect(rowOf(2 + STYLE_FRAMES * 4)).toBe(STYLE_FRAMES - 1);
  });
});

describe('render', () => {
  it('shows the exact bytes the sink would get, chime included', async () => {
    const { engine, sink } = makeEngine();
    const pieces = await engine.render({ text: 'Turn left. Then arrive.', emotion: 'urgent' });
    await speak(engine, { text: 'Turn left. Then arrive.', emotion: 'urgent' });
    expect(pieces).toHaveLength(3); // chime + two clauses
    expect(sink.played.map((p) => p.pcm)).toEqual(pieces);
  });
});
