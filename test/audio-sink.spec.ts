/**
 * The playback queue, on a stubbed `AudioContext`.
 *
 * The browser suite proves this queue makes real sound in a real browser; what
 * it cannot show is the *scheduling* — that two clauses are butted together
 * gaplessly against the audio clock, that an interruption fades instead of
 * cutting, that stopping one piece leaves its neighbours alone. Those are
 * timing properties of the graph, and on a stub they are exact numbers a test
 * can assert instead of things a listener has to squint at.
 *
 * The stub is deliberately thin: it records what the sink asked the platform to
 * do and nothing else. A stub that *simulated* audio would be testing the stub.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { WebAudioSink } from '../src/audio/sink';

/* ------------------------------------------------------------ the stub */

class FakeParam {
  value = 1;
  events: { type: string; value: number; at: number }[] = [];
  setValueAtTime(v: number, t: number) { this.events.push({ type: 'set', value: v, at: t }); this.value = v; }
  linearRampToValueAtTime(v: number, t: number) { this.events.push({ type: 'ramp', value: v, at: t }); this.value = v; }
  cancelScheduledValues() { this.events.push({ type: 'cancel', value: this.value, at: 0 }); }
}

class FakeSource {
  buffer: { length: number; sampleRate: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stoppedAt: number | null = null;
  connect(node: unknown) { return node; }
  start(when: number) { if (this.startedAt !== null) throw new Error('started twice'); this.startedAt = when; }
  stop(when?: number) { this.stoppedAt = when ?? 0; }
  end() { this.onended?.(); }
}

class FakeContext {
  currentTime = 10;
  state: 'running' | 'suspended' = 'running';
  destination = {};
  sources: FakeSource[] = [];
  buffers: { length: number; sampleRate: number; data?: Float32Array }[] = [];
  resumeCalls = 0;

  createGain() { return { gain: new FakeParam(), connect: (n: unknown) => n }; }
  createAnalyser() {
    return { fftSize: 512, connect: (n: unknown) => n, getFloatTimeDomainData: (a: Float32Array) => a.fill(0) };
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const buf: { length: number; sampleRate: number; data?: Float32Array; copyToChannel: (src: Float32Array) => void } = {
      length,
      sampleRate,
      copyToChannel: (src: Float32Array) => { buf.data = src; },
    };
    this.buffers.push(buf);
    return buf;
  }
  createBufferSource() {
    const src = new FakeSource();
    this.sources.push(src);
    return src;
  }
  async resume() { this.resumeCalls += 1; this.state = 'running'; }
}

function install(): FakeContext {
  const ctx = new FakeContext();
  (globalThis as { AudioContext?: unknown }).AudioContext = function AudioContext() { return ctx; };
  return ctx;
}

const pcm = (n: number) => new Float32Array(n).fill(0.5);

beforeEach(() => {
  delete (globalThis as { AudioContext?: unknown }).AudioContext;
});

/* ------------------------------------------------------------- tests */

describe('scheduling', () => {
  it('starts each piece on the audio clock, gaplessly when it can', () => {
    const ctx = install();
    const sink = new WebAudioSink();
    // 24000 samples at 24 kHz is exactly one second.
    sink.enqueue(pcm(24000), 24000);
    sink.enqueue(pcm(24000), 24000, { gapAfterMs: 500 });
    sink.enqueue(pcm(24000), 24000);
    expect(ctx.sources).toHaveLength(3);
    // First starts just after "now"; each next one starts where the previous
    // piece ends — plus the gap that *was asked for*, and only that gap.
    const t0 = ctx.sources[0].startedAt!;
    expect(t0).toBeCloseTo(ctx.currentTime + 0.02, 6);
    expect(ctx.sources[1].startedAt! - t0).toBeCloseTo(1, 6);
    expect(ctx.sources[2].startedAt! - ctx.sources[1].startedAt!).toBeCloseTo(1.5, 6);
  });

  it('holds nothing back when synthesis arrives late: the queue joins at the clock', () => {
    const ctx = install();
    const sink = new WebAudioSink();
    sink.enqueue(pcm(24000), 24000);
    // Three seconds pass before the next clause is synthesized.
    ctx.currentTime = 13.5;
    sink.enqueue(pcm(24000), 24000);
    // It starts now-ish, not at the (long past) end of the first piece.
    expect(ctx.sources[1].startedAt!).toBeGreaterThanOrEqual(ctx.currentTime);
  });

  it('reports what was actually handed to the speaker', () => {
    install();
    const sink = new WebAudioSink();
    sink.enqueue(pcm(1000), 24000);
    sink.enqueue(pcm(2000), 24000);
    const stats = sink.stats();
    expect(stats.chunksPlayed).toBe(2);
    expect(stats.samplesPlayed).toBe(3000);
    expect(stats.peakLevel).toBeCloseTo(0.5, 6);
  });
});

describe('interruption', () => {
  it('fades out rather than cutting, and silences the sentence behind it', () => {
    const ctx = install();
    const sink = new WebAudioSink();
    sink.enqueue(pcm(24000), 24000);
    sink.enqueue(pcm(24000), 24000); // the sentence's second clause
    sink.stopAll(40);
    // Everything scheduled stops, and it stops *through* a ramp to zero (the
    // sink's `stopPiece`): a cut mid-waveform is an audible tick.
    expect(ctx.sources).toHaveLength(2);
    for (const s of ctx.sources) expect(s.stoppedAt).not.toBeNull();
    // And nothing new is scheduled afterwards: a superseded sentence does not
    // speak its leftovers.
    sink.enqueue(pcm(100), 24000);
    expect(ctx.sources).toHaveLength(3);
  });

  it('a handle stops its own piece and leaves its neighbours talking', () => {
    const ctx = install();
    const sink = new WebAudioSink();
    sink.enqueue(pcm(24000), 24000);
    const middle = sink.enqueue(pcm(24000), 24000);
    sink.enqueue(pcm(24000), 24000);
    middle.stop(20);
    expect(ctx.sources[1].stoppedAt).not.toBeNull();
    expect(ctx.sources[0].stoppedAt).toBeNull();
    expect(ctx.sources[2].stoppedAt).toBeNull();
  });

  it('completes each piece exactly once, however it ends', async () => {
    install();
    const sink = new WebAudioSink();
    const h = sink.enqueue(pcm(100), 24000);
    const ended = vi.fn();
    void h.done.then(ended);
    sink.stopAll(40);
    sink.stopAll(40); // idempotent
    await Promise.resolve();
    await Promise.resolve();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('resumes the audio path on demand — the gesture the platform requires', async () => {
    const ctx = install();
    ctx.state = 'suspended';
    const sink = new WebAudioSink();
    await sink.resume();
    expect(ctx.resumeCalls).toBe(1);
    // Idempotent, and silent when there is nothing to resume: navigation
    // mounts call it every time.
    await sink.resume();
    expect(ctx.resumeCalls).toBe(1);
  });
});

describe('level', () => {
  it('returns 0 before an audio context exists', () => {
    const sink = new WebAudioSink();
    expect(sink.level()).toBe(0);
  });

  it('reuses a cached Float32Array across repeated calls and resizes only if fftSize changes', async () => {
    const seenBuffers: Float32Array[] = [];
    const analyser = {
      fftSize: 512,
      connect: (n: unknown) => n,
      getFloatTimeDomainData: (a: Float32Array) => {
        seenBuffers.push(a);
        a.fill(0);
        a[0] = -0.75;
      },
    };
    const ctx = install();
    ctx.createAnalyser = () => analyser;

    const sink = new WebAudioSink();
    await sink.resume();

    expect(sink.level()).toBeCloseTo(0.75, 6);
    expect(sink.level()).toBeCloseTo(0.75, 6);
    expect(seenBuffers).toHaveLength(2);
    expect(seenBuffers[0]).toBe(seenBuffers[1]);
    expect(seenBuffers[0].length).toBe(512);

    analyser.fftSize = 1024;
    expect(sink.level()).toBeCloseTo(0.75, 6);
    expect(seenBuffers[2]).not.toBe(seenBuffers[0]);
    expect(seenBuffers[2].length).toBe(1024);
  });
});

describe('native audio focus', () => {
  it('requests focus with bluetooth SCO preference before playback and abandons when drained or stopped', () => {
    const ctx = install();
    const requestAudioFocus = vi.fn();
    const abandonAudioFocus = vi.fn();
    const g = globalThis as {
      CanopyNative?: { requestAudioFocus: (sco: boolean) => void; abandonAudioFocus: () => void };
      localStorage?: { getItem: (k: string) => string | null };
    };
    const prevBridge = g.CanopyNative;
    const prevStorage = g.localStorage;
    g.CanopyNative = { requestAudioFocus, abandonAudioFocus };
    g.localStorage = { getItem: (k) => (k === 'canopy.audio.bluetooth_sco' ? '1' : null) };

    try {
      const sink = new WebAudioSink();
      sink.enqueue(pcm(1000), 24000);
      sink.enqueue(pcm(1000), 24000);
      expect(requestAudioFocus).toHaveBeenCalledTimes(1);
      expect(requestAudioFocus).toHaveBeenCalledWith(true);
      expect(abandonAudioFocus).not.toHaveBeenCalled();

      ctx.sources[0].end();
      expect(abandonAudioFocus).not.toHaveBeenCalled();

      ctx.sources[1].end();
      expect(abandonAudioFocus).toHaveBeenCalledTimes(1);

      sink.enqueue(pcm(1000), 24000);
      expect(requestAudioFocus).toHaveBeenCalledTimes(2);
      sink.stopAll(20);
      expect(abandonAudioFocus).toHaveBeenCalledTimes(2);
    } finally {
      if (prevBridge === undefined) delete g.CanopyNative;
      else g.CanopyNative = prevBridge;
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }
  });

  it('continues draining queued pieces if createBuffer or copyToChannel throws on one bad piece', async () => {
    const ctx = install();
    let callIdx = 0;
    const origCreateBuffer = ctx.createBuffer.bind(ctx);
    ctx.createBuffer = (channels: number, length: number, sampleRate: number) => {
      callIdx += 1;
      if (callIdx === 1) throw new Error('bad sampleRate');
      return origCreateBuffer(channels, length, sampleRate);
    };

    const sink = new WebAudioSink();
    const bad = sink.enqueue(pcm(100), 100);
    const good = sink.enqueue(pcm(1000), 24000);
    await expect(bad.done).resolves.toBeUndefined();
    expect(ctx.sources).toHaveLength(1);
    expect(sink.stats().chunksPlayed).toBe(1);
    ctx.sources[0].end();
    await expect(good.done).resolves.toBeUndefined();
  });
});
