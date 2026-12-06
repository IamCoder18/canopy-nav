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
import { PackService, type BuildSummary, type DownloadProgress } from './service';
import { PackServerForm, PackServerList, PackServerPicker } from './PackSetup';
import { usePackServers } from './packservers';
import { importBundle, type BundleProgress } from './bundle';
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
  const [builds, setBuilds] = useState<BuildSummary[] | null>(null);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<{ id: string; phase: 'download' | 'install'; dl: DownloadProgress | null; bundle: BundleProgress | null } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [retrieveId, setRetrieveId] = useState('');
  const controller = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const server = servers.find((s) => s.id === activeId) ?? null;

  const load = useCallback(async () => {
    if (!server) return;
    const ctrl = new AbortController(); controller.current = ctrl;
    setListing(true); setListError(null);
    try {
      setBuilds(await new PackService({ url: server.url, apiKey: server.apiKey }).listBuilds(ctrl.signal));
    } catch (e) {
      setBuilds(null);
      setListError(ctrl.signal.aborted ? null : describeError(e));
    } finally {
      setListing(false);
      controller.current = null;
    }
  }, [server]);
  // Listed when the chosen server changes: switching whose builds are shown
  // must show *that* server's builds, not the previous one's.
  useEffect(() => { void load(); }, [load]);

  const install = async (id: string) => {
    if (!server) return;
    const ctrl = new AbortController(); controller.current = ctrl;
    props.onBusyChange?.(() => ctrl.abort());
    setInstallError(null);
    setInstalling({ id, phase: 'download', dl: null, bundle: null });
    try {
      const service = new PackService({ url: server.url, apiKey: server.apiKey });
      const blob = await service.download(id, {
        signal: ctrl.signal,
        onProgress: (dl) => setInstalling((cur) => (cur ? { ...cur, dl } : cur)),
      });
      if (ctrl.signal.aborted) return;
      setInstalling((cur) => (cur ? { ...cur, phase: 'install', bundle: { stage: 'Opening bundle…', pct: 0 } } : cur));
      const region = await importBundle(blob, (bundle) => {
        setInstalling((cur) => (cur ? { ...cur, bundle } : cur));
      });
      if (ctrl.signal.aborted) return;
      props.onInstalled(region);
    } catch (e) {
      setInstallError(ctrl.signal.aborted ? 'Cancelled.' : describeError(e));
    } finally {
      setInstalling(null);
      controller.current = null;
      props.onBusyChange?.(null);
    }
  };

  return (
    <div>
      {installing && <InstallCard installing={installing} serverName={server?.name ?? ''} onCancel={() => controller.current?.abort()} />}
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
                {builds.map((b) => (
                  <div key={b.id} style={{ margin: '12px 0' }}>
                    <div className="field-row">
                      <span className="truncate" style={{ flex: 1, alignSelf: 'center' }} title={b.inputs.map((i) => i.filename).join(', ')}>
                        {b.inputs.map((i) => i.filename).join(', ') || b.id}
                      </span>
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
                ))}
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
