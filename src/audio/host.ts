/**
 * The browser's sound host: where the policy meets real audio.
 *
 * ## What this assembles
 *
 * `src/nav/voice.ts` decides *whether* and *when* to speak and knows nothing
 * about models or speakers. `src/audio/tts/engine.ts` renders sentences and
 * knows nothing about navigation. This module is the wiring between them, and
 * the only place that knows the app runs in a WebView:
 *
 *  - it loads the ONNX Runtime (WebGPU where the device has it, wasm where it
 *    does not) and the 92 MB voice model that ships inside the APK,
 *  - it owns the `AudioContext` through `WebAudioSink`,
 *  - it presents a `SpeechEngine` to the policy layer that is honest about
 *    being *not ready yet* — the model takes a few seconds to load and the
 *    first prompt of a trip arrives during them.
 *
 * ## Why the facade exists
 *
 * The policy layer speaks on the first position tick after Start is pressed;
 * the model is still parsing. Without a place to hold that utterance it would
 * be refused and retried — three refusals and the policy would declare the
 * engine dead, which is exactly the "swallowed every instruction exactly once"
 * defect this codebase has been bitten by before. So the facade accepts the
 * utterance, loads quietly, and speaks it the moment it can. If loading
 * *fails*, the facade says so through `isAvailable()` and the mute button
 * changes to its explaining form instead of promising speech that will never
 * come.
 */

import { setSpeechEngine, type SpeechEngine, type SpeechHandlers } from '../nav/voice';
import { WebAudioSink, type SoundSink } from './sink';
import type { Emotion } from './tts/emotion';
import type { PrimeItem, TtsEngine } from './tts/engine';
import { createTokenizer, type OrtRuntime, type OrtSession, type Tokenizer, type TokenizerJson } from './tts/synth';
import { TTS_BASE, appUrl, fetchJson, fetchBytes } from './tts/ortload';
import { createFetchVoiceProvider } from './tts/voices';

type HostState = 'idle' | 'loading' | 'ready' | 'failed';

/**
 * How the host gets its engine. The browser's boot is `realBoot` below; tests
 * inject one that resolves when they say so, because the interesting behaviour
 * here is the *window* between asking and having, and a test that waited for a
 * real 92 MB model would be testing the model.
 *
 * The boot is handed the host's *sink*: the engine must speak through the same
 * queue the host resumes, measures and cancels, or `level()` and `stats()` would
 * report on a speaker nothing is playing to.
 */
export type BootFn = (sink: SoundSink) => Promise<TtsEngine>;

/**
 * The facade, over a model that is still loading.
 *
 * One utterance at a time, because that is what the policy layer offers it: a
 * newer assertive prompt supersedes the held one and the superseded handlers
 * are never called — it did not fail, it was replaced.
 */
export class SoundHost implements SpeechEngine {
  state: HostState = 'idle';
  private engine: TtsEngine | null = null;
  private readonly sink = new WebAudioSink();
  private readonly bootFn: BootFn;
  private held: { req: { text: string; emotion: Emotion }; handlers: SpeechHandlers } | null = null;
  private primeHeld: PrimeItem[] = [];
  private readonly availabilityListeners = new Set<() => void>();
  private load: Promise<void> | null = null;

  constructor(boot?: BootFn) {
    this.bootFn = boot ?? realBoot;
  }

  /** Begin loading the model. Idempotent; safe to call on every nav start. */
  start(): void {
    if (this.load) return;
    this.state = 'loading';
    this.load = this.boot().catch(() => {
      this.state = 'failed';
      // Clear the cached load promise so a later `start()` retries the boot
      // instead of reusing a permanently-rejected load. (A later *speak*
      // still fails fast while `failed`; `start()` is the retry trigger.)
      this.load = null;
      const held = this.held;
      this.held = null;
      held?.handlers.onError('synthesis-unavailable');
      this.notifyAvailability();
    });
  }

  private async boot(): Promise<void> {
    const engine = await this.bootFn(this.sink);
    this.engine = engine;
    this.state = 'ready';

    const held = this.held;
    this.held = null;
    if (held) engine.speak(held.req, held.handlers);
    if (this.primeHeld.length > 0) {
      engine.prime(this.primeHeld);
      this.primeHeld = [];
    }
    this.notifyAvailability();
  }

  speak(req: { text: string; emotion: Emotion }, handlers: SpeechHandlers): void {
    if (this.state === 'idle') this.start();
    if (this.state === 'failed') {
      handlers.onError('synthesis-unavailable');
      return;
    }
    if (this.engine) {
      this.engine.speak(req, handlers);
      return;
    }
    // Held, not refused: see the class comment.
    this.held = { req, handlers };
  }

  cancel(): void {
    // A held utterance is superseded, not failed: its handlers are never
    // called, by the same contract as a prompt cut off mid-sentence.
    this.held = null;
    this.engine?.cancel();
    this.sink.stopAll(40);
  }

  /** Tear down: cancel speech, terminate the synthesis worker, reset so a later `start()` re-boots. */
  dispose(): void {
    this.held = null;
    this.primeHeld = [];
    this.engine?.dispose();
    this.engine = null;
    this.load = null;
    this.state = 'idle';
    this.sink.stopAll(40);
  }

  isAvailable(): boolean {
    return this.state !== 'failed';
  }

  onAvailabilityChange(cb: () => void): () => void {
    this.availabilityListeners.add(cb);
    return () => {
      this.availabilityListeners.delete(cb);
    };
  }

  private notifyAvailability(): void {
    for (const cb of [...this.availabilityListeners]) {
      try {
        cb();
      } catch {
        // One bad listener must not silence the rest.
      }
    }
  }

  /* ------------------------------------------------- app-facing API */

  /**
   * The prompts to synthesize in the background, nearest maneuver first.
   *
   * Held until the model is up, newest list winning: by the time the model
   * loads, the route may well have been replaced.
   */
  prime(items: PrimeItem[]): void {
    if (this.engine) this.engine.prime(items);
    else this.primeHeld = items.slice();
  }

  /** The audio path up. Must run inside a user gesture (the Start tap). */
  async resume(): Promise<void> {
    await this.sink.resume();
  }

  /** Current output level at the speaker, 0..1. Zero means silence — check it. */
  level(): number {
    return this.sink.level();
  }

  /** What has actually been played. */
  stats() {
    return this.sink.stats();
  }

  /** Clauses cached for instant playback. */
  get cacheSize(): number {
    return this.engine?.cacheSize ?? 0;
  }
}

/** The one host. Created eagerly so availability is knowable before nav starts. */
const host = new SoundHost();

/**
 * Start the engine and hand the policy layer its speaker.
 *
 * Idempotent — the navigating screen can call it on every mount. Returns the
 * host so the caller can prime prompts and resume audio around it.
 */
export function installSpeechHost(): SoundHost {
  host.start();
  setSpeechEngine(host);
  return host;
}

/** The host, for priming and diagnostics without installing it again. */
export function speechHost(): SoundHost {
  return host;
}

/**
 * The automation hook, `window.__canopySound`.
 *
 * The browser end-to-end suite is the only thing that can prove the *whole*
 * chain — model loaded from the app's own files, synthesized in the browser,
 * played through the real `AudioContext` — and it needs to ask the engine what
 * it did rather than infer it from pixels. Exposed unconditionally rather than
 * behind a build flag because this app has no remote content and no
 * cross-origin surface for it to leak through, and a hook that only exists in
 * dev builds is a hook that does not test what ships. It speaks nothing and
 * changes nothing unless it is called: every entry here is a read or an
 * explicit instruction.
 */
if (typeof window !== 'undefined') {
  (window as unknown as { __canopySound?: unknown }).__canopySound = {
    state: () => host.state,
    level: () => host.level(),
    stats: () => host.stats(),
    cacheSize: () => host.cacheSize,
    prime: (items: PrimeItem[]) => host.prime(items),
    speak: (text: string, emotion: Emotion = 'neutral') =>
      host.speak({ text, emotion }, { onEnd: () => {}, onError: () => {} }),
    cancel: () => host.cancel(),
  };
}

/* ------------------------------------------------------------- loading */

/**
 * The browser's boot: fetch the model that ships inside the app and start it.
 *
 * The engine (and with it the phonemizer's 1.3 MB wasm and the DSP) is imported
 * here, not at the top: none of it should be parsed before a driver has asked
 * for navigation. Same for the ONNX Runtime, whose glue and 23 MB wasm binary
 * are only needed once there is something to say. Everything fetched is served
 * from the app's own package on a device — the radio is never involved.
 */
async function realBoot(sink: SoundSink): Promise<TtsEngine> {
  const [{ TtsEngine }, session, tokenizerJson] = await Promise.all([
    import('./tts/engine'),
    startSynthesis(),
    fetchJson<TokenizerJson>(`${TTS_BASE}tokenizer.json`),
  ]);
  const tokenizer: Tokenizer = createTokenizer(tokenizerJson);
  return new TtsEngine({
    session: session.session,
    ort: session.ort,
    tokenizer,
    voices: createFetchVoiceProvider(`${TTS_BASE}voices/`),
    phonemize: session.phonemize,
    sink,
  });
}

/**
 * Where synthesis runs: a worker, by preference; the main thread, if it must.
 *
 * The worker is not an optimization. Model parsing and every synthesis are
 * seconds of single-threaded wasm work, and on the main thread that froze the
 * map — measured by the ui-audit's pixel sampler timing out on the navigating
 * screen while the model loaded. So the model lives in `synth.worker.ts` and
 * the page keeps drawing.
 *
 * The fallback exists for the one case a worker cannot start (a WebView
 * configuration that forbids them, a CSP that refuses the blob). It is worse —
 * the map will jank while the voice loads — and it is better than a driver who
 * is told the device cannot speak.
 */
async function startSynthesis(): Promise<{
  session: OrtSession;
  ort: OrtRuntime;
  phonemize: (text: string, dialect: 'en-us' | 'en-gb') => Promise<string>;
}> {
  try {
    const { WorkerSession, plainOrt } = await import('./tts/workerclient');
    const worker = await WorkerSession.start(appUrl(`${TTS_BASE}onnx/model_quantized.onnx`));
    return {
      session: worker,
      ort: plainOrt,
      phonemize: (text, dialect) => worker.phonemize(text, dialect),
    };
  } catch (err) {
    // Fall back to the main thread — and say so loudly: a silent fallback
    // puts the jank back and leaves no trace of why the map stutters.
    console.warn(`synthesis worker unavailable, running on the main thread: ${err instanceof Error ? err.message : err}`);
  }
  const [{ loadOrt, createSession }, model, { phonemizeForSpeech }] = await Promise.all([
    import('./tts/ortload'),
    fetchBytes(`${TTS_BASE}onnx/model_quantized.onnx`),
    import('./tts/phonemize'),
  ]);
  const ort = await loadOrt();
  return {
    session: await createSession(model, ort),
    ort,
    phonemize: (text, dialect) => phonemizeForSpeech(text, dialect),
  };
}
