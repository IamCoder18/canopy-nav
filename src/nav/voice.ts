/**
 * Spoken guidance: what is said, when, and whether it is heard at all.
 *
 * ## The history this replaces
 *
 * This module was written after the navigation overlay shipped a Mute button
 * that muted nothing — the app had no sound at all — and it wired the Web
 * Speech API to the *platform's* text-to-speech engine to fix that. Which it
 * did, on devices that had one. The Android WebView reports `speechSynthesis`
 * truthfully even with no TTS engine installed and fails on the first real
 * attempt, so on the most common configuration the driver heard silence and
 * blamed the road. And the platform engine has one voice, one mood, and a
 * network dependency dressed up as a local one.
 *
 * So the platform layer is gone. What speaks now is the engine in
 * `src/audio/` — a neural synthesizer that runs inside the app, offline, with
 * a voice that can be soft or urgent or warm (`src/audio/tts/emotion.ts`).
 * What *this* module keeps is the part that was right and is not about
 * synthesis at all: the policy of a voice that talks to a driver.
 *
 * ## The policy, unchanged where it matters
 *
 *  - **Say on the maneuver, not the metre.** Distance is on screen and changes
 *    constantly; speaking it would mean talking over the driver. The instruction
 *    and the distance are announced *together*, when the step changes and at the
 *    distance rungs below — not on every tick and not every 50 m.
 *  - **Never speak a step twice.** `voiceKey` derives identity from the
 *    instruction and the distance *rung*, so re-renders — which happen on every
 *    position tick — are silent.
 *  - **Interrupt yourself for the important thing, and only for that.** A new
 *    maneuver cancels the utterance in progress, so a turn instruction is never
 *    queued behind a stale one. A distance refresh of the instruction already
 *    being spoken does *not* interrupt: it waits its turn and speaks the newest
 *    number when the sentence in flight is done.
 *  - **A failed instruction is retried, not swallowed.** The dedup key is
 *    released when the engine refuses to speak, so the same instruction is
 *    offered again on the next tick instead of being suppressed forever as a
 *    "repeat".
 *  - **Degrade honestly.** An engine that fails for good — no model, no audio
 *    path, a WebView with nothing to play through — takes the capability away
 *    *visibly*: `isVoiceAvailable()` turns false and `onVoiceAvailabilityChange`
 *    tells the UI, so the control becomes the disabled, explaining one rather
 *    than a Mute button for speech that can never happen.
 *
 * ## What is new here
 *
 *  - **Emotion.** An `Utterance` carries how it should feel — `urgent` for an
 *    imminent turn, `warm` for arrival, `calm` for a distance refresh — and the
 *    engine turns that into voice, rate, pitch and level. The policy decides
 *    *when*; the emotion says *how*.
 *  - **An engine seam, not a platform API.** `setSpeechEngine` is what tests
 *    fake and what `src/audio/host.ts` fills with the real thing. The policy is
 *    now testable without a WebView, a synthesizer or a speaker.
 */

import type { Emotion } from '../audio/tts/emotion';

/**
 * What `speak()` did with a request.
 *
 * `queued` is its own answer because it is not `speaking` (nothing was started)
 * and not `idle` (the request was accepted and will be heard).
 */
export type VoiceState = 'idle' | 'queued' | 'speaking' | 'unavailable';

/** One queued or in-flight utterance. */
export interface Utterance {
  /** Spoken text. */
  text: string;
  /** Identity of the thing being announced, used to suppress repeats. */
  key: string;
  /**
   * `assertive` interrupts — a new maneuver, an imminent turn, an arrival.
   * `polite` waits for the sentence in flight — a distance refresh of the
   * instruction the driver is already hearing.
   */
  priority: 'assertive' | 'polite';
  /**
   * How it should feel. Defaults to `neutral`; the caller knows which prompts
   * are urgent and which are a relief, and that knowledge is what makes the
   * same voice able to whisper a countdown and bark a turn.
   */
  emotion?: Emotion;
}

/** What the engine calls back with, once per utterance. */
export interface SpeechHandlers {
  /** The utterance actually started — resets the engine's strike count. */
  onStart?: () => void;
  /** It finished, and was heard to the end. */
  onEnd: () => void;
  /**
   * It did not. `synthesis-unavailable` and `not-allowed` mean the capability
   * itself is gone; everything else is transient (see `FATAL_ERRORS`).
   */
  onError: (code: string) => void;
}

/**
 * The seam between policy and sound.
 *
 * `src/audio/host.ts` implements it over the real engine; tests implement it
 * with a bag of callbacks. The contract is what the policy needs and no more:
 * `speak` takes exactly one utterance at a time — anything already speaking is
 * superseded and its handlers are never called, because a superseded prompt
 * failed nothing.
 */
export interface SpeechEngine {
  speak(u: { text: string; emotion: Emotion }, handlers: SpeechHandlers): void;
  cancel(): void;
  /** False when this engine will never speak. */
  isAvailable(): boolean;
  /** Fired when `isAvailable()` may have changed its answer. Returns unsubscribe. */
  onAvailabilityChange(cb: () => void): () => void;
}

/**
 * The distance rungs guidance is announced at.
 *
 * A navigation app talks at distances a driver can act on, not at a fixed
 * interval. Crossing one of these on approach re-announces the instruction once;
 * between them the driver has the banner and the silence. The rungs are metres,
 * spaced so no prompt is more than about twice the previous one until the
 * numbers stop being round in either unit system.
 */
const RUNGS_METRIC = [10, 25, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 50000];
/** The same rungs in imperial: 1/8, 1/4, 1/2, 1, 2, 5, 10, 20, 50 miles. */
const RUNGS_IMPERIAL = [10, 25, 50, 100, 201, 402, 805, 1609, 3219, 8047, 16093, 32187, 80467];

/** Above the top rung, band to the nearest 10 km / 10 mi so a 250 km leg is
 * not announced as 50 km. 10 km at highway speed is several minutes of
 * silence — dense rungs stop mattering long before this. */
const SPARSE_STEP_METRIC = 10000;
const SPARSE_STEP_IMPERIAL = 16093;

/**
 * Failures that mean the capability is gone, not that this utterance was
 * refused: no model to synthesize with, or playback denied to the app. Retrying
 * cannot help, so the honest response is to stop claiming voice guidance at
 * all. Everything else — `audio-hardware` included, because a phone call owns
 * the audio path and hands it back — is transient until three refusals in a row
 * say otherwise (`FAILURE_LIMIT`).
 */
const FATAL_ERRORS = new Set(['synthesis-unavailable', 'not-allowed']);

/**
 * How many consecutive refusals mark the engine dead.
 *
 * One `synthesis-failed` can be a flaky decode; three in a row is an engine
 * that cannot speak. The counter resets when an utterance actually starts, so
 * an engine that recovers keeps working — but only if it recovered before its
 * third strike.
 */
const FAILURE_LIMIT = 3;

let engine: SpeechEngine | null = null;
let engineUnsubscribe: (() => void) | null = null;
/** The utterance waiting for an engine to exist. One, newest wins. */
let pending: Utterance | null = null;
/** The utterance in flight, or null. Identity-checked by token, not by object. */
let current: Utterance | null = null;
let currentToken = 0;
let currentKey: string | null = null;
/** The one polite utterance waiting behind `current`. Newest wins. */
let queued: Utterance | null = null;
let lastKey: string | null = null;
let engineDead = false;
let consecutiveFailures = 0;
const listeners = new Set<() => void>();

/** Feature-detected plus engine-verified; see `markEngineDead`. */
export function isVoiceAvailable(): boolean {
  if (engineDead) return false;
  if (engine && !engine.isAvailable()) return false;
  return true;
}

/**
 * Called whenever `isVoiceAvailable()` may have changed its answer.
 *
 * The ways it changes are an engine that dies mid-session and one that never
 * arrives: a WebView with no way to play audio reports the API truthfully and
 * fails on the first real attempt. A UI that computed availability once per
 * mount would keep showing "Mute voice guidance" for speech that will never
 * happen, which is the exact lie this module exists to prevent. Returns the
 * unsubscribe.
 */
export function onVoiceAvailabilityChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * Install the engine that speaks, replacing whatever was there.
 *
 * Called once with the real engine (`src/audio/host.ts`) and once per test with
 * a fake. Installing also wires the engine's own availability changes through
 * to `onVoiceAvailabilityChange`, and flushes an utterance that was accepted
 * while there was nothing to speak it — the first prompt of a trip, which
 * arrives before the model has finished loading and must not be lost.
 */
export function setSpeechEngine(next: SpeechEngine | null): void {
  engineUnsubscribe?.();
  engineUnsubscribe = null;
  engine = next;
  if (next) {
    engineUnsubscribe = next.onAvailabilityChange(notify);
  }
  notify();
  if (next && pending) {
    const u = pending;
    pending = null;
    // The latch was set when the request was *accepted*; it has not been
    // spoken yet, so it must not suppress its own flush.
    releaseKey(u.key);
    speak(u);
  }
}

/**
 * Cancel anything in flight, including the queue.
 *
 * Called on unmount and whenever guidance is replaced. Without it, leaving the
 * navigating screen mid-utterance leaves the app speaking into the home
 * screen, which is the kind of bug that gets the app uninstalled.
 */
export function cancelSpeech(): void {
  lastKey = null;
  queued = null;
  pending = null;
  current = null;
  currentKey = null;
  engine?.cancel();
}

/**
 * Speak `u` unless this exact `key` was the last thing said.
 *
 * Returns what it did, so a caller can surface it. A repeat is the common case
 * — the position updates several times a second and the guidance does not — so
 * it is the path that matters most.
 */
export function speak(u: Utterance): VoiceState {
  if (!isVoiceAvailable()) return 'unavailable';
  // Both latches matter: `lastKey` covers what was said or queued, `currentKey`
  // covers the utterance actually in flight — which may be older than `lastKey`
  // and would otherwise be re-queued behind itself when it ends.
  if (u.key === lastKey || u.key === currentKey) return 'idle';

  lastKey = u.key;

  if (u.priority === 'polite' && current) {
    // Newest wins: a queue of distance refreshes would speak numbers the driver
    // had already driven past.
    queued = u;
    return 'queued';
  }

  // Anything queued behind this point was waiting on a sentence that a more
  // urgent thing has now replaced; it is stale by definition.
  queued = null;
  return start(u);
}

/** True while an utterance is in flight. Used by tests and diagnostics. */
export function isSpeaking(): boolean {
  return current !== null;
}

/**
 * A key that changes when the *meaning* of a step changes, not when the metres do.
 *
 * The distance is banded to the rungs `announceBand` defines, so creeping along
 * a road does not re-announce while each rung crossed on approach does — once,
 * with the distance the driver is actually at. Round numbers here are what keep
 * the engine from talking over itself every second.
 */
export function voiceKey(
  instruction: string,
  metres: number,
  units: 'metric' | 'imperial',
  /**
   * Maneuver identity (route + maneuver index) when the caller knows it.
   *
   * Instruction text alone is not identity: "Turn right onto Main Street"
   * occurs twice on one route, and the second occurrence's prompts were
   * suppressed as repeats of the first. With a context the key distinguishes
   * them; without one (legacy callers/tests) the key is exactly as before.
   */
  context?: string,
): string {
  const band = announceBand(metres, units);
  return context ? `${instruction}@${context}@${band}` : `${instruction}@${band}`;
}

/**
 * The rungs themselves, for the one caller that must enumerate them: the
 * pre-synthesis pass (`src/nav/prompts.ts`), which builds every prompt a step
 * will produce. Exported rather than duplicated because a second list would
 * drift, and a primed prompt the driver never hears is the drift's price.
 */
export const ANNOUNCE_RUNGS: { metric: readonly number[]; imperial: readonly number[] } = {
  metric: RUNGS_METRIC,
  imperial: RUNGS_IMPERIAL,
};

/**
 * The rung a distance announces at — the smallest rung at or above `metres`.
 *
 * Ceiling rather than rounding on purpose: the rung is also the number spoken
 * and shown to assistive technology, and ceilinging means the value is exact at
 * the moment the announcement changes (the crossing *is* the rung) and only
 * stale — never invented — between changes.
 *
 * Returns 0 below the smallest rung: the step is about to change hands, and the
 * next instruction is the thing to say.
 */
export function announceBand(metres: number, units: 'metric' | 'imperial'): number {
  if (metres <= 0) return 0;
  const rungs = units === 'metric' ? RUNGS_METRIC : RUNGS_IMPERIAL;
  const hit = rungs.find((r) => metres <= r);
  if (hit !== undefined) return hit;
  const step = units === 'metric' ? SPARSE_STEP_METRIC : SPARSE_STEP_IMPERIAL;
  return Math.ceil(metres / step) * step;
}

/* ------------------------------------------------------------------ internals */

/** Tell every listener that the capability may have changed. Copy first. */
function notify(): void {
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch {
      // One listener that throws must not keep the others uninformed.
    }
  }
}

/** Release `key`'s suppression so the caller's next tick may retry it. */
function releaseKey(key: string): void {
  if (lastKey === key) lastKey = null;
}

function markEngineDead(): void {
  if (engineDead) return;
  engineDead = true;
  queued = null;
  pending = null;
  current = null;
  currentKey = null;
  lastKey = null;
  engine?.cancel();
  notify();
}

/**
 * Record why an utterance did not happen, and let the caller try again.
 *
 * The key is released unconditionally here, and that is only reachable for a
 * *real* refusal: this module's own cancels — the cancel before a more urgent
 * utterance, or `cancelSpeech` — move `current` on before the engine's callback
 * arrives, so the staleness guard in the handlers has already returned. An
 * error on the utterance still current is the engine's doing, not this module's,
 * and the instruction is allowed to retry; it is only the strike count that
 * spares it, because this module did nothing wrong and the engine did nothing
 * broken.
 */
function failed(key: string, code: string): void {
  releaseKey(key);
  // Whatever was queued was queued behind speech that never finished; the
  // caller re-requests what still matters.
  queued = null;
  if (code === 'canceled' || code === 'interrupted') return;
  if (FATAL_ERRORS.has(code)) {
    markEngineDead();
    return;
  }
  consecutiveFailures += 1;
  if (consecutiveFailures >= FAILURE_LIMIT) markEngineDead();
}

/**
 * Begin `u`. False means "not now": no engine has been installed yet, so the
 * utterance is held — accepted, not refused — and flushed by `setSpeechEngine`.
 */
function start(u: Utterance): VoiceState {
  if (!engine) {
    pending = u;
    return 'queued';
  }

  current = u;
  currentKey = u.key;
  const token = ++currentToken;
  const stale = () => currentToken !== token;

  try {
    // Explicit supersession: whatever was in flight is cancelled before the new
    // sentence begins, so a turn instruction is never queued behind a stale one
    // and no engine implementation has to infer the policy from call order.
    engine.cancel();
    engine.speak({ text: u.text, emotion: u.emotion ?? 'neutral' }, {
      onStart: () => {
        if (stale()) return;
        // Success resets the refusals: an engine that recovered keeps working.
        consecutiveFailures = 0;
      },
      onEnd: () => {
        if (stale()) return;
        current = null;
        currentKey = null;
        pump();
      },
      onError: (code) => {
        if (stale()) return;
        current = null;
        currentKey = null;
        failed(u.key, code);
      },
    });
    return 'speaking';
  } catch {
    // The engine refused outright. That is a failure of this utterance, and the
    // caller may offer it again on the next tick.
    current = null;
    currentKey = null;
    failed(u.key, 'synthesis-failed');
    return 'unavailable';
  }
}

/** Speak the polite utterance waiting behind one that just finished. */
function pump(): void {
  if (current || !queued) return;
  const u = queued;
  queued = null;
  start(u);
}
