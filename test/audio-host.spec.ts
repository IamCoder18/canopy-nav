/**
 * The sound host: the facade between a model that is loading and a policy that
 * is already speaking.
 *
 * The host is the piece with the worst timing problem in the whole engine: the
 * driver presses Start and the first instruction lands while 92 MB of model is
 * still being parsed. Everything here is about that window — the utterance is
 * held rather than refused, the queue of primed prompts is held rather than
 * lost, a load that fails takes the capability away *visibly*, and cancelling
 * mid-load leaves no ghost that speaks later.
 *
 * The boot itself is injectable, so this tests the window without a model, a
 * browser or a GPU; the real boot path is what `test/e2e.mjs` exercises, in a
 * real browser, with the network off.
 */

import { describe, it, expect, vi } from 'vitest';
import { SoundHost } from '../src/audio/host';
import type { TtsEngine, PrimeItem } from '../src/audio/tts/engine';
import type { SpeechHandlers } from '../src/nav/voice';

/** A stand-in for the engine the host boots into. */
class FakeTts {
  spoken: { text: string; emotion: string; handlers: SpeechHandlers }[] = [];
  primed: PrimeItem[][] = [];
  cancels = 0;

  speak(req: { text: string; emotion: string }, handlers: SpeechHandlers): void {
    this.spoken.push({ ...req, handlers });
  }

  prime(items: PrimeItem[]): void {
    this.primed.push(items);
  }

  cancel(): void {
    this.cancels += 1;
  }

  get cacheSize(): number {
    return 0;
  }
}

/** A boot that resolves or rejects when the test says so. */
function deferredBoot() {
  const fake = new FakeTts();
  let resolve!: (e: FakeTts) => void;
  let reject!: (e: Error) => void;
  const done = new Promise<FakeTts>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const boot = vi.fn(async () => done as unknown as Promise<TtsEngine>);
  return { fake, boot, resolve: () => resolve(fake), reject, done };
}

function speaks(host: SoundHost, text: string, emotion: 'neutral' | 'urgent' = 'neutral') {
  const out = { started: false, ended: false, error: null as string | null };
  host.speak({ text, emotion }, {
    onStart: () => { out.started = true; },
    onEnd: () => { out.ended = true; },
    onError: (code) => { out.error = code; },
  });
  return out;
}

describe('while the model loads', () => {
  it('holds the utterance instead of refusing it, and speaks it when ready', async () => {
    const { fake, boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    const out = speaks(host, 'In 300 meters, turn left.');
    expect(out.error).toBeNull(); // held, not failed
    expect(fake.spoken).toHaveLength(0);

    resolve();
    await vi.waitFor(() => expect(fake.spoken).toHaveLength(1));
    expect(fake.spoken[0].text).toBe('In 300 meters, turn left.');
  });

  it('keeps only the newest held utterance: a turn supersedes a distance', async () => {
    const { fake, boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    speaks(host, 'In 500 meters, turn left.');
    const turn = speaks(host, 'Turn left now.', 'urgent');
    resolve();
    await vi.waitFor(() => expect(fake.spoken).toHaveLength(1));
    // The distance prompt was replaced before it was ever spoken — by the
    // prompt that mattered — and its handlers hear nothing, which is the
    // signal that it was superseded rather than lost.
    expect(fake.spoken[0].text).toBe('Turn left now.');
    expect(turn.ended).toBe(false);
  });

  it('holds primed prompts until there is an engine to prime', async () => {
    const { fake, boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    host.prime([{ text: 'Turn right onto Oak Street.', emotion: 'urgent' }]);
    expect(fake.primed).toHaveLength(0);
    resolve();
    await vi.waitFor(() => expect(fake.primed).toHaveLength(1));
    expect(fake.primed[0][0].text).toBe('Turn right onto Oak Street.');
  });
});

describe('when loading fails', () => {
  it('takes the capability away visibly and explains the held prompt', async () => {
    const { boot, reject } = deferredBoot();
    const host = new SoundHost(boot);
    const seen: number[] = [];
    const off = host.onAvailabilityChange(() => seen.push(1));
    host.start();
    const out = speaks(host, 'In 300 meters, turn left.');

    reject(new Error('model missing'));
    await vi.waitFor(() => expect(host.state).toBe('failed'));
    // The held prompt is told *why* it will never be heard, with the terminal
    // code — and the policy layer turns that into the disabled, explaining
    // button rather than a Mute for speech that can never happen.
    expect(out.error).toBe('synthesis-unavailable');
    expect(host.isAvailable()).toBe(false);
    expect(seen).toHaveLength(1);
    off();
  });

  it('answers later prompts immediately with the same truth', async () => {
    const { boot, reject } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    reject(new Error('model missing'));
    await vi.waitFor(() => expect(host.state).toBe('failed'));
    const out = speaks(host, 'Turn left.');
    expect(out.error).toBe('synthesis-unavailable');
    expect(host.isAvailable()).toBe(false);
  });
});

describe('cancellation', () => {
  it('drops the held prompt and cancels the engine', async () => {
    const { fake, boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    const out = speaks(host, 'In 300 meters, turn left.');
    host.cancel();
    resolve();
    await new Promise((r) => setTimeout(r, 20));
    // Nothing speaks after a cancel — the prompt left the screen, and a ghost
    // sentence arriving later is the bug this asserts against.
    expect(fake.spoken).toHaveLength(0);
    expect(out.ended).toBe(false);
  });
});

describe('once ready', () => {
  it('speaks and primes straight through', async () => {
    const { fake, boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    host.start();
    resolve();
    await vi.waitFor(() => expect(host.state).toBe('ready'));

    const out = speaks(host, 'Turn right now.', 'urgent');
    host.prime([{ text: 'In 500 meters, continue.' }]);
    expect(fake.spoken).toHaveLength(1);
    expect(fake.primed).toHaveLength(1);
    expect(host.isAvailable()).toBe(true);
    expect(out.error).toBeNull();
  });

  it('starts loading on the first prompt even if nobody called start', async () => {
    const { boot, resolve } = deferredBoot();
    const host = new SoundHost(boot);
    speaks(host, 'Turn left.');
    expect(boot).toHaveBeenCalledTimes(1);
    resolve();
    await vi.waitFor(() => expect(host.state).toBe('ready'));
  });
});
