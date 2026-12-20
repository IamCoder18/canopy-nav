import type { ManeuverIcon } from '../icons';

type Kind = React.ComponentProps<typeof ManeuverIcon>['kind'];

/**
 * Valhalla maneuver type codes (TripDirections.Maneuver.Type).
 * Docs: https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference
 */
const TYPE_MAP: Record<number, Kind> = {
  0: 'continue',
  1: 'start',          // kStart
  2: 'start-right',    // kStartRight
  3: 'start-left',     // kStartLeft
  4: 'destination',    // kDestination
  5: 'destination-right',
  6: 'destination-left',
  7: 'continue',       // kBecomes
  8: 'continue',       // kContinue
  9: 'slight-right',
  10: 'right',
  11: 'sharp-right',
  12: 'uturn-right',
  13: 'uturn-left',
  14: 'sharp-left',
  15: 'left',
  16: 'slight-left',
  17: 'ramp-straight',
  18: 'ramp-right',
  19: 'ramp-left',
  20: 'exit-right',
  21: 'exit-left',
  22: 'continue',      // kStayStraight
  23: 'fork-right',    // kStayRight
  24: 'fork-left',     // kStayLeft
  25: 'merge-right',   // kMerge
  26: 'roundabout-enter',
  27: 'roundabout-exit',
  28: 'ferry',         // kFerryEnter
  29: 'ferry',         // kFerryExit
  30: 'continue',      // kTransit
  36: 'merge-right',   // kMergeRight
  37: 'merge-left',    // kMergeLeft
  38: 'continue',      // kElevatorEnter
  39: 'continue',      // kElevatorExit
  40: 'continue',      // kStepsEnter
};

/** Motorway/trunk maneuvers get the green shield treatment. */
const MAJOR_TYPES = new Set([11, 12, 14, 17, 18, 19, 25, 36, 37]);

export function maneuverIcon(type: number): Kind {
  return TYPE_MAP[type] ?? 'continue';
}

export function isMajorManeuver(type: number): boolean {
  return MAJOR_TYPES.has(type);
}

export interface LaneGuidance {
  directions: string[];
  active: boolean;
  /**
   * The direction this maneuver actually takes in this lane, when the
   * source says (Valhalla's numeric `active`/`valid` bitmask). A lane whose
   * `directions` are [through, right] with `valid: right` must arrow right
   * for this maneuver, not straight — the arrow reads this first.
   */
  activeDirection?: string;
}

export interface LegStep {
  icon: Kind;
  major: boolean;
  /** e.g. "Turn right onto Main Street" */
  title: string;
  /** e.g. "0.4 mi" */
  distanceLabel: string;
  distanceMeters: number;
  shapeIndex: number;
  /** Road shield text, e.g. "I-95" — Valhalla puts it in the `sign` object. */
  shield?: string;
  /** Highway signpost / destination text, e.g. "Calgary / Banff" from `sign.exit_to_elements`. */
  exitTo?: string;
  /** Spoken pre-transition prompt from Valhalla, when provided. */
  verbalInstruction?: string;
  roundaboutExits?: number;
  /** Turn-lane guidance for this maneuver, when provided. */
  lanes?: LaneGuidance[];
  /** Posted speed limit in km/h for this step, when provided. */
  speedLimitKph?: number;
}

/**
 * Valhalla's lane `directions`/`active`/`valid` are BITMASKS, not strings
 * (verified live: `{directions: 66, active: 64}` — through+right lane, this
 * maneuver takes the right). 2=through, 4=sharp-left, 8=left, 16=slight-left,
 * 32=slight-right, 64=right, 128=sharp-right, 256=reverse, 512=merge-left,
 * 1024=merge-right. Decoded in bit order so `directions[0]`-style consumers
 * still see a sane first entry.
 */
const LANE_MASK_BITS: readonly (readonly [number, string])[] = [
  [2, 'straight'],
  [4, 'sharp_left'],
  [8, 'left'],
  [16, 'slight_left'],
  [32, 'slight_right'],
  [64, 'right'],
  [128, 'sharp_right'],
  [256, 'reverse'],
  [512, 'merge_left'],
  [1024, 'merge_right'],
];
function decodeLaneMask(mask: number): string[] {
  if (!Number.isFinite(mask) || mask <= 0) return [];
  return LANE_MASK_BITS.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
}

/**
 * Normalize Valhalla / turn-by-turn lane arrays into `{ directions, active }[]`.
 *
 * The real Valhalla shape is numeric bitmasks (`directions: 10, valid: 8` —
 * through+left lane, valid here for the left turn). String forms
 * (`directions: ['left']`, OSRM/Mapbox `indications`, a boolean `active`)
 * are still accepted for sources that emit those. Malformed or non-array
 * inputs gracefully return an empty array.
 */
export function parseLanes(raw: unknown): LaneGuidance[] {
  if (!Array.isArray(raw)) return [];
  const out: LaneGuidance[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;

    // Numeric bitmask form (actual Valhalla).
    if (typeof obj.directions === 'number') {
      const directions = decodeLaneMask(obj.directions);
      if (directions.length === 0) continue;
      let active = false;
      let activeDirection: string | undefined;
      if (typeof obj.active === 'number') {
        active = true;
        activeDirection = decodeLaneMask(obj.active)[0];
      } else if (typeof obj.valid === 'number') {
        // Valid for this maneuver but not THE active lane: no highlight,
        // yet its direction is still the one to arrow.
        activeDirection = decodeLaneMask(obj.valid)[0];
      }
      out.push(activeDirection !== undefined ? { directions, active, activeDirection } : { directions, active });
      continue;
    }

    const rawDirs = Array.isArray(obj.directions)
      ? obj.directions
      : Array.isArray(obj.indications)
        ? obj.indications
        : typeof obj.direction === 'string'
          ? [obj.direction]
          : null;
    if (!rawDirs) continue;
    const directions = rawDirs
      .filter((d): d is string => typeof d === 'string')
      .map((d) => d.trim())
      .filter((d) => d.length > 0);
    if (directions.length === 0) continue;

    let active = false;
    if (typeof obj.active === 'boolean') {
      active = obj.active;
    } else if (typeof obj.valid === 'boolean') {
      active = obj.valid;
    } else if (typeof obj.state === 'string') {
      const s = obj.state.trim().toLowerCase();
      active = s === 'active' || s === 'valid';
    }
    out.push({ directions, active });
  }
  return out;
}

/** Road-shield text (e.g. "I-95"), as Valhalla returns it. */
export function shieldOf(m: { sign?: { exit_number_elements?: { text: string }[] } }): string | undefined {
  const t = m.sign?.exit_number_elements?.map((e) => e.text).join('').trim();
  return t || undefined;
}

/** Highway signpost / destination text (e.g. "Calgary / Banff"), from Valhalla's `sign.exit_to_elements`. */
export function exitToOf(m: { sign?: { exit_to_elements?: { text: string }[] } }): string | undefined {
  const parts = m.sign?.exit_to_elements
    ?.map((e) => e.text.trim())
    .filter((t) => t.length > 0);
  return parts && parts.length > 0 ? parts.join(' / ') : undefined;
}

/**
 * Spoken prompt text for a maneuver.
 *
 * Valhalla's `verbal_pre_transition_instruction` is phrased for speech
 * (expanding abbreviations and adding natural phrasing), whereas `instruction`
 * is the terse visual banner text. Prefer the verbal form when non-empty and
 * fall back to the visual instruction.
 */
export function spokenInstructionOf(m: {
  instruction: string;
  verbal_pre_transition_instruction?: string;
}): string {
  const verbal = m.verbal_pre_transition_instruction?.replace(/\s+/g, ' ').trim();
  return verbal || shortInstruction(m.instruction);
}

/**
 * Valhalla's `instruction` is already a full sentence; Google Maps shows a
 * short bold action plus the road name, so derive the compact form.
 */
export function shortInstruction(instruction: string): string {
  return instruction.replace(/\s+/g, ' ').trim();
}
