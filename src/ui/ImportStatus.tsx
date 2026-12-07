import React, { useEffect, useState } from 'react';
import { buildStageStep, type BuildProgress } from '../osm/engine';
import { DP, ICON } from '../theme';
import { IconCheck, IconClose, IconInfo } from '../icons';

/**
 * The import pipeline as three steps: choose the file, read and parse it,
 * build the routing graph.
 */
export function ImportSteps(props: {
  phase: 'choose' | 'read' | 'build';
  done: boolean;
  failed: boolean;
}) {
  const order = { choose: 0, read: 1, build: 2 } as const;
  const state = (step: keyof typeof order): 'pending' | 'active' | 'done' | 'failed' => {
    if (props.failed && step === props.phase) return 'failed';
    if (props.done) return 'done';
    if (step === props.phase) return 'active';
    return order[step] < order[props.phase] ? 'done' : 'pending';
  };
  const dot = (s: ReturnType<typeof state>, n: number) =>
    s === 'done' ? <IconCheck size={ICON.tertiary} />
      : s === 'failed' ? <IconClose size={ICON.tertiary} />
      : n;

  return (
    <div className="import-steps" aria-hidden="true">
      {(['choose', 'read', 'build'] as const).map((step, i) => (
        <React.Fragment key={step}>
          {i > 0 && (
            <div className={`import-connector ${order[step] <= order[props.phase] || props.done ? 'on' : ''}`} />
          )}
          <div className={`import-step ${state(step)}`}>
            <span className="import-dot">{dot(state(step), i + 1)}</span>
            <span className="import-label">
              {step === 'choose' ? 'Choose file' : step === 'read' ? 'Read & parse' : 'Build graph'}
            </span>
          </div>
        </React.Fragment>
      ))}
    </div>
  );
}

/**
 * A long-running import, and what a driver hears while it runs.
 */
export function ProgressCard({ progress }: { progress: BuildProgress }) {
  const pct = Math.round(progress.pct * 100);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return (
    <div className="progress-card">
      <ImportSteps phase={buildStageStep(progress.stage)} done={false} failed={false} />
      <div className="progress-stage" role="status" aria-live="polite" aria-atomic="true">
        {ready ? progress.stage : ''}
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
      <div className="progress-pct" aria-hidden="true">{pct}%</div>
    </div>
  );
}

/**
 * An import message the user can see, read and dismiss.
 */
export function ImportMessage({
  tone, message, onDismiss,
}: {
  tone: 'error' | 'warn';
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div
      className={`error-card ${tone}`}
      role={tone === 'error' ? 'alert' : 'status'}
      style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: DP.P2 }}
    >
      {tone === 'warn' && <IconInfo size={ICON.secondary} />}
      <span style={{ flex: '1 1 auto', minWidth: 0 }}>{message}</span>
      <button
        type="button"
        className="msg-dismiss"
        onClick={onDismiss}
        aria-label={tone === 'error' ? 'Dismiss this error' : 'Dismiss this message'}
      >
        <IconClose size={ICON.tertiary} />
      </button>
    </div>
  );
}
