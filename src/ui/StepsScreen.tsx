import React, { useEffect } from 'react';
import { stepsEmptyReason } from '../nav/steps';
import type { LegStep } from '../nav/maneuver';
import { type as T, DP, ICON, SEP } from '../theme';
import { ManeuverIcon, IconBack, IconPin } from '../icons';

export default function StepsScreen({
  steps,
  onBack,
  inferred,
  engineLabel,
  tooSparseToInfer,
  destination,
  headingRef,
}: {
  steps: LegStep[];
  onBack: () => void;
  inferred?: boolean;
  engineLabel?: string | null;
  tooSparseToInfer?: boolean;
  destination?: { label: string } | null;
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  useEffect(() => {
    const el = headingRef && typeof headingRef === 'object'
      ? headingRef.current
      : null;
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Route steps</h1>
      </div>
      <ol className="search-results" aria-label="Turn-by-turn instructions">
        {steps.length === 0 && (
          <li>
            <div className="hint-card">
              <div style={T.body3m}>No turn-by-turn instructions for this route</div>
              <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1 }}>
                {stepsEmptyReason({ inferred: !!inferred, tooSparseToInfer: !!tooSparseToInfer, engineLabel })}
              </div>
            </div>
          </li>
        )}
        {steps.length > 0 && inferred && (
          <li style={{ marginBottom: DP.P2 }}>
            <div className="hint-card warn" role="note">
              <div style={T.body3m}>Estimated from the road shape</div>
              <div style={{ ...T.sub3, color: 'var(--ink-on-warn, #EFE0B4)', marginTop: DP.P1 }}>
                {engineLabel
                  ? `${engineLabel} does not supply turn-by-turn guidance, so these steps are inferred from where the road bends. `
                  : 'These steps are inferred from where the road bends rather than from real instructions. '}
                Treat them as a rough guide, not as directions.
              </div>
            </div>
          </li>
        )}
        {steps.map((s, i) => (
          <li key={i} className="result-row">
            <span className="result-icon"><ManeuverIcon kind={s.icon} size={ICON.secondary} /></span>
            <span className="result-text">
              <span style={T.body3m}>{s.title}</span>
              <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                {s.shield ? `Exit ${s.shield}${SEP}` : ''}{s.distanceLabel}
              </span>
            </span>
          </li>
        ))}
        {destination && steps.length > 0 && (
          <li className="result-row arrival-row">
            <span className="result-icon"><IconPin size={ICON.secondary} /></span>
            <span className="result-text">
              <span style={T.body3m}>Arrive at {destination.label}</span>
              <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>Destination</span>
            </span>
          </li>
        )}
      </ol>
    </div>
  );
}
