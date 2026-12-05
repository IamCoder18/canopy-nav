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
  setActive: (id: string) => void;
  save: (server: PackServer) => void;
  remove: (id: string) => void;
  setList: (servers: PackServer[], activeId: string | null) => void;
} {
  const [servers, setServers] = useState<PackServer[]>(readPackServers);
  const [activeId, setactiveId] = useState<string | null>(() => readActivePackServerId() ?? readPackServers()[0]?.id ?? null);
  const commit = (next: PackServer[], active: string | null) => {
    setServers(next);
    setactiveId(active);
    writePackServers(next);
    writeActivePackServerId(active);
  };
  return {
    servers,
    activeId: activeId && servers.some((s) => s.id === activeId) ? activeId : (servers[0]?.id ?? null),
    setActive: (id) => commit(servers, id),
    save: (server) => {
      const exists = servers.some((s) => s.id === server.id);
      const next = exists ? servers.map((s) => (s.id === server.id ? server : s)) : [...servers, server];
      commit(next, exists ? activeId : server.id);
    },
    remove: (id) => {
      const next = servers.filter((s) => s.id !== id);
      commit(next, activeId === id ? (next[0]?.id ?? null) : activeId);
    },
    setList: (next, active) => commit(
      next,
      active && next.some((s) => s.id === active) ? active : (next[0]?.id ?? null),
    ),
  };
}
