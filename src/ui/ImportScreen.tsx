import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { buildStageStep, type BuildProgress } from '../osm/engine';
import type { Region } from '../osm/regions';
import { type as T, DP, ICON } from '../theme';
import { IconBack, IconChevronRight, IconFile, IconPlus, IconWarning } from '../icons';
import { ImportMessage, ImportSteps, ProgressCard } from './ImportStatus';
import { focusQuietly, resetScroll } from './focus';

const CreatePackFlow = lazy(() => import('../regions/CreatePackFlow'));
const ImportPackView = lazy(() => import('../regions/ImportPackView'));

export default function ImportScreen(props: {
  progress: BuildProgress | null;
  error: string | null;
  warn?: string | null;
  onDismissError?: () => void;
  onDismissWarn?: () => void;
  onFile: (f: File) => void;
  onInstalled: (r: Region) => void;
  onBack: () => void;
  backRef?: React.MutableRefObject<(() => boolean) | null>;
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  const [view, setView] = useState<'hub' | 'import' | 'create' | 'raw'>('hub');
  const [dragging, setDragging] = useState(false);
  const busyAbort = useRef<(() => void) | null>(null);
  const [flowBusy, setFlowBusy] = useState(false);
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  const onBusyChange = useCallback((abort: (() => void) | null) => {
    busyAbort.current = abort;
    setFlowBusy(!!abort);
  }, []);
  const [pickedName, setPickedName] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const setTitleRef = (el: HTMLHeadingElement | null) => {
    titleRef.current = el;
    const r = props.headingRef;
    if (typeof r === 'function') r(el);
    else if (r && typeof r === 'object') (r as React.MutableRefObject<HTMLHeadingElement | null>).current = el;
  };
  useEffect(() => {
    focusQuietly(titleRef.current);
    resetScroll();
  }, [view]);
  const { backRef } = props;
  useEffect(() => {
    if (!backRef) return;
    backRef.current = () => {
      if (view === 'hub') return false;
      if (leaveConfirm) {
        setLeaveConfirm(false);
        return true;
      }
      if (flowBusy) {
        setLeaveConfirm(true);
        return true;
      }
      setView('hub');
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, view, flowBusy, leaveConfirm]);
  const [lastStage, setLastStage] = useState<string | null>(null);
  useEffect(() => {
    if (props.progress) setLastStage(props.progress.stage);
  }, [props.progress]);

  const running = !!props.progress;
  const phase = running && props.progress
    ? buildStageStep(props.progress.stage)
    : lastStage
      ? buildStageStep(lastStage)
      : 'choose';

  const pick = (f: File) => {
    setPickedName(f.name);
    props.onFile(f);
  };

  const title = view === 'import' ? 'Import a pack'
    : view === 'create' ? 'Create a pack'
    : view === 'raw' ? 'Raw map data'
    : 'Import a map';

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button
          className="icon-btn"
          onClick={() => {
            if (view === 'hub') { props.onBack(); return; }
            if (leaveConfirm) { setLeaveConfirm(false); return; }
            if (flowBusy) { setLeaveConfirm(true); return; }
            setView('hub');
          }}
          aria-label="Back"
        ><IconBack size={ICON.primary} /></button>
        <h1 ref={setTitleRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>{title}</h1>
      </div>

      <div className="settings-body">
        {props.progress && <ProgressCard progress={props.progress} />}
        {leaveConfirm && (
          <div className="error-card warn" role="alert">
            <div>
              A build is in progress. Leaving cancels it on this device — the
              pack server may still finish the build, and it can be retrieved
              later from Import a pack.
            </div>
            <div className="region-actions">
              <button className="pill-btn" onClick={() => setLeaveConfirm(false)}>Keep building</button>
              <button
                className="pill-btn danger"
                onClick={() => {
                  busyAbort.current?.();
                  busyAbort.current = null;
                  setFlowBusy(false);
                  setLeaveConfirm(false);
                  setView('hub');
                }}
              >Leave and cancel</button>
            </div>
          </div>
        )}
        {view === 'hub' && (
          <>
            <button
              type="button"
              className="continue-card"
              style={{ width: '100%', marginBottom: DP.P3 }}
              aria-label="Import a pack"
              onClick={() => setView('import')}
            >
              <IconFile size={ICON.primary} />
              <div className="continue-left">
                <div style={T.body3m}>Import a pack</div>
                <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                  A finished pack from this device or a completed build on your
                  pack server — turn-by-turn routing, real search, offline tiles.
                </div>
              </div>
              <IconChevronRight size={ICON.primary} />
            </button>
            <button
              type="button"
              className="continue-card"
              style={{ width: '100%', marginBottom: DP.P3 }}
              aria-label="Create a pack"
              onClick={() => setView('create')}
            >
              <IconPlus size={ICON.primary} />
              <div className="continue-left">
                <div style={T.body3m}>Create a pack</div>
                <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                  Upload <code>.osm.pbf</code> extracts to a pack server and
                  install the pack it builds. The server and its API key are
                  checked first — and set up here if you have none.
                </div>
              </div>
              <IconChevronRight size={ICON.primary} />
            </button>
            <div className="hint-card">
              <div style={{ display: 'flex', gap: DP.P2, alignItems: 'flex-start' }}>
                <IconWarning size={ICON.secondary} color="var(--semantic-warn, #F0B45A)" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={T.body3m}>Raw map data — deprecated</div>
                  <p style={{ ...T.sub3, color: 'var(--ink-secondary)', margin: `${DP.P1}px 0 ${DP.P2}px` }}>
                    Direct <code>.osm</code> and <code>.osm.pbf</code> imports
                    build an offline graph with the deprecated router: no
                    turn-by-turn, no real search, no offline tiles.
                  </p>
                  <button className="text-btn" onClick={() => setView('raw')}>Import raw .osm or .osm.pbf</button>
                </div>
              </div>
            </div>
          </>
        )}

        {view === 'import' && (
          <Suspense fallback={null}>
            <ImportPackView onFile={props.onFile} onInstalled={props.onInstalled} onBusyChange={onBusyChange} />
          </Suspense>
        )}

        {view === 'create' && (
          <Suspense fallback={null}>
            <CreatePackFlow onInstalled={props.onInstalled} onExit={() => setView('hub')} onBusyChange={onBusyChange} />
          </Suspense>
        )}

        {view === 'raw' && (
          <>
            <ImportSteps phase={phase} done={false} failed={!!props.error} />

            {running && props.progress ? (
              <ImportRunCard progress={props.progress} pickedName={pickedName} />
            ) : (
              <button
                type="button"
                className={`dropzone ${dragging ? 'over' : ''}`}
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files[0];
                  if (f) pick(f);
                }}
              >
                <span className="dropzone-icon"><IconFile size={64} color="var(--ink-secondary)" /></span>
                <span style={{ ...T.body1m, marginTop: DP.P3 }}>Choose or drop an .osm file</span>
                <span style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1, textAlign: 'center' }}>
                  Read directly and routed with the deprecated graph router.<br />
                  For turn-by-turn, real search and offline tiles, create a pack instead.
                </span>
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept=".osm,.pbf,.xml,application/octet-stream"
              className="visually-hidden-input"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); }}
            />
          </>
        )}

        {props.error && (
          <ImportMessage tone="error" message={props.error} onDismiss={() => props.onDismissError?.()} />
        )}
        {props.warn && (
          <ImportMessage tone="warn" message={props.warn} onDismiss={() => props.onDismissWarn?.()} />
        )}
      </div>
    </div>
  );
}

function ImportRunCard({ progress, pickedName }: { progress: BuildProgress; pickedName: string | null }) {
  const pct = Math.round(progress.pct * 100);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="import-run">
      <div className="import-run-head">
        <div className="import-run-stage" role="status" aria-live="polite" aria-atomic="true">
          {ready ? (pickedName ? `${progress.stage} — ${pickedName}` : progress.stage) : ''}
        </div>
        <div className="import-run-pct" aria-hidden="true">{pct}%</div>
      </div>
      <div
        className="bar"
        role="progressbar"
        aria-label="Importing map"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct} percent — ${progress.stage}`}
      >
        <div className="fill" style={{ width: `${pct}%` }} />
      </div>
      {pickedName && (
        <div className="import-run-file">
          <IconFile size={ICON.tertiary} />
          <span>{pickedName}</span>
        </div>
      )}
    </div>
  );
}
