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
const FOCUSABLE_SEL =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keep Tab inside a modal container (`aria-modal` sheets).
 *
 * Attach via `onKeyDown` on the dialog root:
 * `onKeyDown={(e) => trapTabKey(e, e.currentTarget)}`. Returns true when the
 * key was handled (Tab moved focus). Background inertness is optional; this
 * is the keyboard half, which is what a head unit / switch user actually
 * drives.
 */
export function trapTabKey(
  e: { key: string; shiftKey: boolean; preventDefault: () => void },
  container: HTMLElement | null,
): boolean {
  if (!container || e.key !== 'Tab') return false;
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SEL))
    .filter((el) => !el.hasAttribute('disabled') && el.tabIndex >= 0);
  if (!items.length) return false;
  const active = document.activeElement as HTMLElement | null;
  const idx = active ? items.indexOf(active) : -1;
  e.preventDefault();
  if (e.shiftKey) {
    focusQuietly(items[idx <= 0 ? items.length - 1 : idx - 1]);
  } else {
    focusQuietly(items[idx < 0 || idx >= items.length - 1 ? 0 : idx + 1]);
  }
  return true;
}

/**
 * Arrow-key roving for a `role="radiogroup"`: ←/→/↑/↓ move *and select*
 * (the ARIA radio pattern), Home/End jump to the ends. Disabled /
 * `aria-disabled` options are skipped. Attach on the group container.
 */
export function radioGroupKey(
  e: { key: string; preventDefault: () => void },
  container: HTMLElement | null,
): boolean {
  if (!container) return false;
  const keys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
  if (!keys.includes(e.key)) return false;
  const items = Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]'))
    .filter((el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true');
  if (!items.length) return false;
  const active = document.activeElement as HTMLElement | null;
  const idx = items.findIndex((el) => el === active);
  let next: number;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
    next = idx < 0 ? 0 : (idx + 1) % items.length;
  } else {
    next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
  }
  e.preventDefault();
  const target = items[next];
  focusQuietly(target);
  target.click();
  return true;
}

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
