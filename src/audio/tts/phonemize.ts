/**
 * Phonemization: text to the IPA the synthesizer was trained on.
 *
 * The engine is espeak-ng compiled to wasm (`phonemizer`), which turns English
 * text into IPA reliably and — critically for this app — *locally*: the wasm
 * build embeds the pronunciation dictionary, so a route said at the county line
 * sounds like a route said in the city. The output then passes through a short
 * list of corrections before it reaches the tokenizer.
 *
 * ## Where the corrections come from
 *
 * The synthesizer is Kokoro, and its reference implementation post-processes
 * espeak's output before tokenization (Apache-2.0, hexgrad/kokoro, vendored
 * here rather than pulled in as a dependency). The corrections are not
 * cosmetic; they are the difference between the phonemes the model was trained
 * on and the phonemes espeak emits:
 *
 *  - espeak's English `r` is `ɹ` in the training data, `x` is `k`, `ɬ` is `l`,
 *    and `ʲ` is not a separate token at all.
 *  - "z" before a pause is a `z`, not the `z` espeak puts in "was".
 *  - "hundred" joins its number ("three hundred" without the break).
 *  - The American "ninety" is "ninedy", and the model was trained that way.
 *
 * ## Punctuation survives
 *
 * espeak swallows commas and periods — but they are prosody: the tokenizer has
 * tokens for them and the model raises and lowers pitch on them. So the text is
 * split into punctuation and non-punctuation runs *before* phonemizing, and the
 * punctuation is stitched back in verbatim. This is why a prompt keeps its
 * pause at the comma and its fall at the period instead of running together
 * into one flat clause.
 */

import { phonemize as espeak } from 'phonemizer';

/** The dialects this app speaks: American for the default voice, British for its GB voice. */
export type Dialect = 'en-us' | 'en-gb';

/**
 * Punctuation runs, with the whitespace around them.
 *
 * The whitespace belongs *to the run* and not to the words around it: the model
 * was trained on phoneme strings where "mˈiːɾɚz, tˈɜːn" keeps the breath after
 * the comma, and splitting the comma away from its space produced
 * "mˈiːɾɚz,tˈɜːn" — one token less, one style row off, and a sentence run
 * together. (Measured: the two forms synthesize different audio, and this is
 * the bug the golden test in `test/tts-real.spec.ts` exists to catch.)
 */
const PUNCT_RUN = /(\s*[();:,.!?¡¿—…"«»“”[\]{}]+\s*)+/g;

/** A stretch of the prompt: either words to phonemize or punctuation to keep. */
interface Run {
  text: string;
  punct: boolean;
}

/**
 * Post-process one phoneme run: the model's IPA, not espeak's.
 *
 * `dialect` selects the one split in the list — "ninety" is "ninedy" in
 * American English and "naintee" in British, and the model hears both.
 */
function fixPhonemes(phonemes: string, dialect: Dialect): string {
  let s = phonemes
    .replace(/kəkˈoːɹoʊ/g, 'kˈoʊkəɹoʊ') // the model's own name, said right
    .replace(/kəkˈɔːɹəʊ/g, 'kˈəʊkəɹəʊ')
    .replace(/ʲ/g, 'j')
    .replace(/r/g, 'ɹ')
    .replace(/x/g, 'k')
    .replace(/ɬ/g, 'l')
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, ' ') // "threehundred" -> "three hundred"
    .replace(/ z(?=[,;:.!?¡¿—…"«»“” ]|$)/g, 'z');
  if (dialect === 'en-us') s = s.replace(/(?<=nˈaɪn)ti(?!ː)/g, 'di');
  return s;
}

/**
 * Text to IPA, punctuation preserved.
 *
 * The input should already have been through `normalizeForSpeech` — this maps
 * sounds, it does not decide that "m" means meters. Returns one string; the
 * tokenizer reads it character by character.
 */
export async function phonemizeForSpeech(text: string, dialect: Dialect = 'en-us'): Promise<string> {
  const lang = dialect === 'en-us' ? 'en-us' : 'en-gb';
  const runs: Run[] = [];
  let at = 0;
  PUNCT_RUN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PUNCT_RUN.exec(text)) !== null) {
    if (m.index > at) runs.push({ text: text.slice(at, m.index), punct: false });
    runs.push({ text: m[0], punct: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) runs.push({ text: text.slice(at), punct: false });

  // espeak speaks whole clauses; run it on the largest non-punct stretches and
  // re-stitch. Each `espeak` call returns one string per sentence it found.
  const parts: string[] = [];
  for (const run of runs) {
    if (run.punct) {
      parts.push(run.text);
    } else if (run.text.trim()) {
      const phones = await espeak(run.text, lang);
      parts.push(fixPhonemes(phones.join(' '), dialect));
    }
  }
  return parts.join('').trim();
}
