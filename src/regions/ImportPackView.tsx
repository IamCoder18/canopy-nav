/**
 * Import a pack: install a finished pack from a file on this device or from a
 * pack server's completed builds.
 *
 * ## The two sources, and why both
 *
 * A pack is a `.tar.gz` bundle (or a Valhalla `.tar` routing pack) — someone
 * may have one in their downloads folder, and a build made on a pack server
 * can always be fetched by its id. Browsing the server's build list is the
 * convenience path: an upload made from another device (or curl) shows up
 * here without anyone copying ids by hand.
 *
 * Several servers can be configured; the picker chooses whose builds are
 * listed and where "retrieve by id" looks. Installing is one continuous
 * progress view — download with bytes and an estimated percentage, then
 * verify-and-mount — following the same announcement rules as every other
 * progress view in the app.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PackService,
  isBuildUpdateAvailable,
  listCatalog,
  packServerUrl,
  type BuildSummary,
  type CatalogBuild,
  type DownloadProgress,
} from './service';
import { PackServerForm, PackServerList, PackServerPicker } from './PackSetup';
import { usePackServers } from './packservers';
import { diskGate, importBundleFromArtifact, type BundleProgress } from './bundle';
import { deleteArtifacts, downloadToArtifact, newStagingId } from './artifactstore';
import { bundleRecords, type BundleRecord } from './bundlestore';
import { formatBytes } from './download';
import { describeError } from '../errors';
import { ink, type as T, DP } from '../theme';
import type { Region } from '../osm/regions';

export default function ImportPackView(props: {
  onFile: (f: File) => void;
  onInstalled: (region: Region) => void;
  /** Reports a running transfer so the screen's Back can ask before cancelling it. */
  onBusyChange?: (abort: (() => void) | null) => void;
}) {
  const { servers, activeId, setActive, setList, save } = usePackServers();
  const [manage, setManage] = useState(false);
  const [builds, setBuilds] = useState<(BuildSummary & { url?: string; bytes?: number })[] | null>(null);
  const [installed, setInstalled] = useState<BundleRecord[]>([]);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<{ id: string; phase: 'download' | 'install'; dl: DownloadProgress | null; bundle: BundleProgress | null } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [retrieveId, setRetrieveId] = useState('');
  const listController = useRef<AbortController | null>(null);
  const installController = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => {
    listController.current?.abort();
    installController.current?.abort();
  }, []);

  const server = servers.find((s) => s.id === activeId) ?? null;

  const load = useCallback(async () => {
    if (!server) return;
    listController.current?.abort();
    const ctrl = new AbortController();
    listController.current = ctrl;
    setListing(true); setListError(null);
    try {
      const [serverBuilds, catalogBuilds, installedRecords] = await Promise.all([
        new PackService({ url: server.url, apiKey: server.apiKey }).listBuilds(ctrl.signal),
        listCatalog(`${server.url.replace(/\/$/, '')}/catalog.json`, ctrl.signal).catch((): CatalogBuild[] => []),
        bundleRecords().catch((): BundleRecord[] => []),
      ]);
      const byId = new Map(catalogBuilds.map((c) => [c.id, c]));
      const merged: (BuildSummary & { url?: string; bytes?: number })[] = serverBuilds.map((b) => {
        const cat = byId.get(b.id);
        return cat
          ? {
              ...b,
              created: b.created ?? cat.created,
              region: b.region ?? cat.region,
              url: cat.url,
              ...(cat.bytes !== undefined ? { bytes: cat.bytes } : {}),
            }
          : b;
      });
      const seenIds = new Set(merged.map((b) => b.id));
      for (const cat of catalogBuilds) {
        if (seenIds.has(cat.id)) continue;
        merged.push({
          id: cat.id,
          state: 'done',
          stages: [],
          progress: {},
          inputs: cat.inputs,
          ageSecs: null,
          created: cat.created,
          region: cat.region,
          url: cat.url,
          ...(cat.bytes !== undefined ? { bytes: cat.bytes } : {}),
        });
      }
      setInstalled(installedRecords);
      setBuilds(merged);
    } catch (e) {
      setBuilds(null);
      setListError(ctrl.signal.aborted ? null : describeError(e));
    } finally {
      if (listController.current === ctrl) {
        listController.current = null;
        setListing(false);
      }
    }
  }, [server]);
  // Listed when the chosen server changes: switching whose builds are shown
  // must show *that* server's builds, not the previous one's.
  useEffect(() => { void load(); }, [load]);

  const install = async (id: string) => {
    if (!server) return;
    installController.current?.abort();
    const ctrl = new AbortController();
    installController.current = ctrl;
    props.onBusyChange?.(() => ctrl.abort());
    setInstallError(null);
    setInstalling({ id, phase: 'download', dl: null, bundle: null });
    // The bundle is staged in artifact storage (never a heap Blob) and
    // removed once this attempt settles, installed or not.
    const stagingId = newStagingId();
    const stagingName = 'bundle.tar.gz';
    try {
      const service = new PackService({ url: server.url, apiKey: server.apiKey });
      const entry = builds?.find((b) => b.id === id);
      const catalogUrl = entry?.url;
      if (catalogUrl) {
        const parsedUrl = packServerUrl(catalogUrl);
        let total: number | null = typeof entry?.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes > 0
          ? entry.bytes
          : null;
        if (total !== null) {
          await diskGate(total);
        } else {
          // Best-effort HEAD so the disk gate and size cap still apply before
          // streaming; a host without HEAD proceeds uncapped (the manifest
          // gate at unpack still applies).
          try {
            const head = await fetch(parsedUrl.href, {
              method: 'HEAD',
              signal: ctrl.signal,
              redirect: 'error',
              credentials: 'omit',
              referrerPolicy: 'no-referrer',
            });
            if (head.ok) {
              const cl = Number(head.headers.get('Content-Length'));
              if (Number.isFinite(cl) && cl > 0) { total = cl; await diskGate(cl); }
            }
          } catch (err) {
            if (ctrl.signal.aborted) throw err;
          }
        }
        const expected = total;
        const bytes = await downloadToArtifact(stagingId, stagingName, parsedUrl.href, {
          signal: ctrl.signal,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          ...(expected !== null ? { maxBytes: expected } : {}),
          onProgress: (received) => setInstalling((cur) => (cur ? {
            ...cur,
            dl: {
              received,
              total: expected,
              fraction: expected !== null && expected > 0 ? Math.min(1, received / expected) : null,
            },
          } : cur)),
        });
        if (bytes === null) throw new Error('This platform cannot stream the pack to storage.');
      } else {
        await service.downloadToArtifact(id, stagingId, stagingName, {
          signal: ctrl.signal,
          onProgress: (dl) => setInstalling((cur) => (cur ? { ...cur, dl } : cur)),
        });
      }
      if (ctrl.signal.aborted) return;
      setInstalling((cur) => (cur ? { ...cur, phase: 'install', bundle: { stage: 'Opening bundle…', pct: 0 } } : cur));
      const region = await importBundleFromArtifact(stagingId, stagingName, (bundle) => {
        setInstalling((cur) => (cur ? { ...cur, bundle } : cur));
      });
      if (ctrl.signal.aborted) return;
      setInstalled(await bundleRecords().catch(() => []));
      props.onInstalled(region);
    } catch (e) {
      setInstallError(ctrl.signal.aborted ? 'Cancelled.' : describeError(e));
    } finally {
      void deleteArtifacts(stagingId).catch(() => {});
      if (installController.current === ctrl) {
        installController.current = null;
        setInstalling(null);
        props.onBusyChange?.(null);
      }
    }
  };

  return (
    <div>
      {installing && <InstallCard installing={installing} serverName={server?.name ?? ''} onCancel={() => installController.current?.abort()} />}
      {installError && (
        <div className="error-card" role="alert" style={{ margin: `0 0 ${DP.P3}px` }}>{installError}</div>
      )}

      <section className="hint-card" aria-label="Pack files on this device">
        <h2>On this device</h2>
        <p>A pack-service <code>.tar.gz</code> bundle, or a Valhalla routing pack (<code>.tar</code>).</p>
        <input
          ref={fileRef}
          type="file"
          accept=".tar,.gz,application/gzip,application/x-tar"
          className="visually-hidden-input"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) props.onFile(f);
          }}
        />
        <div className="region-actions">
          <button className="pill-btn" onClick={() => fileRef.current?.click()}>Choose a pack file</button>
        </div>
      </section>

      {manage ? (
        <>
          <PackServerList servers={servers} activeId={activeId} onChange={setList} />
          <div className="region-actions">
            <button className="pill-btn" onClick={() => setManage(false)}>Back to the builds</button>
          </div>
        </>
      ) : servers.length === 0 ? (
        // No server yet: the setup form itself, directly — the form has no
        // Cancel here because there is no list behind it to cancel to.
        <PackServerForm onSaved={save} />
      ) : (
        <section className="hint-card" aria-label="Builds on your pack server">
          <h2>From your pack server</h2>
          <PackServerPicker servers={servers} activeId={activeId} onPick={setActive} disabled={!!installing} />
          <div className="region-actions">
            <button className="text-btn" disabled={listing} onClick={() => void load()}>
              {listing ? 'Checking…' : 'Refresh'}
            </button>
            <button className="text-btn" onClick={() => setManage(true)}>Add or edit servers</button>
          </div>
          {listError && (
            <div className="error-card" role="alert">
              {listError}
              <div className="region-actions">
                <button className="pill-btn" onClick={() => void load()}>Try again</button>
              </div>
            </div>
          )}
          {builds !== null && !listError && (
            builds.length === 0 ? (
              <p>No builds on {server?.name} right now. Builds made with Create a pack appear here while the server keeps them.</p>
            ) : (
              <div>
                {builds.map((b) => {
                  const updateAvailable = isBuildUpdateAvailable(b, installed);
                  return (
                  <div key={b.id} style={{ margin: '12px 0' }}>
                    <div className="field-row">
                      <span className="truncate" style={{ flex: 1, alignSelf: 'center' }} title={b.inputs.map((i) => i.filename).join(', ')}>
                        {b.inputs.map((i) => i.filename).join(', ') || b.region || b.id}
                      </span>
                      {updateAvailable && (
                        <span className="chip ok" style={{ alignSelf: 'center' }}>Update available</span>
                      )}
                      <span className={`chip ${b.state === 'done' ? 'ok' : ''}`} style={{ alignSelf: 'center' }}>{b.state}</span>
                    </div>
                    <div style={{ color: ink.secondary, ...T.sub3 }}>
                      {b.inputs.reduce((n, i) => n + i.bytes, 0) > 0
                        ? `${formatBytes(b.inputs.reduce((n, i) => n + i.bytes, 0))} · `
                        : ''}
                      {b.ageSecs !== null ? `${ageLabel(b.ageSecs)} · ` : ''}
                      <code>{b.id}</code>
                    </div>
                    {b.state === 'failed' && b.error?.message && (
                      <p role="status">{b.error.message}{b.error.detail ? ` — ${b.error.detail}` : ''}</p>
                    )}
                    <div className="region-actions">
                      {b.state === 'done' && (
                        <button className="pill-btn" disabled={!!installing} onClick={() => void install(b.id)}>Install</button>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )
          )}
          <label className="field">Retrieve a build by id
            <input value={retrieveId} onChange={(e) => setRetrieveId(e.target.value.trim())} placeholder="bld_…" autoComplete="off" spellCheck={false} />
          </label>
          <div className="region-actions">
            <button
              className="pill-btn"
              disabled={!!installing || !retrieveId || !server}
              onClick={() => void install(retrieveId)}
            >Download and install</button>
          </div>
        </section>
      )}
    </div>
  );
}

/** `ageSecs` as something a human reads at a glance. */
function ageLabel(sec: number): string {
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
  return `${Math.round(sec / 86400)} d ago`;
}

/**
 * Download-then-install progress, announced on the house pattern: the stage
 * line is the live region (it changes twice per install), the numbers ride in
 * the progressbar and `aria-hidden` text.
 */
function InstallCard(props: {
  installing: { id: string; phase: 'download' | 'install'; dl: DownloadProgress | null; bundle: BundleProgress | null };
  serverName: string;
  onCancel: () => void;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const { phase, dl, bundle } = props.installing;
  const pct = phase === 'install'
    ? (bundle ? bundle.pct / 100 : null)
    : dl?.fraction ?? null;
  const stage = phase === 'install'
    ? (bundle?.stage ?? 'Installing the pack on this device')
    : `Downloading from ${props.serverName}`;
  const detail = phase === 'install'
    ? (bundle ? `${Math.round(bundle.pct)}%` : 'Verifying and mounting')
    : dl && dl.total !== null
      ? `about ${Math.round((dl.fraction ?? 0) * 100)}% · ${formatBytes(dl.received)} of ~${formatBytes(dl.total)}`
      : dl ? `${formatBytes(dl.received)} downloaded` : 'Starting';

  return (
    <div className="progress-card" style={{ margin: `0 0 ${DP.P3}px` }}>
      <div className="progress-stage" role="status" aria-live="polite" aria-atomic="true">
        {ready ? stage : ''}
      </div>
      <div className="progress-pct" aria-hidden="true">{detail}</div>
      <div
        className="bar"
        role="progressbar"
        aria-label={stage}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct * 100)}
        aria-valuetext={pct === null ? 'Working, progress unknown' : `about ${Math.round(pct * 100)} percent`}
      >
        <div
          className={pct === null ? 'fill anim' : 'fill'}
          style={pct === null ? undefined : { width: `${Math.round(pct * 100)}%` }}
        />
      </div>
      <div className="region-actions">
        <button className="pill-btn ghost" disabled={phase === 'install'} onClick={props.onCancel}>Cancel</button>
      </div>
    </div>
  );
}
