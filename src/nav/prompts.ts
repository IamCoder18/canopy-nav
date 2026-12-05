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

export interface PromptState {
  /** The banner instruction, e.g. "Turn right onto Main Street". */
  instruction: string;
  /** Distance to the maneuver, in metres. */
  metres: number;
  units: 'metric' | 'imperial';
  /** The trip is over. */
  arriving?: boolean;
  /**
   * This instruction has not been said before — the step changed. Affects
   * priority and emotion only: the text of a fresh announcement is the same
   * sentence as the first distance refresh at the same band.
   */
  fresh?: boolean;
}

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
  const band = announceBand(state.metres, state.units);
  if (state.metres <= NOW_M) {
    // The turn itself. Keyed at the zero rung — its own announcement, not a
    // refresh of the distance one, so the driver hears it even though "In
    // 25 meters, turn right" was already said at the previous crossing.
    return {
      text: state.instruction,
      key: voiceKey(state.instruction, 0, state.units),
      priority: 'assertive',
      emotion: 'urgent',
    };
  }
  return {
    text: `In ${formatDistance(band, state.units)}, ${state.instruction}`,
    key: voiceKey(state.instruction, band, state.units),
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
  /** Distance from the previous maneuver to this one — the leg length. */
  legMeters: number;
  units: 'metric' | 'imperial';
  rungs: readonly number[];
}): Utterance[] {
  const { instruction, legMeters, units, rungs } = state;
  const out: Utterance[] = [];

  // What the driver hears when the step becomes the next one: the leg is
  // however long the approach is, and that is what the fresh announcement says.
  const legBand = announceBand(Math.max(legMeters, NOW_M + 1), units);
  out.push(promptFor({ instruction, metres: legBand, units, fresh: true }));

  // The rungs below it, in descending order of distance — the order they will
  // be crossed. The fresh announcement's own band is excluded: it was just
  // pushed above, and a duplicate is a duplicate even in a cache.
  for (const r of [...rungs].sort((a, b) => b - a)) {
    if (r <= NOW_M || r >= legBand) continue;
    out.push(promptFor({ instruction, metres: r, units }));
  }

  // And the turn itself.
  out.push(promptFor({ instruction, metres: 0, units }));
  return out;
}
