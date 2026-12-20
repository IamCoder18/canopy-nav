/**
 * The sentences of a trip, and the order they are said in.
 *
 * ## Why this is its own module
 *
 * Two callers need to know what a prompt *is*: the effect that speaks guidance
 * as it changes, and the pre-synthesis pass in `src/audio/tts/engine.ts`, which
 * must build the very same sentences ahead of time for the cache to hit. When
 * those two computed text separately — and they did — priming synthesized
 * sentences the driver would never hear and the driver heard sentences that
 * were synthesized live, which is the one failure mode pre-synthesis exists to
 * prevent and the one no test would catch, because both halves were "working".
 *
 * So the strings, the keys, the priorities and the emotions all live here, as
 * pure functions of the guidance state. Both callers pass the same state and
 * get the same `Utterance`, byte for byte.
 *
 * ## The three sentences a maneuver has
 *
 *  - **The fresh announcement**, when the instruction changes: the distance and
 *    the turn, said plainly ("In 2 kilometers, turn right onto Oak Street").
 *    Neutral — nothing is wrong, something is new.
 *  - **The distance refreshes**, one per rung crossed on approach: the same
 *    sentence with a nearer number. Polite — it waits its turn behind whatever
 *    is being said, and it is calm, almost background.
 *  - **The turn itself**, at 20 m: no distance, just the action ("Turn right
 *    onto Oak Street"). Urgent — the chime, the raised pitch, the clipped
 *    pacing. This is the sentence a driver must not miss and the only one that
 *    gets to interrupt.
 *
 * And **arrival**, warm and said once — keyed on the fact rather than the
 * distance, because `laneDist` keeps shrinking after the trip is over and a key
 * built from it re-announced "You have arrived" at every band near zero.
 */

import { formatDistance } from '../geo';
import { announceBand, voiceKey, type Utterance } from './voice';

/** What the app says at the end of a trip. */
export const ARRIVAL_PROMPT = 'You have arrived at your destination.';

/**
 * Inside this distance the prompt drops the number and says the turn.
 *
 * 20 m is where reading the distance aloud stops being information and starts
 * being a delay: at 20 m a driver has about a second and a half at city speed,
 * and "In twenty meters, turn right" spends half of it on "In twenty meters".
 * Google Maps switches the same way at the same distance.
 */
export const NOW_M = 20;

/** Target warning lead time (seconds) for the imminent "now" prompt at speed. */
export const NOW_LEAD_SECONDS = 3.2;

/** Upper bound (metres) on the speed-adaptive "now" threshold. */
export const NOW_MAX_M = 120;

/**
 * Speed-adaptive imminent turn threshold, in metres.
 *
 * Returns `NOW_M` (20 m) when speed is unknown, zero, or low city speed, and
 * scales smoothly at ~3.2 s of travel up to `NOW_MAX_M` (120 m) on highways so
 * drivers still get ~3–3.5 s of warning before the junction.
 */
export function nowThresholdM(speedMps?: number): number {
  if (typeof speedMps !== 'number' || !Number.isFinite(speedMps) || speedMps <= 0) {
    return NOW_M;
  }
  return Math.min(NOW_MAX_M, Math.max(NOW_M, Math.round(speedMps * NOW_LEAD_SECONDS)));
}

export interface PromptState {
  /** The banner instruction, e.g. "Turn right onto Main Street". */
  instruction: string;
  /**
   * Valhalla's `verbal_pre_transition_instruction`, when available.
   * Preferred for spoken text when non-empty; falls back to `instruction`.
   */
  verbalInstruction?: string;
  /** Distance to the maneuver, in metres. */
  metres: number;
  units: 'metric' | 'imperial';
  /** Current vehicle speed in m/s, used to adapt the imminent "now" threshold. */
  speedMps?: number;
  /** The trip is over. */
  arriving?: boolean;
  /**
   * This instruction has not been said before — the step changed. Affects
   * priority and emotion only: the text of a fresh announcement is the same
   * sentence as the first distance refresh at the same band.
   */
  fresh?: boolean;
  /**
   * Maneuver identity (route + maneuver index) folded into the voice key, so
   * the same instruction text on a later maneuver is not deduped against the
   * first. Optional: absent keeps the legacy instruction-only key.
   */
  maneuverKey?: string;
}

/** Leading distance phrase (e.g. "In 200 meters, ") already baked into a verbal instruction. */
const LEADING_DISTANCE_RE =
  /^in\s+\d+(?:\.\d+)?\s*(?:kilometers?|kilometres?|meters?|metres?|miles?|feet|km|mi|ft|m)\b\s*,?\s*/i;

/**
 * The utterance for one guidance state.
 *
 * Total and pure: every state maps to exactly one sentence, and the same state
 * maps to the same sentence tomorrow — which is what makes it safe to
 * pre-synthesize.
 */
export function promptFor(state: PromptState): Utterance {
  if (state.arriving) {
    return { text: ARRIVAL_PROMPT, key: 'arrived', priority: 'assertive', emotion: 'warm' };
  }
  const rawSpoken = state.verbalInstruction?.replace(/\s+/g, ' ').trim() || state.instruction;
  const spoken = rawSpoken.replace(LEADING_DISTANCE_RE, '') || rawSpoken;
  const threshold = nowThresholdM(state.speedMps);
  if (state.metres <= threshold) {
    // The turn itself. Keyed at the zero rung — its own announcement, not a
    // refresh of the distance one, so the driver hears it even though "In
    // 25 meters, turn right" was already said at the previous crossing.
    return {
      text: spoken,
      key: voiceKey(spoken, 0, state.units, state.maneuverKey),
      priority: 'assertive',
      emotion: 'urgent',
    };
  }
  const band = announceBand(state.metres, state.units);
  return {
    text: `In ${formatDistance(band, state.units)}, ${spoken}`,
    key: voiceKey(spoken, band, state.units, state.maneuverKey),
    priority: state.fresh ? 'assertive' : 'polite',
    emotion: state.fresh ? 'neutral' : 'calm',
  };
}

/**
 * Every prompt one maneuver will produce, in the order it will produce them.
 *
 * The pre-synthesis pass works through these nearest-turn-first, so the prompt
 * needed in ten seconds is the one computed first. The fresh announcement is
 * keyed on the *leg* length — the distance to the maneuver when it becomes the
 * next one — which is exactly the distance the guidance layer will report at
 * that moment.
 */
export function stepPrompts(state: {
  instruction: string;
  verbalInstruction?: string;
  /** Distance from the previous maneuver to this one — the leg length. */
  legMeters: number;
  units: 'metric' | 'imperial';
  rungs: readonly number[];
  speedMps?: number;
  /** Maneuver identity, passed through to every prompt's voice key. */
  maneuverKey?: string;
}): Utterance[] {
  const { instruction, verbalInstruction, legMeters, units, rungs, speedMps, maneuverKey } = state;
  const threshold = nowThresholdM(speedMps);
  const out: Utterance[] = [];

  // What the driver hears when the step becomes the next one: the leg is
  // however long the approach is, and that is what the fresh announcement says.
  const legBand = announceBand(Math.max(legMeters, threshold + 1), units);
  out.push(promptFor({ instruction, verbalInstruction, metres: legBand, units, speedMps, maneuverKey, fresh: true }));

  // The rungs below it, in descending order of distance — the order they will
  // be crossed. The fresh announcement's own band is excluded: it was just
  // pushed above, and a duplicate is a duplicate even in a cache.
  for (const r of [...rungs].sort((a, b) => b - a)) {
    if (r <= threshold || r >= legBand) continue;
    out.push(promptFor({ instruction, verbalInstruction, metres: r, units, speedMps, maneuverKey }));
  }

  // And the turn itself.
  out.push(promptFor({ instruction, verbalInstruction, metres: 0, units, speedMps, maneuverKey }));
  return out;
}
