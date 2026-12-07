const SCROLL_SEL = '.screen-body,.panel-body,.home-search,.settings-body,.search-body,.search-results,.steps-body,.regions-body,.import-body,.banner-stack,.nav-panel,[data-scroll]';

export function resetScroll() {
  if (typeof window !== 'undefined') window.scrollTo(0, 0);
  if (typeof document !== 'undefined') {
    document.querySelectorAll<HTMLElement>(SCROLL_SEL).forEach((el) => { el.scrollTop = 0; });
  }
}

/**
 * Moves focus to an element without letting the browser scroll to it.
 *
 * `focus()` scrolls by default, which on a `position: fixed` layout means the
 * whole viewport jumps — and on the navigation screen, whose entire UI is
 * absolutely positioned over the map, a stray scroll is disorienting rather than
 * helpful. `preventScroll` is not universally supported on older Android
 * WebViews, so the position is restored afterwards rather than trusted.
 */
export function focusQuietly(el: HTMLElement | null | undefined) {
  if (!el) return;
  const x = window.scrollX;
  const y = window.scrollY;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  window.scrollTo(x, y);
}
