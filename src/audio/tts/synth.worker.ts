/**
 * The synthesis worker: where the model runs when the map must keep moving.
 *
 * ## Why this is a worker and not a function call
 *
 * Running the voice model on the main thread made the *map* wait for it: model
 * parsing and every synthesis are multi-second, single-threaded wasm work, and
 * the browser UI-audit's pixel sampler — the gate that notices when a page is
 * too busy to draw — timed out on the navigating screen while the model loaded.
 * A driver's map that freezes while the voice warms up is a defect in the sound
 * engine even when every prompt is eventually said.
 *
 * So the model lives here, behind a three-message protocol (`init`, `run`, and
 * the replies), and the main thread spends its time on what a driver sees. The
 * protocol is deliberately dumb: feed tensors in, waveform out. Everything
 * clever — caching, priming, prosody, the queue — stays on the main side where
 * it is testable without a browser.
 */

/// <reference lib="webworker" />

import { loadOrt, createSession } from './ortload';
import type { OrtSession, OrtTensor } from './synth';

interface TensorLike {
  type: string;
  data: Float32Array | BigInt64Array;
  dims: number[];
}

interface Req {
  id: number;
  type: 'init' | 'run' | 'phonemize';
  modelUrl?: string;
  feeds?: Record<string, TensorLike>;
  text?: string;
  dialect?: string;
}

type Res =
  | { id: number; ok: true; waveform?: { data: Float32Array; dims: number[] }; phonemes?: string }
  | { id: number; ok: false; error: string };

/** The session, created once and shared by every `run`. */
let session: Promise<{ session: OrtSession; ort: { Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => OrtTensor } }> | null = null;

function reply(res: Res, transfer?: Transferable[]): void {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(res, transfer ?? []);
}

self.onmessage = async (ev: MessageEvent<Req>) => {
  const { id, type } = ev.data;
  try {
    if (type === 'init') {
      const modelUrl = ev.data.modelUrl ?? '';
      session = (async () => {
        const ort = await loadOrt();
        const res = await fetch(modelUrl);
        // Checked, and loudly: an unnoticed 404 hands the model loader an HTML
        // page and it reports "protobuf parsing failed", which is a lie about
        // what went wrong.
        if (!res.ok) throw new Error(`model ${modelUrl}: HTTP ${res.status}`);
        const model = await res.arrayBuffer();
        return { session: await createSession(new Uint8Array(model), ort), ort };
      })();
      await session;
      reply({ id, ok: true });
      return;
    }
    if (type === 'phonemize') {
      // espeak-ng, compiled to wasm with its dictionary embedded. Its first
      // call costs seconds to initialize — which is exactly why it lives here
      // and not on the thread that draws the map.
      const { phonemizeForSpeech } = await import('./phonemize');
      const phonemes = await phonemizeForSpeech(ev.data.text ?? '', (ev.data.dialect ?? 'en-us') as 'en-us' | 'en-gb');
      reply({ id, ok: true, phonemes });
      return;
    }
    const ready = await (session ?? Promise.reject(new Error('synthesis worker: run before init')));
    const feeds: Record<string, OrtTensor> = {};
    for (const [name, t] of Object.entries(ev.data.feeds ?? {})) {
      feeds[name] = new ready.ort.Tensor(t.type, t.data, t.dims);
    }
    const out = await ready.session.run(feeds);
    const wave = out.waveform ?? out[Object.keys(out)[0]];
    // The waveform is transferred, not copied: it is the one buffer big enough
    // for the copy to matter (a few hundred KB per clause).
    reply({ id, ok: true, waveform: { data: wave.data as Float32Array, dims: wave.dims } }, [(wave.data as Float32Array).buffer]);
  } catch (err) {
    reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
