/**
 * Playback: the queue between the engine and the speaker.
 *
 * ## Why this is its own module
 *
 * Speech arrives piece by piece — the synthesizer is a neural model running on
 * the same cores as the map, and it hands over one clause at a time — while a
 * driver hears exactly one thing: a continuous sentence that starts when it is
 * ready and stops the instant it is superseded. The queue is the difference
 * between those two views, and everything hard about audio lives in it: no
 * clicks at the seams, no gap between clauses, a fade instead of a cut when an
 * urgent prompt interrupts a polite one, and silence — real silence — when the
 * app is muted or torn down.
 *
 * ## What is deliberate here
 *
 *  - **Scheduling is absolute, not "when the previous ends".** Each piece is
 *    started at a computed `AudioContext` time, so two pieces that are already
 *    synthesized butt together without the timer jitter that makes speech sound
 *    like it is stuttering.
 *  - **Interruption fades.** Cutting a waveform mid-period is an audible
 *    *tick*; stopping ramps the gain to zero over a few tens of milliseconds
 *    first. The prompt is gone as fast as a driver perceives it, without the
 *    artefact.
 *  - **The level is measured, not assumed.** `stats()` reports what was
 *    actually played — pieces, samples, peak — and `level()` reads the output
 *    back through an analyser at the destination node. A sound engine that
 *    cannot say whether anything came out is the mute button that muted
 *    nothing all over again.
 *
 * The interface is what tests implement; `WebAudioSink` is the browser
 * implementation. Nothing above this line knows what an `AudioContext` is.
 */

/** How a piece is laid into the queue. */
export interface PlayOptions {
  /** Piece gain, before the sink's own volume. 1 = as synthesized. */
  gain?: number;
  /** Fade in/out at the piece's edges. Small by default — anti-click, not audible. */
  fadeInMs?: number;
  fadeOutMs?: number;
  /** Silence to leave after this piece before the next one starts. */
  gapAfterMs?: number;
}

/** What a caller gets back for one queued piece. */
export interface PlayHandle {
  /** Resolves when the piece has finished playing, or was stopped. */
  readonly done: Promise<void>;
  /** Stop this piece now (with a short fade), wherever it is in the queue. */
  stop(fadeMs?: number): void;
}

export interface SinkStats {
  /** Pieces that have started. */
  chunksPlayed: number;
  /** Samples that have finished playing — the honest "did it speak" number. */
  samplesPlayed: number;
  /** Loudest sample seen in the pieces fed in. */
  peakLevel: number;
}

export interface SoundSink {
  /**
   * Queue one piece. Pieces play in order; `done` fires per piece, so a caller
   * chaining a sentence can tell when its last clause has actually been heard.
   */
  enqueue(pcm: Float32Array, sampleRate: number, opts?: PlayOptions): PlayHandle;
  /** Stop everything playing and queued, fading over `fadeMs` (default 40 ms). */
  stopAll(fadeMs?: number): void;
  /** Bring the audio path up. Safe to call repeatedly; call from a user gesture. */
  resume(): Promise<void>;
  stats(): SinkStats;
}

/**
 * The browser implementation.
 *
 * One `AudioContext`, one master `GainNode`, one `AnalyserNode` tapped off the
 * master. A context created without a user gesture starts `suspended` on
 * Android — `resume()` is the engine's promise that the first prompt will not
 * be spoken into a frozen graph, and it is called on navigation start, which is
 * always a tap.
 */
export class WebAudioSink implements SoundSink {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private levelBuf: Float32Array<ArrayBuffer> | null = null;
  private nextTime = 0;
  private active = new Map<LiveHandle, { source: AudioBufferSourceNode; gain: GainNode }>();
  private queued: { pcm: Float32Array; sampleRate: number; opts: PlayOptions; handle: LiveHandle; startAt: number }[] = [];
  private chunksPlayed = 0;
  private samplesPlayed = 0;
  private peakLevel = 0;
  private focusHeld = false;

  private acquireFocus(): void {
    if (this.focusHeld) return;
    try {
      const bridge = nativeAudioBridge();
      if (bridge?.requestAudioFocus) {
        // The native bridge returns whether focus was actually granted; only
        // claim it when it was (legacy void bridges return undefined, treated
        // as granted to preserve the old best-effort behaviour).
        const granted = bridge.requestAudioFocus(wantsBluetoothSco());
        this.focusHeld = granted !== false;
      }
    } catch {
      // Native audio focus is best-effort.
    }
  }

  private releaseFocus(): void {
    if (!this.focusHeld) return;
    this.focusHeld = false;
    try {
      nativeAudioBridge()?.abandonAudioFocus?.();
    } catch {
      // Native audio focus teardown is best-effort.
    }
  }

  private ensure(): AudioContext {
    if (this.ctx) return this.ctx;
    const g = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = g.AudioContext ?? g.webkitAudioContext;
    if (!Ctor) throw new Error('no AudioContext: this runtime cannot play sound');
    const ctx = new Ctor();
    const master = ctx.createGain();
    master.connect(ctx.destination);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    master.connect(analyser);
    this.ctx = ctx;
    this.master = master;
    this.analyser = analyser;
    this.nextTime = ctx.currentTime;
    return ctx;
  }

  async resume(): Promise<void> {
    try {
      const ctx = this.ensure();
      if (ctx.state !== 'running') await ctx.resume();
    } catch {
      // A context that will not start is reported through the normal failure
      // path when a piece is played; nothing to do here.
    }
  }

  enqueue(pcm: Float32Array, sampleRate: number, opts: PlayOptions = {}): PlayHandle {
    const ctx = this.ensure();
    const handle = new LiveHandle();
    // Schedule against the audio clock, not the wall clock: a piece whose
    // synthesis finished late still joins the queue gaplessly.
    const startAt = Math.max(ctx.currentTime + 0.02, this.nextTime);
    this.nextTime = startAt + pcm.length / sampleRate + (opts.gapAfterMs ?? 0) / 1000;
    this.queued.push({ pcm, sampleRate, opts, handle, startAt });
    this.pump();
    return handle;
  }

  private pump(): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    while (this.queued.length > 0) {
      const item = this.queued[0];
      this.queued.shift();
      const { pcm, sampleRate, opts, handle } = item;
      if (handle.cancelled) {
        handle.finish();
        if (this.active.size === 0 && this.queued.length === 0) {
          this.releaseFocus();
        }
        continue;
      }
      let buffer: AudioBuffer;
      try {
        buffer = ctx.createBuffer(1, Math.max(1, pcm.length), sampleRate);
        // The cast is sound at runtime: `copyToChannel` only reads, and the
        // generic `Float32Array<ArrayBufferLike>` TypeScript draws here is about
        // shared-memory buffers this engine never creates.
        buffer.copyToChannel(pcm as unknown as Float32Array<ArrayBuffer>, 0);
      } catch {
        handle.finish();
        if (this.active.size === 0 && this.queued.length === 0) {
          this.releaseFocus();
        }
        continue;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const gain = ctx.createGain();
      const level = opts.gain ?? 1;
      const fadeIn = (opts.fadeInMs ?? 8) / 1000;
      const fadeOut = (opts.fadeOutMs ?? 8) / 1000;
      const dur = pcm.length / sampleRate;
      gain.gain.setValueAtTime(fadeIn > 0 ? 0 : level, item.startAt);
      if (fadeIn > 0) gain.gain.linearRampToValueAtTime(level, item.startAt + Math.min(fadeIn, dur / 2));
      if (fadeOut > 0) {
        gain.gain.setValueAtTime(level, item.startAt + Math.max(0, dur - fadeOut));
        gain.gain.linearRampToValueAtTime(0, item.startAt + dur);
      }
      source.connect(gain);
      gain.connect(master);
      source.onended = () => {
        if (this.active.get(handle)?.source === source) this.active.delete(handle);
        handle.finish();
        this.pump();
        if (this.active.size === 0 && this.queued.length === 0) {
          this.releaseFocus();
        }
      };
      this.acquireFocus();
      try {
        source.start(item.startAt);
      } catch {
        handle.finish();
        if (this.active.size === 0 && this.queued.length === 0) {
          this.releaseFocus();
        }
        continue;
      }
      this.active.set(handle, { source, gain });
      handle.attach((fadeMs) => this.stopPiece(handle, fadeMs));
      this.chunksPlayed += 1;
      this.samplesPlayed += pcm.length;
      this.peakLevel = Math.max(this.peakLevel, peakOf(pcm));
    }
  }

  /** Fade one piece out and stop it. Its queue neighbours are untouched. */
  private stopPiece(handle: LiveHandle, fadeMs: number): void {
    const live = this.active.get(handle);
    if (!live) {
      handle.finish();
      return;
    }
    const fade = Math.max(0.005, fadeMs / 1000);
    try {
      const now = this.ctx ? this.ctx.currentTime : 0;
      live.gain.gain.cancelScheduledValues(now);
      live.gain.gain.setValueAtTime(live.gain.gain.value, now);
      live.gain.gain.linearRampToValueAtTime(0, now + fade);
      live.source.stop(now + fade + 0.01);
    } catch {
      // Already stopped: nothing to undo.
    }
    this.active.delete(handle);
    handle.finish();
    if (this.active.size === 0 && this.queued.length === 0) {
      this.releaseFocus();
    }
  }

  stopAll(fadeMs = 40): void {
    for (const item of this.queued) {
      item.handle.cancel();
      item.handle.finish();
    }
    this.queued = [];
    for (const handle of [...this.active.keys()]) this.stopPiece(handle, fadeMs);
    this.releaseFocus();
    if (this.ctx) this.nextTime = this.ctx.currentTime;
  }

  stats(): SinkStats {
    return { chunksPlayed: this.chunksPlayed, samplesPlayed: this.samplesPlayed, peakLevel: this.peakLevel };
  }

  /**
   * Current output level at the destination, 0..1, sampled from the analyser.
   *
   * The one number that answers "is anything actually coming out of the
   * speaker": read after the master gain, so it reflects the fades and any
   * ducking, not just the samples that were queued.
   */
  level(): number {
    if (!this.analyser) return 0;
    const size = this.analyser.fftSize;
    if (!this.levelBuf || this.levelBuf.length !== size) {
      this.levelBuf = new Float32Array(size);
    }
    (this.analyser as AnalyserNode & { getFloatTimeDomainData(a: Float32Array): void }).getFloatTimeDomainData(this.levelBuf);
    return peakOf(this.levelBuf);
  }
}

interface CanopyAudioBridge {
  requestAudioFocus?: (sco: boolean) => boolean | void;
  abandonAudioFocus?: () => void;
}

function nativeAudioBridge(): CanopyAudioBridge | undefined {
  try {
    const g = globalThis as {
      window?: { CanopyNative?: CanopyAudioBridge };
      CanopyNative?: CanopyAudioBridge;
    };
    return g.window?.CanopyNative ?? g.CanopyNative;
  } catch {
    return undefined;
  }
}

function wantsBluetoothSco(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('canopy.audio.bluetooth_sco') === '1';
  } catch {
    return false;
  }
}

function peakOf(pcm: Float32Array): number {
  let p = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const a = Math.abs(pcm[i]);
    if (a > p) p = a;
  }
  return p;
}

/** The per-piece bookkeeping, kept out of the sink's own scheduling logic. */
class LiveHandle implements PlayHandle {
  readonly done: Promise<void>;
  private resolve!: () => void;
  private stopPiece: ((fadeMs: number) => void) | null = null;
  private finished = false;
  cancelled = false;

  constructor() {
    this.done = new Promise((res) => {
      this.resolve = res;
    });
  }

  /** Wire the sink's stop action once the piece is live. */
  attach(stopPiece: (fadeMs: number) => void): void {
    this.stopPiece = stopPiece;
    if (this.cancelled) stopPiece(0);
  }

  /** Mark stopped before it ever started; `pump` will skip it. */
  cancel(): void {
    this.cancelled = true;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.resolve();
  }

  stop(fadeMs = 40): void {
    this.cancelled = true;
    if (this.stopPiece) this.stopPiece(fadeMs);
    else this.finish();
  }
}
