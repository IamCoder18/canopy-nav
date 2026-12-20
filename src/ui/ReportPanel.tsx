import React, { useRef } from 'react';
import { type as T, ICON } from '../theme';
import { IconCar, IconClock, IconClose, IconInfo, IconMessage, IconWarning } from '../icons';
import { focusQuietly, trapTabKey } from './focus';

const REPORT_KINDS: { kind: string; icon: React.ReactNode; detail: string }[] = [
  { kind: 'Crash', icon: <IconCar size={ICON.secondary} />, detail: 'Collision ahead or on the road' },
  { kind: 'Hazard', icon: <IconWarning size={ICON.secondary} />, detail: 'Debris, an animal, a stalled car' },
  { kind: 'Speed trap', icon: <IconClock size={ICON.secondary} />, detail: 'Enforcement camera or stop' },
  { kind: 'Police', icon: <IconMessage size={ICON.secondary} />, detail: 'An officer or a checkpoint' },
  { kind: 'Road closed', icon: <IconClose size={ICON.secondary} />, detail: 'A block, a detour, roadworks' },
  { kind: 'Bad weather', icon: <IconInfo size={ICON.secondary} />, detail: 'Fog, ice, heavy rain, flooding' },
];

export default function ReportPanel(props: {
  reports: number;
  onPick: (kind: string) => void;
  onClose: () => void;
}) {
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel"
      role="dialog"
      tabIndex={-1}
      aria-modal="true"
      aria-label="Report a problem"
      onKeyDown={(e) => { trapTabKey(e, e.currentTarget); }}
      ref={(el) => {
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Report a problem</h2>
        <button className="icon-btn" onClick={props.onClose} aria-label="Close report sheet">
          <IconClose size={ICON.secondary} />
        </button>
      </div>
      <div className="report-note" style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
        Marked on the map at your position and shared with your configured pack server when online.
      </div>
      <div className="layer-list" role="group" aria-label="Problem type">
        {REPORT_KINDS.map((r) => (
          <button
            key={r.kind}
            className="report-row"
            onClick={() => props.onPick(r.kind)}
            aria-label={`Report ${r.kind.toLowerCase()} — ${r.detail}`}
          >
            <span className="report-icon" aria-hidden="true">{r.icon}</span>
            <span className="layer-text">
              <span style={T.body3m}>{r.kind}</span>
              <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>{r.detail}</span>
            </span>
          </button>
        ))}
      </div>
      {props.reports > 0 && (
        <div className="report-count" style={{ ...T.sub3, color: 'var(--ink-tertiary)' }} role="status">
          {props.reports} report{props.reports === 1 ? '' : 's'} marked on the map.
        </div>
      )}
    </div>
  );
}
