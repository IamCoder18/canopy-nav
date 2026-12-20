/**
 * Spoken guidance, tested against an engine that can refuse, die, and lie.
 *
 * ## Why this file exists
 *
 * `src/nav/voice.ts` is the fix for the mute button that muted nothing, and it
 * shipped with no tests at all — so every defect it was written to prevent could
 * come back with a one-line change and the suite would stay green. The worst of
 * them did come back, in a shape no amount of reading caught: the dedup key was
 * latched *before* the platform was called and released only on the synchronous
 * throw, while the engine reported a missing voice **asynchronously**. Each
 * instruction was swallowed exactly once and never retried — the precise lie the
 * module's own header says it exists to prevent.
 *
 * So the fake here is not a happy path. It throws from `speak()`, it errors
 * after the fact, and it reports being *not ready yet* — the three ways a real
 * engine fails — and the tests assert what a driver experiences afterwards:
 * that the instruction is *retried*, that a dead engine visibly takes the
 * capability away, that a prompt already being spoken is never cut in half by
 * the next number, and that the first prompt of a trip — which arrives while
 * the model is still loading — is held and spoken rather than lost.
 *
 * The engine is a *seam* (`setSpeechEngine`) rather than the platform's
 * `speechSynthesis`, which is the other half of the overhaul: the policy can
 * now be tested with no browser, no synthesizer and no speaker, and the module
 * cannot regress into depending on the platform TTS this app deliberately does
 * not use. State is per-test (`vi.resetModules()` plus a fresh import) because
 * the module carries process-wide latches — exactly the ones under test.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

type VoiceModule = typeof import('../src/nav/voice');

/** What the engine was asked to say, and how it was told to say it. */
interface Said {
  text: string;
  emotion: string;
  onStart?: () => void;
  onEnd: () => void;
  onError: (code: string) => void;
}

/**
 * The engine the policy drives: records requests, misbehaves on demand, and
 * exposes the callback triad a real utterance reports through.
 */
class FakeEngine {
  spoken: Said[] = [];
  cancels = 0;
  throwOnSpeak = false;
  available = true;
  ready = true;
  private availabilityListeners = new Set<() => void>();

  speak(req: { text: string; emotion: string }, handlers: Omit<Said, 'text' | 'emotion'>): void {
    if (this.throwOnSpeak) throw new Error('engine refused');
    this.spoken.push({ text: req.text, emotion: req.emotion, ...handlers });
  }

  cancel(): void {
    this.cancels += 1;
  }

  isAvailable(): boolean {
    return this.available;
  }

  onAvailabilityChange(cb: () => void): () => void {
    this.availabilityListeners.add(cb);
    return () => this.availabilityListeners.delete(cb);
  }

  /** The engine's state changed under the policy's feet. */
  flipAvailability(): void {
    for (const cb of [...this.availabilityListeners]) cb();
  }

  /** Finish the utterance in flight. */
  end(i = this.spoken.length - 1): void {
    this.spoken[i].onEnd();
  }

  /** Fail the utterance in flight, the way the platform does: after the fact. */
  fail(code: string, i = this.spoken.length - 1): void {
    this.spoken[i].onError(code);
  }

  /** The utterance actually started — the engine recovered. */
  start(i = this.spoken.length - 1): void {
    this.spoken[i].onStart?.();
  }
}

const g = globalThis as unknown as Record<string, unknown>;

/** Fresh module state, fresh engine, installed. */
async function load(): Promise<{ v: VoiceModule; engine: FakeEngine }> {
  vi.resetModules();
  const engine = new FakeEngine();
  const v = await import('../src/nav/voice');
  v.setSpeechEngine(engine);
  return { v, engine };
}

afterEach(() => {
  delete g.window;
});

describe('speak: once per meaning', () => {
  it('says an instruction once and suppresses the repeat', async () => {
    const { v, engine } = await load();
    const u = { text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' as const };
    expect(v.speak(u)).toBe('speaking');
    // The position tick fires several times a second; the guidance does not.
    expect(v.speak(u)).toBe('idle');
    expect(v.speak(u)).toBe('idle');
    expect(engine.spoken).toHaveLength(1);
    expect(v.isSpeaking()).toBe(true);
  });

  it('interrupts the sentence in flight for a new maneuver', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'Continue on Main', key: 'cont@500', priority: 'assertive' });
    v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' });
    // Both reached the engine, in order: the turn is heard now, not after the
    // stale sentence. The superseded prompt is *cancelled* — its handlers never
    // fire, which is what tells the caller nothing went wrong.
    expect(engine.spoken.map((u) => u.text)).toEqual(['Continue on Main', 'In 300 m, turn left']);
    expect(engine.cancels).toBeGreaterThanOrEqual(1);
  });

  it('never cuts a sentence in half for its own distance refresh', async () => {
    const { v, engine } = await load();
    expect(v.speak({ text: 'In 500 m, turn left', key: 'turn@500', priority: 'polite' })).toBe('speaking');
    // The refresh waited; the engine was not asked to speak at all yet.
    expect(v.speak({ text: 'In 200 m, turn left', key: 'turn@200', priority: 'polite' })).toBe('queued');
    expect(engine.spoken).toHaveLength(1);
    engine.end(0);
    expect(engine.spoken.map((u) => u.text)).toEqual(['In 500 m, turn left', 'In 200 m, turn left']);
  });

  it('speaks only the newest number of a queue built behind one sentence', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'In 1 km, turn left', key: 'turn@1000', priority: 'assertive' });
    expect(v.speak({ text: 'In 500 m, turn left', key: 'turn@500', priority: 'polite' })).toBe('queued');
    expect(v.speak({ text: 'In 200 m, turn left', key: 'turn@200', priority: 'polite' })).toBe('queued');
    engine.end(0);
    // The 500 m refresh is stale by the time the sentence ends: driven past.
    expect(engine.spoken.map((u) => u.text)).toEqual(['In 1 km, turn left', 'In 200 m, turn left']);
    engine.end(1);
    expect(engine.spoken).toHaveLength(2);
    expect(v.isSpeaking()).toBe(false);
  });

  it('drops the queue for an assertive instruction and for a teardown', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'In 1 km, turn left', key: 'turn@1000', priority: 'assertive' });
    v.speak({ text: 'In 500 m, turn left', key: 'turn@500', priority: 'polite' });
    // A new maneuver makes the queued refresh stale by definition.
    v.speak({ text: 'Turn left', key: 'turn-now@0', priority: 'assertive' });
    engine.end(1);
    expect(engine.spoken).toHaveLength(2);

    v.speak({ text: 'In 200 m, turn right', key: 'right@200', priority: 'assertive' });
    v.speak({ text: 'In 100 m, turn right', key: 'right@100', priority: 'polite' });
    v.cancelSpeech();
    expect(v.isSpeaking()).toBe(false);
    // The queued refresh is gone and took its suppression with it: the same
    // request is accepted again rather than silently swallowed as a repeat.
    expect(v.speak({ text: 'In 100 m, turn right', key: 'right@100', priority: 'polite' })).toBe('speaking');
  });
});

describe('a failed instruction is retried, not swallowed', () => {
  it('releases the key when the engine throws synchronously', async () => {
    const { v, engine } = await load();
    engine.throwOnSpeak = true;
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('unavailable');
    engine.throwOnSpeak = false;
    // Without the key released this returns 'idle' and the driver never hears
    // the instruction — the exact defect the release exists to prevent.
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('speaking');
    expect(engine.spoken).toHaveLength(1);
  });

  it('releases the key when the engine fails asynchronously, and retries', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' });
    // The failure arrives later, on the utterance, by which time `speak()` has
    // returned 'speaking'. It must still be retried on the next tick.
    engine.fail('audio-hardware');
    expect(v.isSpeaking()).toBe(false);
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('speaking');
    expect(engine.spoken).toHaveLength(2);
  });

  it('treats a platform cancel as not a failure, but still lets it retry', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' });
    engine.fail('canceled');
    expect(v.isVoiceAvailable()).toBe(true);
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('speaking');
  });

  it('never counts this module\'s own cancels against the engine', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'Continue on Main', key: 'cont@500', priority: 'assertive' });
    v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' });
    // The interrupted utterance's callbacks arrive after the fact, late enough
    // to be about an utterance that is no longer current.
    for (let i = 0; i < 4; i += 1) engine.fail('interrupted', 0);
    expect(v.isVoiceAvailable()).toBe(true);
    engine.end(1);
    expect(v.isSpeaking()).toBe(false);
  });

  it('marks a dead engine unavailable and tells the UI, once', async () => {
    const { v, engine } = await load();
    const seen: number[] = [];
    const off = v.onVoiceAvailabilityChange(() => seen.push(1));
    v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' });
    // 'synthesis-unavailable' is the capability itself being absent: no amount
    // of retrying will speak anything, so the claim must go too.
    engine.fail('synthesis-unavailable');
    expect(v.isVoiceAvailable()).toBe(false);
    expect(seen).toEqual([1]);
    expect(v.speak({ text: 'In 300 m, turn right', key: 'right@500', priority: 'assertive' })).toBe('unavailable');
    off();
  });

  it('needs three refusals in a row to call an engine dead, and starts reset the count', async () => {
    const { v, engine } = await load();
    const a = { text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' as const };

    v.speak(a);
    engine.fail('audio-hardware'); // 1 — a phone call owns the audio path
    expect(v.isVoiceAvailable()).toBe(true);

    v.speak(a);
    engine.start(1);
    engine.fail('audio-hardware', 1); // the call ended and restarted: 1 again
    expect(v.isVoiceAvailable()).toBe(true);

    v.speak(a);
    engine.fail('audio-hardware'); // 2 consecutive
    expect(v.isVoiceAvailable()).toBe(true);
    v.speak(a);
    engine.fail('audio-hardware'); // 3 — this one is the end of it
    expect(v.isVoiceAvailable()).toBe(false);
  });
});

describe('the seam is the whole platform', () => {
  it('speaks with no platform speech API present at all', async () => {
    // The point of the overhaul: this app does not use the system TTS, and a
    // module that reached for `speechSynthesis` again would find nothing here.
    const { v, engine } = await load();
    expect(g.window).toBeUndefined();
    expect(g.SpeechSynthesisUtterance).toBeUndefined();
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('speaking');
    expect(engine.spoken).toHaveLength(1);
  });

  it('passes the emotion through, defaulting to neutral', async () => {
    const { v, engine } = await load();
    v.speak({ text: 'Turn left', key: 'now@0', priority: 'assertive' });
    v.speak({ text: 'You have arrived', key: 'arrived', priority: 'assertive', emotion: 'warm' });
    expect(engine.spoken[0].emotion).toBe('neutral');
    expect(engine.spoken[1].emotion).toBe('warm');
  });

  it('holds the first prompt of a trip while the engine is still coming up', async () => {
    // The prompt arrives on the first position tick; the model is still
    // loading. Refusing it would swallow the one instruction the driver most
    // needs — leaving the parking lot — so it is *held*, and spoken when the
    // engine can.
    vi.resetModules();
    const v = await import('../src/nav/voice');
    expect(v.speak({ text: 'In 300 m, turn left', key: 'turn@500', priority: 'assertive' })).toBe('queued');
    expect(v.isVoiceAvailable()).toBe(true);

    const engine = new FakeEngine();
    v.setSpeechEngine(engine);
    expect(engine.spoken.map((u) => u.text)).toEqual(['In 300 m, turn left']);
  });

  it('follows the engine\'s own availability, so the UI never lies', async () => {
    const { v, engine } = await load();
    const seen: number[] = [];
    const off = v.onVoiceAvailabilityChange(() => seen.push(1));
    expect(v.isVoiceAvailable()).toBe(true);
    // The engine loads and fails — no model, no wasm, no audio path.
    engine.available = false;
    engine.flipAvailability();
    expect(v.isVoiceAvailable()).toBe(false);
    expect(seen).toEqual([1]);
    expect(v.speak({ text: 'Turn left', key: 'now@0', priority: 'assertive' })).toBe('unavailable');
    off();
  });
});

describe('the rungs', () => {
  it('are exact at the crossing and hold the value in between', async () => {
    const { v } = await load();
    // A crossing *is* a rung, so the number spoken and shown changes to one
    // that is true at that instant.
    expect(v.announceBand(500, 'metric')).toBe(500);
    expect(v.announceBand(2000, 'metric')).toBe(2000);
    expect(v.announceBand(1609, 'imperial')).toBe(1609);
    // Below the smallest rung the step is about to change hands.
    expect(v.announceBand(0, 'metric')).toBe(0);
  });

  it('change with the meaning, not with every metre', async () => {
    const { v } = await load();
    const at500 = v.voiceKey('turn left', 500, 'metric');
    expect(v.voiceKey('turn left', 420, 'metric')).toBe(at500);
    expect(v.voiceKey('turn left', 199, 'metric')).not.toBe(at500);
    expect(v.voiceKey('turn right', 500, 'metric')).not.toBe(at500);
    // With maneuver context, the same instruction text on a later maneuver
    // is a different key; without it the legacy key is unchanged.
    expect(v.voiceKey('turn left', 500, 'metric', 'r100:3'))
      .not.toBe(v.voiceKey('turn left', 500, 'metric', 'r100:9'));
    expect(v.voiceKey('turn left', 420, 'metric', 'r100:3'))
      .toBe(v.voiceKey('turn left', 500, 'metric', 'r100:3'));
  });

  it('thin out above the last rung instead of announcing as the top rung', async () => {
    const { v } = await load();
    // A 250 km leg is not "In 50 km" and is not re-announced every 50 km.
    expect(v.announceBand(250000, 'metric')).toBe(250000);
    expect(v.announceBand(255000, 'metric')).toBe(260000);
    expect(v.announceBand(60000, 'metric')).toBe(60000);
    // 100 km banded up to 7 × 10 mi (16093 m), the step the imperial ladder uses.
    expect(v.announceBand(100000, 'imperial')).toBe(7 * 16093);
  });

  it('publishes the rungs so the pre-synthesis pass can enumerate them', async () => {
    const { v } = await load();
    // The priming pass builds every prompt a step will produce and must agree
    // with `announceBand` about where announcements happen — one list, two
    // readers, no drift.
    for (const r of v.ANNOUNCE_RUNGS.metric) {
      expect(v.announceBand(r, 'metric')).toBe(r);
    }
    expect(v.ANNOUNCE_RUNGS.imperial).not.toEqual(v.ANNOUNCE_RUNGS.metric);
  });
});
