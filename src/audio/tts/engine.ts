/**
 * The speech engine: text in, a sentence heard, and no waiting if it can be
 * avoided.
 *
 * ## The problem this module exists to solve
 *
 * The synthesizer is a neural network. It turns a prompt into audio at roughly
 * real time on a desktop and slower than that on a phone — measured here at
 * RTF 0.4 with the native runtime and RTF 1.1 through the WebView's wasm
 * fallback. That is fine for a sentence you know is coming and useless for
 * "Turn left. Now." spoken when the turn is 40 metres away: an instruction
 * that arrives after the junction is not late guidance, it is a wrong answer.
 *
 * So the engine never synthesizes what it can *pre*-synthesize. Every prompt a
 * navigation trip will need is knowable in advance — the rungs are fixed, the
 * instructions are on the route — and the engine works through them in the
 * background, nearest maneuver first, caching the audio by the exact text and
 * prosody. When a rung is crossed, the sentence is already a Float32Array and
 * playback starts in a frame. `prime()` is that background pass; `speak()` is
 * the demand path that falls back to live synthesis with a chime first, which
 * covers the two things no amount of priming can know: a reroute, and a
 * position that jumped.
 *
 * ## Chunking is latency, not tidiness
 *
 * A long prompt is synthesized clause by clause and each clause is played the
 * moment it exists, rather than waiting for the whole sentence. First audio
 * therefore arrives after *one clause* of synthesis, not one prompt — the
 * difference between hearing "In one kilometer…" right away and hearing
 * nothing for six seconds. The clauses are queued with the profile's gap
 * between them, so the sentence still breathes as one sentence.
 *
 * ## What is cached is exactly what is played
 *
 * The cache key is the clause text plus everything in the prosody profile that
 * changes the sound (voice, rate, pitch, volume). Post-processing — silence
 * trim, pitch shift, gain, fades — happens before insertion, so a cached hit is
 * bit-for-bit what a live synthesis would have played. That is what makes the
 * primed path and the demand path the same sentence.
 */

import { applyGain, fadeEdges, trimSilence } from '../pcm';
import { pitchShift } from '../pitch';
import { renderEarcon, SAMPLE_RATE } from '../earcons';
import type { SoundSink, PlayHandle } from '../sink';
import { normalizeForSpeech, splitClauses } from './normalize';
import type { Dialect } from './phonemize';
import { profileFor, profileKey, type Emotion, type Prosody, type VoicePref } from './emotion';
import { synthesize, type OrtRuntime, type OrtSession, type Tokenizer } from './synth';
import { styleFor, VOICES, type VoiceProvider } from './voices';

export interface SpeakRequest {
  text: string;
  emotion?: Emotion;
}

export interface SpeakHandlers {
  /** Fired once, when the first audio of this utterance is queued to play. */
  onStart?: () => void;
  /** Fired when the last clause has finished playing. */
  onEnd: () => void;
  /**
   * Fired instead of `onEnd` when the utterance could not be completed. Codes
   * match the ones `src/nav/voice.ts` reasons about: `synthesis-unavailable`
   * is terminal, everything else is worth retrying.
   */
  onError: (code: string) => void;
}

export interface TtsEngineOptions {
  session: OrtSession;
  ort: OrtRuntime;
  tokenizer: Tokenizer;
  voices: VoiceProvider;
  sink: SoundSink;
  voicePref?: VoicePref;
  /**
   * Text to IPA. Injected, and deliberately not imported here.
   *
   * The phonemizer is 1.3 MB of espeak-ng wasm with its dictionary embedded,
   * and merely *loading its module* costs ~2.6 s of decoding — measured as one
   * long task on the thread that draws the map. So this module must not reach
   * it at all: the browser hands phonemization to the synthesis worker
   * (`workerclient.ts`), and the tests hand in the direct one. An engine that
   * imported it here would pay the 2.6 s on the main thread no matter where it
   * was called from — which is exactly how it was measured.
   */
  phonemize: (text: string, dialect: Dialect) => Promise<string>;
  /** Diagnostics: called with every piece of PCM handed to the sink. */
  onChunk?: (pcm: Float32Array) => void;
  /** Cache ceiling in clauses. ~2.5 s of audio per clause, so 48 ≈ 8 MB. */
  cacheSize?: number;
}

/** One item of the background pass. */
export interface PrimeItem {
  text: string;
  emotion?: Emotion;
}

export class TtsEngine {
  private readonly opts: Required<Pick<TtsEngineOptions, 'cacheSize'>> & TtsEngineOptions;
  private readonly cache = new Map<string, Float32Array>();
  private primeQueue: PrimeItem[] = [];
  private primeGen = 0;
  private priming = false;
  /** A demand speak is in flight; the background pass stands down for it. */
  private speakPending = false;
  private current: { cancelled: boolean } | null = null;

  constructor(opts: TtsEngineOptions) {
    this.opts = { cacheSize: 48, ...opts };
  }

  /**
   * Say `req` now, interrupting whatever is playing.
   *
   * The handlers belong to this utterance and to no other: a `cancel()` means
   * they are never called, because the sentence was superseded rather than
   * failed, and a caller that hears nothing from a superseded prompt is a
   * caller with an accurate picture of the world.
   */
  speak(req: SpeakRequest, handlers: SpeakHandlers): void {
    void this.runSpeak(req, handlers);
  }

  private async runSpeak(req: SpeakRequest, handlers: SpeakHandlers): Promise<void> {
    this.cancel();
    const mine = { cancelled: false };
    this.current = mine;
    this.speakPending = true;

    const profile = profileFor(req.emotion ?? 'neutral', this.opts.voicePref ?? 'female');
    // Empty clauses are dropped rather than synthesized: the model would say
    // *something* for whitespace, and a prompt that says nothing must produce
    // silence, not a stray phoneme.
    const clauses = splitClauses(normalizeForSpeech(req.text)).filter((c) => c.trim().length > 0);
    const handles: PlayHandle[] = [];
    let started = false;

    const bail = (code: string) => {
      if (mine.cancelled || this.current !== mine) return;
      this.current = null;
      this.speakPending = false;
      handlers.onError(code);
    };

    try {
      // The chime leads: attention first, words second. It needs no synthesis,
      // so it plays *while* the first clause is being computed — the gap a
      // model needs becomes the pause a chime was going to fill anyway.
      if (profile.earcon) {
        const earcon = renderEarcon(profile.earcon);
        const h = this.opts.sink.enqueue(earcon, SAMPLE_RATE, { gain: profile.volume * 0.9, gapAfterMs: 140 });
        handles.push(h);
      }

      for (let i = 0; i < clauses.length; i += 1) {
        const pcm = await this.clauseAudio(clauses[i], profile);
        if (mine.cancelled || this.current !== mine) return;
        const last = i === clauses.length - 1;
        handles.push(this.opts.sink.enqueue(pcm, SAMPLE_RATE, {
          gapAfterMs: last ? 0 : profile.gapMs,
        }));
        if (!started) {
          started = true;
          handlers.onStart?.();
        }
      }

      if (handles.length === 0) {
        // Nothing to say is still a completed utterance; the caller's queue
        // must move on rather than wait for an end that will not come.
        this.current = null;
        this.speakPending = false;
        handlers.onEnd();
        return;
      }

      const last = handles[handles.length - 1];
      await last.done;
      if (mine.cancelled || this.current !== mine) return;
      this.current = null;
      this.speakPending = false;
      handlers.onEnd();
    } catch (err) {
      if (mine.cancelled || this.current !== mine) return;
      // The distinction the policy layer cares about: a model that never loaded
      // cannot be retried into existence, anything else can.
      bail(err instanceof FatalSynthError ? 'synthesis-unavailable' : 'synthesis-failed');
    }
  }

  /** Cancel, then terminate the backing synthesis worker when there is one. */
  dispose(): void {
    this.cancel();
    try { this.opts.session.terminate?.(); } catch { /* best-effort teardown */ }
  }

  /** Stop everything: the utterance in flight, the queue behind it, the works. */
  cancel(): void {
    if (this.current) this.current.cancelled = true;
    this.current = null;
    this.speakPending = false;
    this.opts.sink.stopAll(40);
  }

  /**
   * Work through prompts in the background, in the order given.
   *
   * The order is the priority: the app passes the next maneuver's prompts
   * first. A new call replaces the queue rather than extending it — the route
   * changed, so what it queued before is stale by definition. Deliberately
   * silent on failure: a prompt that could not be primed is synthesized on
   * demand when it is actually needed, and a background pass that shouted
   * about it would be noise.
   */
  prime(items: PrimeItem[]): void {
    this.primeGen += 1;
    this.primeQueue = items.slice();
    void this.pumpPrime();
  }

  private async pumpPrime(): Promise<void> {
    if (this.priming) return;
    this.priming = true;
    try {
      while (this.primeQueue.length > 0) {
        // A demand speak outranks everything: wait for it rather than
        // abandoning the queue — the prompts behind it are still needed, just
        // not as urgently as the one a driver is waiting on right now.
        if (this.speakPending) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        const gen = this.primeGen;
        const item = this.primeQueue.shift();
        if (!item) break;
        const clauses = splitClauses(normalizeForSpeech(item.text)).filter((c) => c.trim().length > 0);
        if (clauses.length === 0) continue;
        const profile = profileFor(item.emotion ?? 'neutral', this.opts.voicePref ?? 'female');
        for (const clause of clauses) {
          if (gen !== this.primeGen) break;
          while (this.speakPending && gen === this.primeGen) {
            await new Promise((r) => setTimeout(r, 50));
          }
          if (gen !== this.primeGen) break;
          try {
            await this.clauseAudio(clause, profile);
          } catch {
            // See `prime`: a missed prime is a live synthesis later, not an error.
          }
        }
        if (gen !== this.primeGen) continue;
        // Let the map draw between prompts. This is background work on the
        // thread that also renders the map and answers touches, and a chain of
        // `setTimeout(0)` clauses leaves it no idle time at all — measured as
        // screenshots that stopped completing while priming ran. So the gap is
        // real: an idle callback where there is one, a fifth of a second where
        // there is not. Priming is minutes-long work by design; it is allowed
        // to take four times as long if the map stays smooth.
        await new Promise<void>((r) => {
          const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
          if (idle) idle(() => r(), { timeout: 250 });
          else setTimeout(r, 200);
        });
      }
    } finally {
      this.priming = false;
    }
  }

  /** The cache key: the clause and everything about the profile that colors it. */
  private key(clause: string, profile: Prosody): string {
    return `${profileKey(profile)}|${clause}`;
  }

  /**
   * The audio for one clause, cached.
   *
   * Everything that shapes the sound happens here, before the cache: a hit and
   * a fresh synthesis are the same samples. That is what makes priming worth
   * doing — there is no second, faster code path that could drift from the
   * first.
   */
  private async clauseAudio(clause: string, profile: Prosody): Promise<Float32Array> {
    const key = this.key(clause, profile);
    const hit = this.cache.get(key);
    if (hit) {
      // LRU: re-insert so the least recently used is always first.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    const info = VOICES[profile.voice];
    const voice = await this.opts.voices(profile.voice);
    const phonemes = await this.opts.phonemize(clause, info.dialect);
    const ids = this.opts.tokenizer.tokenize(phonemes);
    const style = styleFor(voice, ids.length);
    const wave = await synthesize(this.opts.session, this.opts.ort, { ids, style, speed: profile.rate });

    // Trim first so the pitch shifter does not spend its search on silence,
    // shift second so the fades land on the final waveform's edges.
    const trimmed = trimSilence(wave, SAMPLE_RATE, 40);
    const pitched = pitchShift(trimmed, profile.pitchSemitones);
    const pcm = fadeEdges(applyGain(pitched, profile.volume), SAMPLE_RATE, 8);

    this.cache.set(key, pcm);
    if (this.cache.size > this.opts.cacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return pcm;
  }

  /* ----------------------------------------------------- diagnostics */

  /** Clauses held in memory right now. */
  get cacheSize(): number {
    return this.cache.size;
  }

  /** Prompts waiting in the background pass. */
  get pendingPrimed(): number {
    return this.primeQueue.length;
  }

  /** What the sink has actually played. */
  stats() {
    return this.opts.sink.stats();
  }

  /**
   * Render one utterance's clauses without playing them.
   *
   * The tests' window into the engine: the exact PCM the sink would receive, in
   * order, including any chime — measured, not mocked.
   */
  async render(req: SpeakRequest): Promise<Float32Array[]> {
    const profile = profileFor(req.emotion ?? 'neutral', this.opts.voicePref ?? 'female');
    const out: Float32Array[] = [];
    if (profile.earcon) out.push(renderEarcon(profile.earcon));
    for (const clause of splitClauses(normalizeForSpeech(req.text))) {
      out.push(await this.clauseAudio(clause, profile));
    }
    return out;
  }
}

/** A failure that will happen again on every attempt: no model, no speech. */
export class FatalSynthError extends Error {}
