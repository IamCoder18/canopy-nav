/**
 * The configured pack servers, as shared screen state.
 *
 * A `.ts` file rather than part of `PackSetup.tsx` on purpose: a module that
 * exports components and the hook they use trips `react-refresh`'s
 * only-components rule and fast-refresh would drop the hook on every edit.
 */

import { useState } from 'react';
import {
  readPackServers, writePackServers, readActivePackServerId, writeActivePackServerId,
  type PackServer,
} from '../settings';

/** Host of a server URL, for display. Falls back to the raw string. */
export function hostOf(url: string): string {
  try { return new URL(url).host || url; } catch { return url || 'Pack server'; }
}

/**
 * Returns the persistence-bound updates rather than raw setters, so no screen
 * can render a change it did not store (or store one it did not render).
 */
export function usePackServers(): {
  servers: PackServer[];
  activeId: string | null;
  /** Mutators return the persistence problem (null = saved), so a screen can surface a refused write instead of rendering a change that was not stored. */
  setActive: (id: string) => string | null;
  save: (server: PackServer) => string | null;
  remove: (id: string) => string | null;
  setList: (servers: PackServer[], activeId: string | null) => string | null;
} {
  const [servers, setServers] = useState<PackServer[]>(readPackServers);
  const [activeId, setactiveId] = useState<string | null>(() => readActivePackServerId() ?? readPackServers()[0]?.id ?? null);
  const commit = (next: PackServer[], active: string | null): string | null => {
    setServers(next);
    setactiveId(active);
    const problem = writePackServers(next) ?? writeActivePackServerId(active);
    if (problem) console.warn(`Canopy: pack server settings not saved (${problem}); kept for this session only.`);
    return problem;
  };
  return {
    servers,
    activeId: activeId && servers.some((s) => s.id === activeId) ? activeId : (servers[0]?.id ?? null),
    setActive: (id) => commit(servers, id),
    save: (server) => {
      const exists = servers.some((s) => s.id === server.id);
      const next = exists ? servers.map((s) => (s.id === server.id ? server : s)) : [...servers, server];
      return commit(next, exists ? activeId : server.id);
    },
    remove: (id) => {
      const next = servers.filter((s) => s.id !== id);
      return commit(next, activeId === id ? (next[0]?.id ?? null) : activeId);
    },
    setList: (next, active) => commit(
      next,
      active && next.some((s) => s.id === active) ? active : (next[0]?.id ?? null),
    ),
  };
}
