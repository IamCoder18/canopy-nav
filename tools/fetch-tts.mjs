/**
 * Fetch the local speech assets: the Kokoro model, its voices, and the ONNX
 * Runtime wasm build.
 *
 * ## Why this exists
 *
 * The sound engine speaks with a neural text-to-speech model that runs *inside
 * the app* — no system TTS service, no cloud API, nothing that needs a radio.
 * That is a requirement, not a preference: this app routes, searches and
 * navigates offline, and guidance that dies at the county line is not guidance.
 * A model is not source code, so it is not committed to git — it is fetched
 * here, from the release it was measured with, and every byte is pinned by
 * SHA-256 so a re-run produces the same APK contents (or fails loudly).
 *
 * ## What lands where
 *
 *   public/tts/kokoro/onnx/model_quantized.onnx  the 82M-parameter voice model (int8)
 *   public/tts/kokoro/{config,tokenizer*}.json   the tokenizer it was trained with
 *   public/tts/kokoro/voices/*.bin               per-voice prosody styles (522 kB each)
 *   public/tts/ort/ort-wasm-simd-threaded.jsep.wasm  the ONNX Runtime wasm build
 *
 * `public/` is copied verbatim into the web bundle and from there into the APK's
 * `assets/public/`, so the finished app synthesizes speech with zero network.
 * The whole directory is gitignored (it is ~90 MB of model, not source) and is
 * recreated by this script.
 *
 * ## Usage
 *
 *   npm run tts:fetch          # download anything missing or wrong
 *   npm run tts:fetch -- --force   # re-download everything
 *
 * Exits non-zero when a download is missing or its hash does not match, so it
 * works as a build step (the release workflow runs it before `npm run sync`).
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'public', 'tts');

/**
 * The upstream release, pinned to a commit rather than to `main`.
 *
 * `onnx-community/Kokoro-82M-v1.0-ONNX` at commit `1939ad2` (measured for this
 * project: model_quantized.onnx synthesizes at RTF 0.4 on a desktop CPU and
 * ~1.1 through the WebView wasm fallback). Apache-2.0, the same license as
 * this app's other vendored engines.
 */
const BASE = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231';

/**
 * Every downloaded file: where it lands locally, where it comes from upstream,
 * and the size and SHA-256 it must have.
 *
 * `path` (local) and `src` (upstream) differ only by the `kokoro/` directory
 * the local layout nests under — kept separate because the two trees are
 * independent and silently conflating them 404s.
 *
 * Hashes rather than "whatever main serves": a model silently changed upstream
 * changes every prompt the app ever says, and a speech regression that arrives
 * through a fetch is the hardest kind to notice. Pinning makes the build
 * reproducible and makes an upstream rewrite a visible failure here.
 */
const FILES = [
  { path: 'kokoro/config.json', src: 'config.json', bytes: 44, sha256: 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f' },
  { path: 'kokoro/tokenizer.json', src: 'tokenizer.json', bytes: 3497, sha256: '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34' },
  { path: 'kokoro/tokenizer_config.json', src: 'tokenizer_config.json', bytes: 113, sha256: 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20' },
  {
    path: 'kokoro/onnx/model_quantized.onnx',
    src: 'onnx/model_quantized.onnx',
    bytes: 92361116,
    sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478',
    note: '82M-parameter VITS, int8 — ~92 MB is the whole cost of a voice that needs no server',
  },
  // The voices the emotion profiles pick from (see `src/audio/tts/emotion.ts`).
  // Each is a 510×256 prosody style tensor, not audio: the model interpolates
  // *how* to say things from it, which is what makes the same words soft or
  // urgent.
  { path: 'kokoro/voices/af_heart.bin', src: 'voices/af_heart.bin', bytes: 522240, sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b', note: 'warm female (US)' },
  { path: 'kokoro/voices/af_bella.bin', src: 'voices/af_bella.bin', bytes: 522240, sha256: 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b', note: 'energetic female (US)' },
  { path: 'kokoro/voices/af_nicole.bin', src: 'voices/af_nicole.bin', bytes: 522240, sha256: 'cd2191ab31b914ed7b318416b0e4440fdf392ddad9106a060819aa600a64f59a', note: 'clear female (US)' },
  { path: 'kokoro/voices/am_michael.bin', src: 'voices/am_michael.bin', bytes: 522240, sha256: '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1', note: 'calm male (US)' },
  { path: 'kokoro/voices/am_fenrir.bin', src: 'voices/am_fenrir.bin', bytes: 522240, sha256: 'c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43', note: 'energetic male (US)' },
  { path: 'kokoro/voices/bf_emma.bin', src: 'voices/bf_emma.bin', bytes: 522240, sha256: '669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73', note: 'female (British)' },
];

/**
 * The ONNX Runtime wasm build, copied from the installed npm package.
 *
 * More than one file: since 1.22 the runtime loads its wasm through a small
 * `.mjs` glue module, so copying only the `.wasm` — the obvious file — leaves
 * the runtime fetching a module that does not exist and the engine dead on its
 * feet (it was, for a while; see §20).
 *
 * Exactly one pair, and it is the asyncify one: synthesis runs the wasm
 * execution provider by design (`src/audio/tts/ortload.ts` — WebGPU fought the
 * map for the GPU and lost). The other variants this package ships — the jsep
 * pair for the WebGPU provider and the plain pair for the wasm-only entry —
 * are ~44 MB of files nothing loads, and they rode along in the APK once. If
 * WebGPU is ever re-enabled, `ort-wasm-simd-threaded.jsep.mjs` and
 * `.jsep.wasm` come back here; the runtime names them itself, and a missing
 * one fails in the same obvious way.
 */
const ORT_WASM = {
  dir: join(ROOT, 'node_modules', 'onnxruntime-web', 'dist'),
  to: join(DEST, 'ort'),
  files: [
    'ort-wasm-simd-threaded.asyncify.mjs',
    'ort-wasm-simd-threaded.asyncify.wasm',
  ],
};

const force = process.argv.includes('--force');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Existing file that already matches: the common case, and cheap to prove. */
function ok(path, bytes, hash) {
  if (force || !existsSync(path)) return false;
  if (statSync(path).size !== bytes) return false;
  return sha256(readFileSync(path)) === hash;
}

async function fetchOne(file) {
  const dest = join(DEST, file.path);
  mkdirSync(dirname(dest), { recursive: true });
  if (ok(dest, file.bytes, file.sha256)) {
    console.log(`  ok    ${file.path} (${(file.bytes / 1024 / 1024).toFixed(1)} MB)`);
    return true;
  }
  console.log(`  get   ${file.path} (${(file.bytes / 1024 / 1024).toFixed(1)} MB)${file.note ? ` — ${file.note}` : ''}`);
  const res = await fetch(`${BASE}/${file.src}`);
  if (!res.ok) {
    console.error(`  FAIL  ${file.path}: HTTP ${res.status} ${res.statusText}`);
    return false;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== file.bytes) {
    console.error(`  FAIL  ${file.path}: expected ${file.bytes} bytes, got ${buf.length}`);
    return false;
  }
  const hash = sha256(buf);
  if (hash !== file.sha256) {
    console.error(`  FAIL  ${file.path}: sha256 ${hash} != pinned ${file.sha256}`);
    return false;
  }
  // Written under a temporary name and renamed: a half-written 92 MB file that
  // looks complete is worse than no file at all, because every later run would
  // trust its presence.
  const tmp = `${dest}.part`;
  writeFileSync(tmp, buf);
  renameSync(tmp, dest);
  return true;
}

console.log('speech assets -> public/tts/');
let allOk = true;

if (!existsSync(ORT_WASM.dir)) {
  console.error(`  FAIL  onnxruntime-web is not installed (missing ${ORT_WASM.dir}); run npm ci`);
  allOk = false;
} else {
  mkdirSync(ORT_WASM.to, { recursive: true });
  let total = 0;
  for (const f of ORT_WASM.files) {
    const from = join(ORT_WASM.dir, f);
    if (!existsSync(from)) {
      console.error(`  FAIL  onnxruntime-web is missing ${f}; run npm ci`);
      allOk = false;
      continue;
    }
    copyFileSync(from, join(ORT_WASM.to, f));
    total += statSync(from).size;
  }
  console.log(`  ok    ort/ (${ORT_WASM.files.length} runtime files, ${(total / 1024 / 1024).toFixed(1)} MB, from onnxruntime-web)`);
}

for (const file of FILES) {
  if (!(await fetchOne(file))) {
    allOk = false;
    const dest = join(DEST, file.path);
    if (existsSync(dest)) unlinkSync(dest); // never leave a corrupt file behind
  }
}

if (!allOk) {
  console.error('\ntts:fetch failed — the app would build without a working voice.');
  process.exit(1);
}
console.log('done.');
