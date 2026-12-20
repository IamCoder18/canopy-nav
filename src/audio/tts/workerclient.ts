/**
 * The main thread's end of the synthesis worker.
 *
 * Presents a worker as an `OrtSession` — the same interface the tests hand the
 * engine a real one through — so `synthesize()` and everything above it do not
 * know or care where the model runs. Tensors are handed over as plain data and
 * rebuilt inside the worker with its own runtime; the waveform comes back
 * transferred.
 *
 * The `OrtRuntime` this exposes (`plainOrt`) only *holds* tensor data; it never
 * executes anything, which is exactly what a session living in a worker needs
 * from its caller.
 */

import type { OrtRuntime, OrtSession, OrtTensor } from './synth';

export class PlainTensor implements OrtTensor {
  constructor(
    public type: string,
    public data: Float32Array | BigInt64Array,
    public dims: number[],
  ) { /* plain data, executed elsewhere */ }
}

/**
 * A runtime that only constructs tensors.
 *
 * `InferenceSession.create` is unreachable through this on purpose: the whole
 * point of the worker is that no session is ever created on the main thread,
 * and an unreachable method that throws says so the first time it is touched.
 */
export const plainOrt: OrtRuntime = {
  InferenceSession: {
    create: async () => {
      throw new Error('synthesis runs in the worker; no session exists on the main thread');
    },
  },
  Tensor: PlainTensor,
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class WorkerSession implements OrtSession {
  private pending = new Map<number, Pending>();
  private nextId = 1;

  private constructor(private readonly worker: Worker) {
    worker.onmessage = (ev: MessageEvent) => {
      const { id, ok, waveform, phonemes, error } = ev.data as {
        id: number;
        ok: boolean;
        waveform?: { data: Float32Array; dims: number[] };
        phonemes?: string;
        error?: string;
      };
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (!ok) p.reject(new Error(error ?? 'synthesis worker failed'));
      else if (phonemes !== undefined) p.resolve(phonemes);
      else p.resolve(waveform ? { waveform: new PlainTensor('float32', waveform.data, waveform.dims) } : {});
    };
    worker.onerror = (ev) => {
      const err = new Error(`synthesis worker: ${ev.message ?? 'crashed'}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  /**
   * Start the worker and load the model it will serve.
   *
   * The timeout is generous on purpose — a first load is 88 MB of model on a
   * phone that is also drawing a map — but it is not infinite: a worker that
   * never answers must surface as a failed engine (`isAvailable() === false`)
   * rather than a mute button that promises speech forever.
   */
  static async start(modelUrl: string, timeoutMs = 120_000): Promise<WorkerSession> {
    const worker = new Worker(new URL('./synth.worker.ts', import.meta.url), { type: 'module' });
    const session = new WorkerSession(worker);
    try {
      await session.rpc('init', { modelUrl }, timeoutMs);
    } catch (e) {
      // Terminate before the caller falls back to the main thread: a wedged
      // worker left running would keep burning CPU next to the fallback.
      session.terminate();
      throw e;
    }
    return session;
  }

  async run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>> {
    // Plain objects across the boundary: the tensors here are holders, and the
    // worker rebuilds them against its own runtime.
    const plain: Record<string, { type: string; data: Float32Array | BigInt64Array; dims: number[] }> = {};
    for (const [name, t] of Object.entries(feeds)) plain[name] = { type: t.type, data: t.data, dims: t.dims };
    return this.rpc('run', { feeds: plain }, 60_000) as Promise<Record<string, OrtTensor>>;
  }

  /**
   * Text to IPA, in the worker.
   *
   * The phonemizer is espeak-ng compiled to wasm and its first call costs
   * seconds to initialize — seconds the map would spend frozen if it happened
   * here. Same seam as `run`: the engine does not know where phonemes come
   * from.
   */
  phonemize(text: string, dialect: string): Promise<string> {
    return this.rpc('phonemize', { text, dialect }, 30_000) as Promise<string>;
  }

  /** One request/response over the worker, with a deadline. */
  private rpc(type: 'init' | 'run' | 'phonemize', payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`synthesis worker: ${type} timed out after ${timeoutMs} ms`));
        // A worker that missed its deadline is wedged, not slow: stop it (and
        // fail anything else in flight) rather than leaving it spinning.
        this.terminate();
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  /** Stop the worker. A finished app does not leave a synthesizer running. */
  terminate(): void {
    const err = new Error('synthesis worker terminated');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.worker.terminate();
  }
}
