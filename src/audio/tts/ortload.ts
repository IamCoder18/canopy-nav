/**
 * Loading the ONNX Runtime and the voice model — the browser half of synthesis.
 *
 * Shared by the synthesis worker (`synth.worker.ts`) and the main-thread
 * fallback in `host.ts`, because both need exactly this and neither should
 * guess at it: where the runtime's wasm lives (inside the app, never a CDN —
 * see `ORT_WASM_BASE`), and which execution provider to try first.
 *
 * ## Why WebGPU first and wasm second
 *
 * WebGPU is the difference between a prompt that is ready before the driver
 * reaches the turn and one that is not — roughly 3× the speed of the wasm
 * fallback where it works. But it is also where drivers' devices differ most
 * (and where a WebView with a flaky GPU driver fails most spectacularly), so
 * the fallback is not a formality: it is tried on any failure, including a
 * session that creates and then throws on its first run.
 */

import type { OrtRuntime, OrtSession } from './synth';

/** Where the speech assets live. `public/tts/`, copied into the APK as-is. */
export const TTS_BASE = './tts/kokoro/';
export const ORT_WASM_BASE = './tts/ort/';

/**
 * A URL for one of the app's own assets, correct in both contexts.
 *
 * Relative URLs resolve against the *document* on the main thread and against
 * the *worker script* inside a worker — which turned `./tts/kokoro/...` into a
 * fetch of `/assets/tts/kokoro/...`, a 404 whose HTML page the model loader
 * then tried to parse as protobuf. Every asset URL that crosses into the
 * worker goes through this instead.
 */
export function appUrl(rel: string): string {
  const base = new URL(import.meta.env.BASE_URL || '/', self.location.origin).href;
  return new URL(rel, base).href;
}

export async function loadOrt(): Promise<OrtRuntime & { env: { wasm: { wasmPaths: string } } }> {
  // The WebGPU build covers both execution providers: it *can* use the GPU and
  // falls back to wasm within the same runtime. One bundle, one wasm binary.
  const mod = await import('onnxruntime-web/webgpu');
  const ort = mod as unknown as OrtRuntime & { env: { wasm: { wasmPaths: string } } };
  // Without this the runtime looks for its wasm next to whatever CDN it last
  // saw — in an app whose entire point is that there is no network.
  //
  // The base is the *app's*, not the module's: inside the synthesis worker
  // `self.location` is the worker script's own URL (`/assets/synth.worker-*.js`),
  // and resolving against it produced `/assets/tts/ort/...` — a 404 that left
  // the engine silently running on the main thread (measured: the map froze
  // again, and the fallback's console warning was the only trace). The base URL
  // is what the build knows the app is served under, resolved against the
  // origin in both contexts.
  ort.env.wasm.wasmPaths = appUrl(ORT_WASM_BASE);
  return ort;
}

export async function createSession(model: Uint8Array, ort: OrtRuntime): Promise<OrtSession> {
  // Wasm, deliberately — even where WebGPU exists.
  //
  // This was WebGPU-first until it was measured: on a software renderer (and
  // on phone GPUs with slow pipeline compilation) creating the WebGPU session
  // pegs the GPU for seconds, and the map — MapLibre, which *lives* on the GPU —
  // stops drawing. The ui-audit's pixel sampler saw screenshots take 800 ms
  // each and then stop completing at all while the session compiled. A
  // navigation map that freezes while the voice warms up is a worse defect
  // than a synthesizer that is three times slower, and the slowness is already
  // paid for: every prompt is pre-synthesized before it is needed (§20).
  //
  // The session runs in a worker (`synth.worker.ts`), so what is left of the
  // cost — wasm on a spare core — never touches the thread that draws.
  return ort.InferenceSession.create(model, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
}

export async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}
