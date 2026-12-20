import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { DP, R, type as T } from '../theme';
import type { PlaceSlot, SavedPlace } from '../settings';
import { focusQuietly, trapTabKey } from './focus';

export type Units = 'metric' | 'imperial';

export interface OobeFlowProps {
  units: Units;
  onChangeUnits: (units: Units) => void;
  places?: Partial<Record<PlaceSlot, SavedPlace>>;
  locationStatus?: string | null;
  onRequestLocation: () => void;
  onOpenImport: () => void;
  onOpenRegions: () => void;
  onTestVoice: () => void;
  onComplete: () => void;
  onSkip?: () => void;
}

const TOTAL_STEPS = 4;

const backdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 60,
  background: 'var(--ink-scrim84, rgba(0,0,0,0.84))',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: DP.P3,
};

const cardStyle: CSSProperties = {
  width: '100%',
  maxWidth: 540,
  maxHeight: 'calc(100vh - 32px)',
  overflowY: 'auto',
  background: 'var(--surface-card, #262019)',
  color: 'var(--ink-primary)',
  borderRadius: R.R5,
  border: '1px solid var(--ink-divider, rgba(255,255,255,0.12))',
  boxShadow: 'var(--shadow-3, 0 6px 16px rgba(0,0,0,0.44), 0 12px 32px rgba(0,0,0,0.32))',
  padding: DP.P5,
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P4,
};

const headerRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: DP.P2,
};

const dotsStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: DP.P1,
};

const footerRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: DP.P2,
  marginTop: DP.P1,
};

const stackStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P2,
};

const subCardStyle: CSSProperties = {
  background: 'var(--surface-raised, #322A21)',
  borderRadius: R.R4,
  padding: DP.P3,
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P1,
};

export default function OobeFlow({
  units,
  onChangeUnits,
  places,
  locationStatus,
  onRequestLocation,
  onOpenImport,
  onOpenRegions,
  onTestVoice,
  onComplete,
  onSkip,
}: OobeFlowProps) {
  const [step, setStep] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const finishSkip = onSkip ?? onComplete;

  // Focus the step heading on every step change (and on mount), so a
  // keyboard/switch user lands on the new step's title rather than on a
  // control from the step they just left.
  useEffect(() => {
    const heading = dialogRef.current?.querySelector<HTMLElement>('h2');
    focusQuietly(heading ?? dialogRef.current);
  }, [step]);

  const homeLabel = places?.home?.label ?? 'Not set';
  const workLabel = places?.work?.label ?? 'Not set';

  return (
    <div style={backdropStyle}>
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label="Welcome to Canopy"
        style={cardStyle}
        onKeyDown={(e) => { trapTabKey(e, e.currentTarget); }}
      >
        <div style={headerRowStyle}>
          <span style={{ ...T.sub2, color: 'var(--ink-tertiary)' }}>
            Step {step + 1} of {TOTAL_STEPS}
          </span>
          <div style={dotsStyle} aria-hidden="true">
            {Array.from({ length: TOTAL_STEPS }, (_, idx) => (
              <span
                key={idx}
                style={{
                  width: idx === step ? 24 : 8,
                  height: 8,
                  borderRadius: R.R6,
                  background: idx <= step ? 'var(--accent)' : 'var(--ink-outline, rgba(255,255,255,0.24))',
                  transition: 'width 150ms ease, background 150ms ease',
                }}
              />
            ))}
          </div>
        </div>

        {step === 0 && (
          <>
            <div style={stackStyle}>
              <h2 style={{ ...T.display3, color: 'var(--ink-primary)', margin: 0 }}>
                Welcome to Canopy
              </h2>
              <p style={{ ...T.body3, color: 'var(--ink-secondary)', margin: 0 }}>
                Privacy-first offline navigation built for the road. Plan routes
                with on-device Valhalla routing and clear neural voice guidance —
                no tracking, no account required.
              </p>
            </div>

            <div className="hint-card" style={{ background: 'var(--surface-raised)', gap: DP.P1 }}>
              <div style={{ ...T.body3m, color: 'var(--ink-primary)' }}>
                On-device routing &amp; voice
              </div>
              <div style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>
                Works offline with regional map packs, or online whenever you
                prefer live routing.
              </div>
            </div>

            <div style={footerRowStyle}>
              <button type="button" className="text-btn" onClick={finishSkip}>
                Skip
              </button>
              <button type="button" className="primary-btn" onClick={() => setStep(1)}>
                Get started
              </button>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <div style={stackStyle}>
              <h2 style={{ ...T.display3, color: 'var(--ink-primary)', margin: 0 }}>
                Location access
              </h2>
              <p style={{ ...T.body3, color: 'var(--ink-secondary)', margin: 0 }}>
                Canopy uses your device GPS to center the map on you and drive
                turn-by-turn guidance. Your position never leaves your device.
              </p>
            </div>

            <div style={stackStyle}>
              <button
                type="button"
                className="pill-btn"
                onClick={onRequestLocation}
                style={{ alignSelf: 'flex-start' }}
              >
                Enable location
              </button>
              {locationStatus && (
                <div
                  role="status"
                  aria-live="polite"
                  className="hint-card"
                  style={{ background: 'var(--surface-raised)', padding: DP.P3 }}
                >
                  <span style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>
                    {locationStatus}
                  </span>
                </div>
              )}
            </div>

            <div style={footerRowStyle}>
              <button type="button" className="text-btn" onClick={finishSkip}>
                Skip
              </button>
              <div style={{ display: 'flex', gap: DP.P2 }}>
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={() => setStep(0)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => setStep(2)}
                >
                  Continue
                </button>
              </div>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <div style={stackStyle}>
              <h2 style={{ ...T.display3, color: 'var(--ink-primary)', margin: 0 }}>
                Offline maps
              </h2>
              <p style={{ ...T.body3, color: 'var(--ink-secondary)', margin: 0 }}>
                Install an offline region pack for full turn-by-turn routing
                without cell service, or start immediately with online maps.
              </p>
            </div>

            <div style={stackStyle}>
              <button
                type="button"
                className="pill-btn"
                onClick={onOpenImport}
                style={{ width: '100%' }}
              >
                Import or build a pack
              </button>
              <button
                type="button"
                className="secondary-btn"
                onClick={onOpenRegions}
                style={{ width: '100%' }}
              >
                Browse regions
              </button>
              <button
                type="button"
                className="text-btn"
                onClick={() => setStep(3)}
                style={{ alignSelf: 'center' }}
              >
                Use online maps for now
              </button>
            </div>

            <div style={footerRowStyle}>
              <button type="button" className="secondary-btn" onClick={() => setStep(1)}>
                Back
              </button>
              <button type="button" className="text-btn" onClick={finishSkip}>
                Skip
              </button>
            </div>
          </>
        )}

        {step === 3 && (
          <>
            <div style={stackStyle}>
              <h2 style={{ ...T.display3, color: 'var(--ink-primary)', margin: 0 }}>
                Personalize
              </h2>
              <p style={{ ...T.body3, color: 'var(--ink-secondary)', margin: 0 }}>
                Choose your distance units and preview voice guidance. You can
                change these anytime in Settings.
              </p>
            </div>

            <div style={stackStyle}>
              <div style={{ ...T.sub2, color: 'var(--ink-tertiary)' }}>Distance units</div>
              <div className="choice-row" role="group" aria-label="Distance units">
                <button
                  type="button"
                  className={`choice choice-btn${units === 'metric' ? ' on' : ''}`}
                  aria-pressed={units === 'metric'}
                  onClick={() => onChangeUnits('metric')}
                >
                  Metric (km)
                </button>
                <button
                  type="button"
                  className={`choice choice-btn${units === 'imperial' ? ' on' : ''}`}
                  aria-pressed={units === 'imperial'}
                  onClick={() => onChangeUnits('imperial')}
                >
                  Imperial (mi)
                </button>
              </div>
            </div>

            <div style={subCardStyle}>
              <div style={{ ...T.sub2, color: 'var(--ink-tertiary)' }}>Saved places</div>
              <div style={{ ...T.sub1, color: 'var(--ink-primary)' }}>
                Home: <span style={{ color: 'var(--ink-secondary)' }}>{homeLabel}</span>
              </div>
              <div style={{ ...T.sub1, color: 'var(--ink-primary)' }}>
                Work: <span style={{ color: 'var(--ink-secondary)' }}>{workLabel}</span>
              </div>
              <div style={{ ...T.sub3, color: 'var(--ink-tertiary)' }}>
                Long-press any spot on the map to set Home or Work.
              </div>
            </div>

            <div>
              <button type="button" className="pill-btn" onClick={onTestVoice}>
                Test voice
              </button>
            </div>

            <div style={footerRowStyle}>
              <button type="button" className="secondary-btn" onClick={() => setStep(2)}>
                Back
              </button>
              <button type="button" className="primary-btn" onClick={onComplete}>
                Start exploring
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
