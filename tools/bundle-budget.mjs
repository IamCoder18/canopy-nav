/**
 * Bundle size budget.
 *
 * This app ships inside an Android WebView on a phone, where the entry chunk is
 * parsed on the main thread before anything is interactive. A 1.4 MB entry chunk
 * existed until it was measured; nothing in the build would have complained about
 * it getting worse again, and "it was slow once" is not a rule.
 *
 * So the sizes are asserted here, on the built output, in the same way the test
 * count is asserted: a number that fails the build when it regresses instead of a
 * note in a document nobody re-reads.
 *
 * Sizes are gzip, because that is what crosses the wire. The budget is
 * deliberately on the *initial* payload rather than the total: MapLibre is
 * large and unavoidable, but it is deferred, so counting it would either force a
 * limit too loose to catch a regression in the entry chunk or one too tight to
 * admit the map at all.
 *
 * Run with: node tools/bundle-budget.mjs
 * Exits non-zero when a budget is exceeded, so it works as a CI step.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assets = join(root, 'dist', 'assets');

/**
 * Budgets in kilobytes, gzip. Raising one is a deliberate edit to this file and
 * should be justified in the commit message — that is the whole mechanism.
 */
const BUDGET = {
  /**
   * JS parsed before the first interaction. React + the whole OSM pipeline.
   *
   * 131 -> 135 with the sound engine's policy layer (§20): `nav/prompts` — the
   * one place that knows what a prompt says, shared by the guidance effect and
   * the pre-synthesis pass — plus the emotion vocabulary it carries. The
   * synthesizer itself is *not* here: the host, the DSP, the phonemizer and the
   * ONNX Runtime arrive on a dynamic import at navigation start.
   *
   * 135 -> 136 with the §20 audit fixes: windowed route placement, accuracy/
   * hysteresis off-route tracking, metres-based progress and the focus-trap
   * helpers are entry code by construction (guidance runs before any lazy
   * screen loads), measured +0.9 kB gzip.
   *
   * 136 -> 138 with the residual fixes: antimeridian-safe geo interpolation
   * and line splitting, the trace_attributes speed-limit enrichment, and
   * the offline costing/avoidance guard in the provider layer — all main-
   * thread route code, measured 137.4 kB gzip.
   */
  entryJs: 138,
  /** Render-blocking CSS on first paint. MapLibre's own CSS is deferred. */
  entryCss: 16,
  /** Everything a cold visit downloads before the map appears. */
  initialTotal: 150,
  /**
   * The deferred MapLibre vendor chunk, named rather than left to
   * "largest". It is a UMD bundle the app cannot shake (see `manualChunks` in
   * `vite.config.ts`) and its floor is measured: 278 kB gzip for maplibre-gl
   * 5.24. The margin is for the library's growth across updates, so a failure
   * here says "the vendor moved" rather than "something got big".
   */
  mapJs: 290,
  /**
   * The offline Valhalla engine's own JS (§17): the UMD glue `valhalla-*.js`
   * the worker loads, and the engine's worker bundle `worker-*.js`. Arrived
   * with the engine; its `.wasm` is not JS and is not counted here (7.3 MB,
   * precached by the service worker because offline routing without it would
   * be a lie). Bounded like the map vendor: this is a vendored engine whose
   * growth is not this app's to absorb silently.
   */
  engineJs: 60,
  /**
   * The speech engine's JS (§20): `phonemizer-*.js` is espeak-ng with its
   * dictionary embedded — the 1.3 MB price of pronouncing "300 m" correctly
   * with no network — `engine-*.js` is the synthesizer orchestration, and
   * `ort.webgpu*.js` is the ONNX Runtime's glue. Arrived with the engine; its
   * wasm is not JS and is not counted here (it lives under `public/tts/`, one
   * copy, loaded by the synthesis worker), and neither is the 88 MB model.
   *
   * 750 kB gzip is a floor, not a target: the measured build is ~730 kB
   * (668 phonemizer + 22 runtime + 4 orchestration), and the margin is the room
   * the orchestration has to grow before the number says so. The phonemizer
   * chunk is deliberately its own: it is loaded *by the worker*, never by the
   * page — merely parsing its embedded dictionary costs seconds on the main
   * thread (§20).
   */
  ttsJs: 750,
  /**
   * The largest single chunk — kept as the catch-all for anything unnamed.
   *
   * 300 -> 750 with the speech engine above: the floor moved from MapLibre
   * (284 kB) to the synthesizer chunk (671 kB), the same open move the other
   * tenants made. A catch-all that ignored the new largest tenant would pass
   * every future build with a number that no longer bounds anything.
   */
  largestChunk: 750,
  /**
   * Every JS byte the build emits, deferred included.
   *
   * 460 -> 490 with the offline engine (§17): the measured floor moved by the
   * engine's ~27 kB gzip (glue + worker + the engine modules in the app
   * chunks). Moved openly, the way the MapLibre vendor floor moved — the
   * number is a floor, and a floor that ignores a new tenant is one that will
   * fail for the wrong reason.
   */
  // Packserver stage 3: PMTiles reader + verified bundle ingest + service
  // settings/client add a measured ~15 kB gzip. Entry/map budgets stay fixed;
  // the runtime host is worker-only so none of this expands boot work.
  //
  // Packserver stage 4 (the import hub and multi-server settings): the entry
  // grows a measured 0.9 kB gzip — the hub itself and the server list model in
  // `settings.ts` — and the deferred pack-flow chunks (PackSetup, the wizard,
  // the import view) add ~12 kB gzip of screens that were previously a single
  // settings panel. Both moves are stated rather than absorbed: 130 -> 131 for
  // the entry, 510 -> 520 for the total.
  //
  // The sound engine (§20): 520 -> 1250. Two deferred chunks arrive with it —
  // the speech engine and the ONNX Runtime glue, ~712 kB gzip together — and
  // the entry grows 4 kB (the prompt vocabulary). None of it is boot work: it
  // is fetched at navigation start, behind a dynamic import, and the number
  // above is what the *build* emits, not what a cold visit pays.
  //
  // Offline/online search v2: 1250 -> 1280 for the deferred Search Worker,
  // SearchClient, native bridge, pluggable online search providers, and
  // SettingsScreen online search controls (~18-20 kB gzip total).
  totalJs: 1280,
};

let failed = false;

/**
 * @param {number} actualBytes measured gzip size, in bytes
 * @param {number} limitKb    budget, in kilobytes (as written in BUDGET)
 * @param {string} label
 */
function check(actualBytes, limitKb, label) {
  const limitBytes = limitKb * 1024;
  const ok = actualBytes <= limitBytes;
  if (!ok) failed = true;
  const deltaBytes = limitBytes - actualBytes;
  const note = ok
    ? `${(deltaBytes / 1024).toFixed(1)} kB under`
    : `${(-deltaBytes / 1024).toFixed(1)} kB OVER`;
  console.log(
    `  ${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(18)} ${(actualBytes / 1024).toFixed(1).padStart(7)} kB` +
    `  (limit ${limitKb} kB, ${note})`,
  );
}

function listAssets() {
  let entries;
  try {
    entries = readdirSync(assets);
  } catch {
    console.error('dist/assets not found. Run `npm run build` first.');
    process.exit(2);
  }
  return entries
    .map((name) => {
      const path = join(assets, name);
      const raw = statSync(path).size;
      return { name, raw, gz: gzipSync(readFileSync(path)).length };
    })
    .sort((a, b) => b.gz - a.gz);
}

const files = listAssets();

/**
 * The entry chunk is the JS `index.html` loads eagerly.
 *
 * Identified by content rather than by filename: Rollup names entry chunks
 * `index-<hash>.js`, but so does every other dynamically-imported screen, and a
 * filename convention would silently start measuring the wrong file the first
 * time a hash or naming scheme changed.
 */
/**
 * The assets `index.html` loads eagerly.
 *
 * Read from the HTML rather than inferred from filenames. Rollup gives the entry
 * chunk and its stylesheet independent content hashes, so deriving one name from
 * the other silently measures nothing; and only the entry assets appear in the
 * HTML at all, which is exactly the set that blocks first paint.
 */
function findEntryAssets() {
  const html = readFileSync(join(root, 'dist', 'index.html'), 'utf8');
  const urls = [
    ...[...html.matchAll(/<script[^>]+src="\/([^"]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/([^"]+)"/g)].map((m) => m[1]),
  ];
  if (urls.length === 0) {
    console.error('no module script found in dist/index.html — is the build sane?');
    process.exit(2);
  }
  return urls
    .map((u) => files.find((f) => f.name === u.split('/').pop()))
    .filter(Boolean);
}

console.log('\nbundle budget (gzip)\n');

const entryAssets = findEntryAssets();
const entry = entryAssets.filter((f) => f.name.endsWith('.js'));
const entryCss = entryAssets.filter((f) => f.name.endsWith('.css'));

for (const f of entry) {
  check(f.gz, BUDGET.entryJs, `entry js ${f.name.slice(0, 12)}…`);
}
for (const f of entryCss) {
  check(f.gz, BUDGET.entryCss, `entry css ${f.name.slice(0, 12)}…`);
}
if (entry.length === 0) {
  console.error('  FAIL  no entry js found in index.html');
  process.exit(2);
}
if (entryCss.length === 0) {
  // Not a failure, but worth saying: an app with no render-blocking CSS is
  // either very small or has lost its stylesheet.
  console.log('  WARN  no entry css — confirm styles are inlined or lazy-loaded on purpose');
}

const entryGz = entryAssets.reduce((n, f) => n + f.gz, 0);
check(entryGz, BUDGET.initialTotal, 'initial total');

const js = files.filter((f) => f.name.endsWith('.js'));
const mapVendor = js.filter((f) => f.name.startsWith('maplibre-'));
for (const f of mapVendor) {
  check(f.gz, BUDGET.mapJs, `map vendor ${f.name.slice(0, 14)}…`);
}
if (mapVendor.length === 0) {
  // The split reverting would put MapLibre back inside the map chunk and every
  // app change would again invalidate a megabyte of vendor JavaScript in each
  // driver's cache. That is exactly the regression a budget exists for, so it
  // fails rather than warns.
  console.log('  FAIL  no MapLibre vendor chunk — is `manualChunks` still set in vite.config.ts?');
  failed = true;
}
const engineVendor = js.filter((f) => /^(valhalla|worker)-/.test(f.name));
for (const f of engineVendor) {
  check(f.gz, BUDGET.engineJs, `engine ${f.name.slice(0, 14)}…`);
}
if (engineVendor.length === 0) {
  // Not a failure: an app that drops the offline engine legitimately drops
  // these with it. Worth one line so the drop is a decision and not a hash.
  console.log('  WARN  no offline-engine chunks — the engine assets are gone from the build');
}
const ttsVendor = js.filter((f) => /^(engine-|phonemizer-|ort\.webgpu)/.test(f.name));
for (const f of ttsVendor) {
  check(f.gz, BUDGET.ttsJs, `speech ${f.name.slice(0, 14)}…`);
}
if (ttsVendor.length === 0) {
  // Not a failure: the same shape as the engine chunks above — an app that
  // drops voice guidance drops these with it, and this line makes that a
  // visible decision rather than a renamed hash.
  console.log('  WARN  no speech chunks — the synthesizer is gone from the build');
}
check(Math.max(...js.map((f) => f.gz)), BUDGET.largestChunk, 'largest chunk');
check(js.reduce((n, f) => n + f.gz, 0), BUDGET.totalJs, 'total js');

console.log(`\n${files.length} assets, ${(js.reduce((n, f) => n + f.raw, 0) / 1024 / 1024).toFixed(2)} MB raw js\n`);

if (failed) {
  console.error('bundle budget exceeded.');
  process.exit(1);
}
console.log('within budget.');
