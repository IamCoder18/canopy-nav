/**
 * Making navigation text speakable.
 *
 * ## Why this exists
 *
 * Guidance strings are written for eyes: "In 300 m, turn right onto N Main St".
 * Read aloud verbatim by any phonemizer, "m" becomes the letter *em* — "three
 * hundred em" — "St" becomes "saint" or "st", and "N" becomes the letter *en*.
 * A driver hears gibberish where a number they must act on was, which is the
 * worst possible place for a text-to-speech engine to be literal. Google Maps
 * says "In three hundred meters, turn right onto North Main Street"; so does
 * this, and this module is the whole difference.
 *
 * ## What it does and does not do
 *
 * It expands what cannot be pronounced as written — units, abbreviations,
 * directions — and nothing else. Numbers are left as digits on purpose: the
 * phonemizer's English front end already reads integers the way people do
 * ("300" → "three hundred", "12B" → "twelve B", "1.2" → "one point two"), and
 * spelling numbers out here would duplicate that with more bugs. What it *does*
 * handle is the case where the token is not a number but a unit stuck to one:
 * "300 m" is "three hundred meters" and "1 km" is "one kilometer" — singular
 * and plural are different words and a driver hears which one was said.
 *
 * The rules are order-dependent (commas in numbers before anything numeric,
 * plurals before singulars) and each is a test in `test/tts-normalize.spec.ts`,
 * because every one of them is a string a driver has actually heard said wrong.
 */

/**
 * Word-final abbreviations, expanded only at word boundaries.
 *
 * `St` is deliberately *not* here: "Main St" is a street and "St Louis" is a
 * saint, and the same two letters carry both. The `STREET_SUFFIX` rules below
 * resolve it by position — after a word, before a comma or the end — which is
 * how a human decides too. `Dr` is the same story (Drive vs Doctor) and is
 * resolved the same way.
 */
const ABBREVIATIONS: [RegExp, string][] = [
  [/\bAve\b\.?/g, 'Avenue'],
  [/\bBlvd\b\.?/g, 'Boulevard'],
  [/\bRd\b\.?/g, 'Road'],
  [/\bLn\b\.?/g, 'Lane'],
  [/\bCt\b\.?/g, 'Court'],
  [/\bPkwy\b\.?/g, 'Parkway'],
  [/\bHwy\b\.?/g, 'Highway'],
  [/\bExpy\b\.?/g, 'Expressway'],
  [/\bSq\b\.?/g, 'Square'],
  [/\bPl\b\.?/g, 'Place'],
  [/\bTer\b\.?/g, 'Terrace'],
  [/\bCir\b\.?/g, 'Circle'],
  [/\bApts\b\.?/g, 'Apartments'],
  [/\bSte\b\.?/g, 'Suite'],
  [/\bMt\b\.?/g, 'Mount'],
  [/\bFt\b\.?/g, 'Fort'],
];

/**
 * Street suffixes: a word, then `St` or `Dr`, then the end of the phrase.
 *
 * "N Main St," is a street; "St Louis" is a saint; "Dr Martin Luther King Jr
 * Blvd" is a doctor and "Main Dr" is a drive. Position decides, and the
 * position that means *street* is "a name before it, a boundary after it" —
 * where the boundary is punctuation, the end of the phrase, or one of the words
 * that starts a new clause ("and", "then", "toward"). A bare word after it is
 * a name, not a boundary: that is the difference between "Main St" and
 * "St Louis", stated as a lookahead.
 */
const STREET_SUFFIX = /\b(\w[\w']*)\s+(St|Dr)\b(?=[.,;:!?]|\s*$|\s(?:and|then|toward|to|for)\b)/g;

/** Cardinal directions as standalone words. `NE` and friends are unambiguous. */
const DIRECTIONS: [RegExp, string][] = [
  [/\bNE\b/g, 'Northeast'],
  [/\bNW\b/g, 'Northwest'],
  [/\bSE\b/g, 'Southeast'],
  [/\bSW\b/g, 'Southwest'],
  [/\bN\b/g, 'North'],
  [/\bS\b/g, 'South'],
  [/\bE\b/g, 'East'],
  [/\bW\b/g, 'West'],
];

/**
 * Expand "300 m" / "1.0 km" / "0.4 mi" / "500 ft" into words.
 *
 * The plural decision is on the *value*: "1 mi" is "one mile", "1.0 mi" is
 * still one mile and says so, "0.4 mi" is "zero point four miles". Trailing
 * ".0" is dropped first — "1.0 km" read as "one point zero kilometers" is
 * technically true and sounds like a robot, and the round number is what the
 * driver was shown.
 */
const DISTANCE = /\b(\d+(?:\.\d+)?)\s*(km|m|mi|ft|yd)\b\.?/gi;

const DISTANCE_WORDS: Record<string, [string, string]> = {
  km: ['kilometer', 'kilometers'],
  m: ['meter', 'meters'],
  mi: ['mile', 'miles'],
  ft: ['foot', 'feet'],
  yd: ['yard', 'yards'],
};

/** "24 min" / "1 hr" — the ETA strings, when one is ever spoken. */
const DURATION = /\b(\d+)\s*(min|hr)\b\.?/gi;

function expandDistance(_match: string, num: string, unit: string): string {
  const [one, many] = DISTANCE_WORDS[unit.toLowerCase()];
  // "1.0" is one; "1." with anything after the point is not.
  const isOne = /^1(\.0+)?$/.test(num);
  const clean = num.endsWith('.0') ? num.slice(0, -2) : num;
  return `${clean} ${isOne ? one : many}`;
}

function expandDuration(_match: string, num: string, unit: string): string {
  const isOne = num === '1';
  if (unit.toLowerCase() === 'min') return `${num} ${isOne ? 'minute' : 'minutes'}`;
  return `${num} ${isOne ? 'hour' : 'hours'}`;
}

/**
 * Turn guidance text into text a voice can say.
 *
 * Pure and total: any string in, a pronounceable string out, never throws. The
 * output is English because the app's strings are English (see `SPEECH_LANG` in
 * `src/nav/voice.ts`) and a French device must not read them with French
 * phonetics.
 */
export function normalizeForSpeech(text: string): string {
  let s = ` ${text} `;

  // Number-group commas: "1,200 m" must be "one thousand two hundred meters",
  // not "one comma two hundred". Only between digits — "Turn left, then" is
  // untouched.
  s = s.replace(/(\d),(?=\d{3}\b)/g, '$1');

  // Em dashes are pauses; the phonemizer has no idea what to do with them.
  s = s.replace(/[—–]/g, ', ');

  s = s.replace(DISTANCE, expandDistance);
  s = s.replace(DURATION, expandDuration);

  s = s.replace(STREET_SUFFIX, (_m, name: string, suffix: string) =>
    `${name} ${suffix === 'St' ? 'Street' : 'Drive'}`);

  for (const [re, word] of ABBREVIATIONS) s = s.replace(re, word);

  // Directions last: expanding "N" before the suffix rules ran would turn
  // "N St" into "North St" and then miss the street rule entirely.
  for (const [re, word] of DIRECTIONS) s = s.replace(re, word);

  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Split a prompt into the clauses the synthesizer speaks one at a time.
 *
 * Sentence-final punctuation splits; everything else stays together, because a
 * comma is a breath inside a sentence and the model already renders it. The
 * punctuation stays attached to the clause — it is prosody information the
 * tokenizer reads — so "Turn left. Now." yields two clauses, each with its
 * period, and the pause between them is explicit rather than inferred.
 */
export function splitClauses(text: string): string[] {
  const clauses: string[] = [];
  let at = 0;
  const re = /[.!?…]+(?:["”')\]]+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const end = m.index + m[0].length;
    const clause = text.slice(at, end).trim();
    if (clause) clauses.push(clause);
    at = end;
  }
  const tail = text.slice(at).trim();
  if (tail) clauses.push(tail);
  return clauses.length > 0 ? clauses : [text];
}
