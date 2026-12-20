/**
 * Create a pack: the guided path from raw `.osm.pbf` extracts to an installed
 * pack, through a pack server.
 *
 * ## The flow, and why it is shaped like this
 *
 * 1. **No server yet?** The setup wizard runs first — address proven against
 *    `/healthz`, then the API key proven against `/v1/me` — so nothing is
 *    pasted into an address that is not a pack server and no upload starts
 *    with a key that was already rejected. (Both proofs live in `PackSetup`.)
 * 2. **Choose the server and the extracts.** Several servers may be
 *    configured; the one that builds this upload is chosen explicitly here,
 *    preselected on the last one used. Adding or editing servers is possible
 *    without leaving the flow.
 * 3. **One continuous progress view** for four phases — upload, build,
 *    download, install — with byte counts, speed and an ETA where a number can
 *    honestly be given, the server's own stage list while it builds, and a
 *    Cancel that means it at every phase.
 *
 * The progress reporting follows the house pattern (see `ProgressCard` in
 * `App.tsx`): the *stage* is a polite live region because it changes a handful
 * of times, while byte counts and percentages live in the progressbar's value
 * and `aria-hidden` text, because they change hundreds of times and announcing
 * them is a firehose.
 *
 * Phases are resumable: if a build finished but the download failed, "Try
 * again" retries the download, not the upload. The build id and the staged
 * bundle file (streamed straight to artifact storage, never a heap Blob)
 * are kept for exactly that.
 */

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { PackService, validateUploads, uploadSizeNote, type BuildStatus, type DownloadProgress, type UploadProgress, rateAndEta } from './service';
import { PackServerForm, PackServerList, PackServerPicker } from './PackSetup';
import { usePackServers, hostOf } from './packservers';
import { importBundleFromArtifact } from './bundle';
import { deleteArtifacts, newStagingId } from './artifactstore';
import { formatBytes } from './download';
import { formatDuration } from '../geo';
import { describeError } from '../errors';
import { ink, type as T, DP, ICON } from '../theme';
import { IconCheck, IconClose, IconDot, IconRefresh } from '../icons';
import type { Region } from '../osm/regions';

type Phase = 'upload' | 'build' | 'download' | 'install';

const PHASES: readonly { id: Phase; label: string }[] = [
  { id: 'upload', label: 'Upload' },
  { id: 'build', label: 'Build' },
  { id: 'download', label: 'Download' },
  { id: 'install', label: 'Install' },
];

export default function CreatePackFlow(props: {
  onInstalled: (region: Region) => void;
  onExit: () => void;
  /** Reports a running transfer so the screen's Back can ask before cancelling it. */
  onBusyChange?: (abort: (() => void) | null) => void;
}) {
  const { servers, activeId, setActive, save, setList } = usePackServers();
  const [manage, setManage] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [region, setRegion] = useState('');
  const [step, setStep] = useState<'files' | 'run'>('files');
  const [phase, setPhase] = useState<Phase>('upload');
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [status, setStatus] = useState<BuildStatus | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<{ phase: Phase; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const controller = useRef<AbortController | null>(null);
  /** Kept so "Try again" resumes at the failed phase instead of restarting. */
  const buildId = useRef<string | null>(null);
  /** Staged download (artifact-storage id + name), kept across a failed install so "Try again" re-installs without re-downloading. */
  const staged = useRef<{ id: string; name: string } | null>(null);
  const dropStaged = () => {
    const s = staged.current;
    staged.current = null;
    if (s) void deleteArtifacts(s.id).catch(() => {});
  };
  const samples = useRef<{ at: number; bytes: number }[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const startedAt = useRef(0);
  useEffect(() => () => controller.current?.abort(), []);
  // One-second re-render while a run is on screen: the ETA and the elapsed
  // clock are computed at render time and nothing else ticks for them.
  useEffect(() => {
    if (step !== 'run') return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [step]);

  const server = servers.find((s) => s.id === activeId) ?? null;

  // Preflight on every render of the chosen set, next to the Remove buttons
  // that can fix it — before any bytes move (same policy as PackServiceSettings).
  let pickProblem: string | null = null;
  try { if (files.length) validateUploads(files); } catch (e) { pickProblem = describeError(e); }
  const sizeNote = files.length ? uploadSizeNote(files) : null;

  if (!servers.length) {
    // The guided first run. The form's Save is the validation; there is no way
    // forward that skips it, which is the whole point of the step order.
    return (
      <div>
        <p style={{ ...T.body1, color: ink.secondary, margin: `0 0 ${DP.P3}px` }}>
          A pack server turns `.osm.pbf` extracts into a pack with turn-by-turn
          routing, real search and offline tiles. First, connect yours.
        </p>
        <PackServerForm onSaved={save} onCancel={props.onExit} />
      </div>
    );
  }

  if (step === 'run') {
    return (
      <RunCard
        phase={phase}
        serverName={server?.name ?? ''}
        buildId={buildId.current}
        upload={upload}
        status={status}
        download={download}
        error={error}
        elapsed={(Date.now() - startedAt.current) / 1000}
        samples={samples.current}
        onCancel={() => {
          // After a failure there is nothing running to abort — "Start over"
          // returns to the file step with the failure cleared, and the build
          // id/staged file are dropped so the next run starts clean.
          if (error) {
            setError(null);
            buildId.current = null;
            dropStaged();
            setStep('files');
            return;
          }
          controller.current?.abort();
        }}
        onRetry={error ? () => { setError(null); void run(); } : undefined}
      />
    );
  }

  /** Resumable run: each phase is skipped when its product already exists. */
  const run = async () => {
    if (!server) return;
    const ctrl = new AbortController(); controller.current = ctrl;
    props.onBusyChange?.(() => ctrl.abort());
    setError(null); setNotice(null); setUpload(null); setStatus(null); setDownload(null);
    samples.current = [];
    startedAt.current = Date.now();
    setStep('run');
    // The phase that is actually running, tracked locally: the `phase` state
    // closed over here is the value *before* the run started, and a failure
    // must name the step it happened in, not the step the run began with.
    let current: Phase = 'upload';
    const enter = (p: Phase) => { current = p; setPhase(p); };
    // A download in flight when this run fails/cancels: its partial staged
    // file is removed below (a retry re-downloads from scratch).
    let pendingId: string | null = null;
    const service = new PackService({ url: server.url, apiKey: server.apiKey });
    try {
      if (!buildId.current) {
        enter('upload');
        const submitted = await service.submit(files, {
          region: region.trim() || undefined,
          signal: ctrl.signal,
          onProgress: (p) => {
            samples.current.push({ at: Date.now(), bytes: p.sent });
            if (samples.current.length > 400) samples.current.shift();
            setUpload(p);
          },
        });
        buildId.current = submitted.id;
      }
      if (!staged.current) {
        if (status?.state !== 'done') {
          enter('build');
          await service.poll(buildId.current, { signal: ctrl.signal, onProgress: setStatus });
        }
        enter('download');
        pendingId = newStagingId();
        // Straight to artifact storage: no heap Blob of the whole bundle.
        await service.downloadToArtifact(buildId.current, pendingId, 'bundle.tar.gz', {
          signal: ctrl.signal,
          onProgress: (p) => {
            samples.current.push({ at: Date.now(), bytes: p.received });
            if (samples.current.length > 400) samples.current.shift();
            setDownload(p);
          },
        });
        staged.current = { id: pendingId, name: 'bundle.tar.gz' };
        pendingId = null;
      }
      enter('install');
      const installed = await importBundleFromArtifact(staged.current.id, staged.current.name);
      dropStaged();
      props.onInstalled(installed);
    } catch (e) {
      if (pendingId) void deleteArtifacts(pendingId).catch(() => {});
      if (ctrl.signal.aborted) {
        setStep('files');
        setNotice(buildId.current
          ? 'Cancelled. The build may still finish on the server — retrieve it from Import a pack.'
          : 'Cancelled.');
      } else {
        setError({ phase: current, message: describeError(e) });
      }
    } finally {
      controller.current = null;
      props.onBusyChange?.(null);
    }
  };

  return (
    <div>
      {notice && (
        <div className="error-card warn" role="status" style={{ margin: `0 0 ${DP.P3}px` }}>{notice}</div>
      )}
      {manage ? (
        <>
          <PackServerList servers={servers} activeId={activeId} onChange={setList} />
          <div className="region-actions">
            <button className="pill-btn" onClick={() => setManage(false)}>Back to the upload</button>
          </div>
        </>
      ) : (
        <>
          <section className="hint-card" aria-label="Build settings">
            <h2>Build on</h2>
            <PackServerPicker servers={servers} activeId={activeId} onPick={setActive} />
            {server && (
              <p role="status">
                Building on <strong>{server.name}</strong> — {hostOf(server.url)}
              </p>
            )}
            <p style={{ color: ink.secondary }}>
              The finished pack is downloaded from this server and installed here when the build completes.
            </p>
            <button className="text-btn" onClick={() => setManage(true)}>Add or edit servers</button>
          </section>

          <section className="hint-card" aria-label="Map extracts">
            <h2>Map extracts</h2>
            <p>Choose one or more `.osm.pbf` extracts — adjacent regions belong in one build.</p>
            <input
              type="file" accept=".pbf,application/octet-stream" multiple hidden ref={fileRef}
              onChange={(e) => {
                const chosen = Array.from(e.target.files ?? []);
                // Reset so re-picking the same file fires again; a re-picked
                // name replaces its earlier pick rather than stacking a
                // duplicate (the service refuses duplicate input names).
                e.target.value = '';
                setFiles((cur) => [...cur.filter((c) => !chosen.some((f) => f.name === c.name)), ...chosen]);
              }}
            />
            <div className="region-actions">
              <button className="pill-btn" onClick={() => fileRef.current?.click()}>Choose .osm.pbf files</button>
            </div>
            {files.length > 0 && (
              <p role="status">
                {files.length} extract{files.length === 1 ? '' : 's'} · {formatBytes(files.reduce((n, f) => n + (Number.isFinite(f.size) ? f.size : 0), 0))} total
              </p>
            )}
            {files.map((f, i) => (
              <div key={`${f.name}:${i}`} className="field-row" style={{ margin: '8px 0' }}>
                <span className="truncate" style={{ flex: 1, alignSelf: 'center' }} title={f.name}>{f.name}</span>
                <span style={{ alignSelf: 'center' }}>{formatBytes(f.size)}</span>
                <button className="text-btn" onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))} aria-label={`Remove ${f.name} from the upload`}>Remove</button>
              </div>
            ))}
            {files.length > 0 && (
              <label className="field">Region name (optional)
                <input value={region} maxLength={200} onChange={(e) => setRegion(e.target.value)} placeholder="prairies" autoComplete="off" spellCheck={false} />
              </label>
            )}
            {pickProblem && <p role="alert">{pickProblem}</p>}
            {sizeNote && <p role="status">{sizeNote}</p>}
            <div className="region-actions">
              <button
                className="pill-btn"
                disabled={!files.length || !!pickProblem || !server}
                onClick={() => { buildId.current = null; dropStaged(); void run(); }}
              >Upload and build</button>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

/**
 * What is on screen while the run is on: the four-phase step strip and the
 * phase card, all announced the way `ImportRunCard` announces — stage in the
 * live region, numbers in the progressbar, and the region filled one frame
 * after mount so its first message is not dropped.
 */
function RunCard(props: {
  phase: Phase;
  serverName: string;
  buildId: string | null;
  upload: UploadProgress | null;
  status: BuildStatus | null;
  download: DownloadProgress | null;
  error: { phase: Phase; message: string } | null;
  elapsed: number;
  samples: readonly { at: number; bytes: number }[];
  onCancel: () => void;
  onRetry?: () => void;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const order = PHASES.findIndex((p) => p.id === props.phase);
  const failed = props.error?.phase;

  const total = props.download?.total ?? props.upload?.total ?? null;
  const { bytesPerSecond, etaSeconds } = rateAndEta(props.samples, total);
  const speed = bytesPerSecond !== null ? `${formatBytes(bytesPerSecond)}/s` : null;
  const eta = etaSeconds !== null ? `about ${formatDuration(Math.round(etaSeconds))} left` : null;

  let stage = '';
  let pct: number | null = null;
  let detail: ReactNode = null;
  if (props.error) {
    stage = `Failed — ${PHASES.find((p) => p.id === props.error!.phase)?.label.toLowerCase() ?? props.error.phase}`;
  } else if (props.phase === 'upload' && props.upload) {
    stage = `Uploading to ${props.serverName}`;
    pct = props.upload.fraction;
    detail = props.upload.total !== null
      ? `${formatBytes(props.upload.sent)} of ${formatBytes(props.upload.total)}`
      : `${formatBytes(props.upload.sent)} uploaded, total size unknown`;
  } else if (props.phase === 'build') {
    const done = (props.status?.stages ?? []).filter((s) => s.state === 'done').length;
    const count = props.status?.stages.length ?? 0;
    stage = props.status?.state === 'queued' ? 'Waiting in the build queue' : 'Building the pack';
    pct = count > 0 ? done / count : null;
    detail = props.status ? `${done} of ${count} stages done` : 'Contacting the build queue';
  } else if (props.phase === 'download' && props.download) {
    stage = 'Downloading and verifying the pack';
    pct = props.download.fraction === null ? null : Math.min(1, props.download.fraction);
    detail = props.download.total !== null
      ? `about ${Math.round((props.download.fraction ?? 0) * 100)}% · ${formatBytes(props.download.received)} of ~${formatBytes(props.download.total)}`
      : `${formatBytes(props.download.received)} downloaded`;
  } else {
    stage = 'Installing the pack on this device';
    detail = 'Verifying and mounting';
  }

  return (
    <div>
      <div className="import-steps" aria-hidden="true">
        {PHASES.map((p, i) => {
          const state = failed === p.id ? 'failed' : i < order ? 'done' : i === order ? 'active' : 'pending';
          return (
            <Fragment key={p.id}>
              {i > 0 && <div className={`import-connector ${i <= order ? 'on' : ''}`} />}
              <div className={`import-step ${state}`}>
                <span className="import-dot">
                  {state === 'done' ? <IconCheck size={ICON.tertiary} /> : state === 'failed' ? <IconClose size={ICON.tertiary} /> : i + 1}
                </span>
                <span className="import-label">{p.label}</span>
              </div>
            </Fragment>
          );
        })}
      </div>

      <div className="progress-card">
        {/* The live region carries only the stage; the byte counts change
            hundreds of times and would be the firehose. */}
        <div className="progress-stage" role="status" aria-live="polite" aria-atomic="true">
          {ready ? (props.error ? `${stage} — ${props.error.message}` : stage) : ''}
        </div>
        {detail && (
          <div className="progress-pct" aria-hidden="true">
            {detail}{speed ? ` · ${speed}` : ''}{eta ? ` · ${eta}` : ''}{` · ${formatDuration(Math.round(props.elapsed))} elapsed`}
          </div>
        )}
        <div
          className="bar"
          role="progressbar"
          aria-label={stage || 'Building the pack'}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct === null ? undefined : Math.round(pct * 100)}
          aria-valuetext={pct === null ? 'Working, progress unknown' : `${Math.round(pct * 100)} percent — ${stage}`}
        >
          <div
            className={pct === null ? 'fill anim' : 'fill'}
            style={pct === null ? undefined : { width: `${Math.round(pct * 100)}%` }}
          />
        </div>
        {props.buildId && (
          <div style={{ marginTop: DP.P2, color: ink.secondary, ...T.sub3 }}>
            Build <code>{props.buildId}</code> — keep it to retrieve this build
            from Import a pack if this run is interrupted.
          </div>
        )}
        {props.phase === 'build' && (props.status?.stages.length ?? 0) > 0 && (
          <ul style={{ listStyle: 'none', padding: 0, margin: `${DP.P2}px 0 0`, color: ink.secondary }}>
            {props.status!.stages.map((s) => (
              <li key={s.name} className="field-row" style={{ minHeight: 32, gap: DP.P2 }}>
                <span style={{ width: 24, textAlign: 'center' }}>
                  {s.state === 'done' ? <IconCheck size={ICON.tertiary} />
                    : s.state === 'running' ? <IconRefresh size={ICON.tertiary} />
                    : <IconDot size={ICON.tertiary} color={ink.secondary} />}
                </span>
                <span style={{ flex: 1 }}>{s.name}</span>
                <span>{s.state === 'done' && s.ms > 0 ? formatDuration(Math.round(s.ms / 1000)) : s.state}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="region-actions">
          {props.error && props.onRetry && <button className="pill-btn" onClick={props.onRetry}>Try again</button>}
          <button className="pill-btn ghost" onClick={props.onCancel}>{props.error ? 'Start over' : 'Cancel'}</button>
        </div>
      </div>
    </div>
  );
}
