/**
 * The follow camera's zoom: how much road the driver is shown, and where the
 * driver's own zoom fits into that.
 *
 * The question this answers is "how far ahead should the camera be looking",
 * and the answer is deliberately *not* "what kind of road is this". A lookup
 * from road class to zoom level — residential in, motorway out — is wrong
 * twice over: it needs a classification that neither the online basemap nor
 * the offline extract carries for every road the driver might be on, and it
 * freezes the answer at whatever the class says however the car is actually
 * moving (a motorway at walking pace in a jam would keep the motorway zoom,
 * showing half a kilometre of stationary traffic).
 *
 * So the zoom is derived from the one measurement that describes the drive
 * itself — the fix's ground speed — through a single rule that names no road:
 *
 *     the aim point sits `HEADWAY_S` seconds of driving ahead of the car.
 *
 * Creeping along a city block and those seconds are a hundred metres up the
 * street, so the camera zooms to a block. At motorway speed the same seconds
 * are half a kilometre, so the camera pulls back to show them. The difference
 * between the two falls out of the measurement; neither case appears anywhere
 * below. The span's clamps are bounds for degenerate speeds (stopped, or
 * absurd), not per-class values.
 *
 * The zoom is *solved*, not assigned: `MapView` measures how many pixels the
 * span point occupies on the live projection — which knows the latitude, the
 * pitch and the viewport — and this module inverts that measurement to the
 * zoom at which the span would fill the lower-third band. No metres-per-pixel
 * constant and no target zoom level exists here; the only zoom numbers are a
 * sanity clamp on the solve.
 *
 * Two pieces of state make it behave like a camera instead of a calculator:
 *
 *  - the speed is smoothed, and smoothed *asymmetrically*: a red light must
 *    not zoom the driver in over the two seconds it lasts (falling speed is
 *    adopted slowly), but joining a motorway should pull the camera back
 *    promptly (rising speed is adopted quickly);
 *  - the driver's own zoom — pinch or buttons — is kept as a *bias* on the
 *    answer and decays away over about a minute. It is not a takeover (the
 *    camera keeps following) and it is not forever: a manual zoom that never
 *    gave back would silently switch auto zoom off for the rest of the trip,
 *    which is the very feature being asked for here.
 *
 * Everything here is pure arithmetic over numbers and a clock, so
 * `test/follow-zoom.spec.ts` drives it without a map: the projection's half of
 * the solve is two `project` calls in `MapView`.
 */

/**
 * Seconds of driving the aim point sits ahead of the car.
 *
 * The whole rule, in one number: at 30 km/h it aims ~125 m up the road, at
 * 110 km/h it aims ~460 m up it. Fifteen seconds is roughly the look-ahead a
 * navigation camera needs for the driver to read the road before reaching it.
 */
const HEADWAY_S = 15;
/**
 * The span's bounds.
 *
 * The minimum is what a *stopped* car gets: zooming to the span the speed
 * implies (zero) would aim at the car itself and zoom to the pavement, so a
 * standstill holds the view a short block's worth of road ahead. The maximum
 * bounds the absurd — a misread fix at aircraft speed cannot ask for a zoom
 * below what the map can show.
 */
const SPAN_MIN_M = 100;
const SPAN_MAX_M = 700;
/**
 * Speed smoothing, asymmetric on purpose (see the header).
 *
 * Rising speed adopts a quarter of the gap per second-ish: a street-to-
 * motorway merge pulls the camera back over a few seconds. Falling speed
 * needs half a minute to do the same in reverse, so red lights, roundabouts
 * and a queue at the lights do not pump the zoom in and out.
 */
const SPEED_UP_TAU_MS = 6_000;
const SPEED_DOWN_TAU_MS = 25_000;
/**
 * The manual-zoom bias: half-life-ish at a minute, and capped at two and a
 * half levels so a wild pinch cannot park the camera somewhere the auto zoom
 * takes minutes to recover from.
 */
const BIAS_TAU_MS = 60_000;
const BIAS_MAX = 2.5;
/**
 * Sanity bounds on the solve's answer.
 *
 * Not policy: the solve is a ratio of two pixel measurements, and a
 * projection that answers with a near-zero span (a point behind the camera's
 * pole say) would otherwise produce a confident zoom of 34. Outside these the
 * measurement is not believed and the current zoom is kept. The bounds are
 * deliberately wide (5..19): a pinch to a wide motorway view or all the way
 * into a junction is the driver's, kept as bias, and a narrow clamp would
 * fight it by snapping the camera back inside [11, 19].
 */
const ZOOM_MIN = 5;
const ZOOM_MAX = 19;

/** How much road the follow camera shows, and how the driver's zoom fits in. */
export interface AutoZoom {
  /**
   * Feed the measured speed of a fix (metres per second, straight off the
   * fix — smoothing is this module's job). Advances the smoothing and the
   * decay of any manual bias. Call once per fix before asking for anything.
   */
  update(speedMps: number): void;
  /** Metres of road ahead of the car the aim point should cover right now. */
  spanMetres(): number;
  /**
   * The zoom at which `pxToSpanPoint` — how many pixels the span point from
   * the car measures on the live projection — would equal `bandPx`, plus any
   * manual bias. `currentZoom` is the zoom that measurement was taken at,
   * which the solve inverts out: the answer does not depend on it beyond a
   * projection that scales with zoom.
   */
  targetZoom(currentZoom: number, bandPx: number, pxToSpanPoint: number): number;
  /**
   * The driver zoomed by hand (pinch or buttons): keep that zoom as a bias on
   * the auto answer until it decays. `zoomNow` is the zoom they landed on.
   * Ignored before the first solve — there is no auto answer to be relative
   * to yet.
   */
  noteManual(zoomNow: number): void;
  /** Forget the driver's bias and the speed history: a new follow session. */
  reset(): void;
}

const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/**
 * Build the policy. `now` is injectable for tests; the default is the
 * browser's clock.
 */
export function createAutoZoom(opts?: { now?: () => number }): AutoZoom {
  const now = opts?.now ?? (() => performance.now());
  /** Smoothed ground speed, metres per second. */
  let speed = 0;
  let lastAt: number | null = null;
  /** The driver's zoom, as an offset from the auto answer. Decays to zero. */
  let bias = 0;
  /** The last solved auto answer, so `noteManual` has something to be relative to. */
  let lastAuto: number | null = null;

  return {
    update(speedMps: number) {
      const at = now();
      const v = Number.isFinite(speedMps) && speedMps > 0 ? speedMps : 0;
      if (lastAt === null) {
        // First sample of a follow session: adopt it outright. Damping up
        // from zero would open every trip zoomed at the pavement and take a
        // minute to look like the road the driver is on.
        lastAt = at;
        speed = v;
        return;
      }
      const dt = Math.min(120_000, Math.max(0, at - lastAt));
      lastAt = at;
      const tau = v > speed ? SPEED_UP_TAU_MS : SPEED_DOWN_TAU_MS;
      speed += (v - speed) * (1 - Math.exp(-dt / tau));
      // The bias's clock is the same fix clock: no fixes, no decay, which is
      // honest — the driver's zoom should not fade while the GPS is silent.
      bias *= Math.exp(-dt / BIAS_TAU_MS);
    },

    spanMetres() {
      return Math.min(SPAN_MAX_M, Math.max(SPAN_MIN_M, speed * HEADWAY_S));
    },

    targetZoom(currentZoom: number, bandPx: number, pxToSpanPoint: number) {
      if (!(bandPx > 0) || !(pxToSpanPoint > 0) || !Number.isFinite(pxToSpanPoint)) {
        // The projection could not measure the span — it flipped at the
        // horizon, or the point fell behind the camera's pole. Keep the zoom
        // there is: an honest no-op beats a confident wrong level.
        return currentZoom;
      }
      // Zoom scales pixels-per-metre by powers of two, so "the span point
      // measures `bandPx`" is one ratio and a log. The answer is *absolute*:
      // it is the zoom at which the measurement would come out `bandPx`,
      // wherever the zoom is now — which is what keeps a manual bias from
      // feeding back into the solve and drifting the camera one bias further
      // out on every fix.
      const auto = clampZoom(currentZoom + Math.log2(bandPx / pxToSpanPoint));
      lastAuto = auto;
      return clampZoom(auto + bias);
    },

    noteManual(zoomNow: number) {
      if (lastAuto === null || !Number.isFinite(zoomNow)) return;
      bias = Math.min(BIAS_MAX, Math.max(-BIAS_MAX, zoomNow - lastAuto));
    },

    reset() {
      speed = 0;
      lastAt = null;
      bias = 0;
      lastAuto = null;
    },
  };
}
