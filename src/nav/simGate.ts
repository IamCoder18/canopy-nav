/**
 * Whether the drive simulator may run at all. Kept in its own tiny module so
 * the entry chunk can ask without pulling the simulator itself into prod.
 *
 * Dev builds, plus an explicit harness opt-in
 * (`window.__CANOPY_ALLOW_SIMULATOR__`, installed by Playwright's
 * addInitScript before page scripts run — unreachable from any app UI), so
 * the browser e2e can drive the real simulator path against the production
 * bundle without shipping a user-reachable off switch for GPS.
 */
export function simulatorAllowed(): boolean {
  if (import.meta.env.DEV) return true;
  return typeof window !== 'undefined' &&
    (window as unknown as { __CANOPY_ALLOW_SIMULATOR__?: boolean }).__CANOPY_ALLOW_SIMULATOR__ === true;
}
