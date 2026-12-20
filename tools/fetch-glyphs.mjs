/**
 * Fetch the bundled map glyphs (Noto Sans Regular + Bold, codepoint ranges
 * 0-255 .. 768-1023) from tiles.openfreemap.org into `public/fonts/`, so the
 * offline basemap renders labels with no network.
 *
 * Mirrors `tools/fetch-tts.mjs`: every file is size- and SHA-256-pinned, an
 * existing file that already matches is kept, downloads land under a `.part`
 * name and are renamed into place, and a corrupt download is never left
 * behind. The `.pbf` glyph ranges are protobuf (MapLibre glyph format), not
 * gzip, so verification is the hash pin plus a non-empty check rather than a
 * gzip-magic check — the pins below are the bytes measured from the upstream
 * files this app ships.
 *
 * Usage:
 *   npm run glyphs:fetch            # download anything missing or wrong
 *   npm run glyphs:fetch -- --force # re-download everything
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'public', 'fonts');
const BASE = 'https://tiles.openfreemap.org/fonts';

const RANGES = ['0-255', '256-511', '512-767', '768-1023'];
/** [font stack as served, local directory]. Upstream names contain spaces. */
const FONTS = [
  { stack: 'Noto Sans Regular', dir: 'Noto Sans Regular' },
  { stack: 'Noto Sans Bold', dir: 'Noto Sans Bold' },
];

/** Size + SHA-256 pins for every shipped range file (measured 2026-12-19). */
const PINS = {
  'Noto Sans Regular/0-255.pbf': { bytes: 76580, sha256: 'ef1f38a3f1978591e846e9eaddf8a54f7047f546fc6aaed7872cc53151a5de78' },
  'Noto Sans Regular/256-511.pbf': { bytes: 127219, sha256: '992557f9e2574cfb9a75e16c7b52832578849772b7c9a6e480d6213fb008fe5d' },
  'Noto Sans Regular/512-767.pbf': { bytes: 95728, sha256: 'a4c5cdf9623cb0bf7e9c6b0e8be4bf38b524bc29819dd2276c8ca63d5e43dd21' },
  'Noto Sans Regular/768-1023.pbf': { bytes: 74752, sha256: '6e27cdd6edce5b11c469a24b333ecefc0d4b082491b71d6924ce0be6eeba71c3' },
  'Noto Sans Bold/0-255.pbf': { bytes: 81170, sha256: 'f60ce4cb899455c2203bd8293b550394ade53ffce8032bf9cc7f59255e49259c' },
  'Noto Sans Bold/256-511.pbf': { bytes: 134545, sha256: '77c830f114b84a58f8829ca1eac4627a6a688bbce4bdb6a04de00f98fa74bb52' },
  'Noto Sans Bold/512-767.pbf': { bytes: 101458, sha256: 'c0f1fee1a46851224f1c962c6f3d35bd450122125ed18870f39e82d0b962a545' },
  'Noto Sans Bold/768-1023.pbf': { bytes: 78937, sha256: '3c7ea7f7b52a97c75bfc123a303badd4fd7c5eaa1bfe66ebaba38cf3fce16ee7' },
};

const force = process.argv.includes('--force');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function ok(path, pin) {
  if (force || !existsSync(path)) return false;
  if (statSync(path).size !== pin.bytes) return false;
  return sha256(readFileSync(path)) === pin.sha256;
}

async function fetchOne(font, range) {
  const rel = `${font.dir}/${range}.pbf`;
  const pin = PINS[rel];
  const dest = join(DEST, rel);
  mkdirSync(dirname(dest), { recursive: true });
  if (ok(dest, pin)) {
    console.log(`  ok    ${rel} (${(pin.bytes / 1024).toFixed(1)} KiB)`);
    return true;
  }
  console.log(`  get   ${rel}`);
  const url = `${BASE}/${encodeURIComponent(font.stack)}/${range}.pbf`;
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`  FAIL  ${rel}: HTTP ${res.status} ${res.statusText}`);
    return false;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) {
    console.error(`  FAIL  ${rel}: empty response`);
    return false;
  }
  if (buf.length !== pin.bytes) {
    console.error(`  FAIL  ${rel}: expected ${pin.bytes} bytes, got ${buf.length}`);
    return false;
  }
  const hash = sha256(buf);
  if (hash !== pin.sha256) {
    console.error(`  FAIL  ${rel}: sha256 ${hash} != pinned ${pin.sha256}`);
    return false;
  }
  const tmp = `${dest}.part`;
  writeFileSync(tmp, buf);
  renameSync(tmp, dest);
  return true;
}

console.log('map glyphs -> public/fonts/');
let allOk = true;
for (const font of FONTS) {
  for (const range of RANGES) {
    if (!(await fetchOne(font, range))) {
      allOk = false;
      const dest = join(DEST, font.dir, `${range}.pbf`);
      if (existsSync(dest)) unlinkSync(dest); // never leave a corrupt file behind
    }
  }
}

if (!allOk) {
  console.error('\nglyphs:fetch failed — the offline basemap would have no bundled labels.');
  process.exit(1);
}
console.log('done.');
