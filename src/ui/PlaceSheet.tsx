import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { formatDistance, type LatLng } from '../geo';
import type { SavedList } from '../settings';
import { DP, R, SEP, type as T } from '../theme';

export type Units = 'metric' | 'imperial';

export interface PlaceSheetPlace {
  label: string;
  detail?: string;
  category?: string;
}

export interface PlaceSheetProps {
  pin: LatLng;
  loading: boolean;
  place: PlaceSheetPlace | null;
  distanceM: number | null;
  units: Units;
  hasActiveRoute: boolean;
  savedLists?: SavedList[];
  onSaveToList?: (listId: string) => void;
  onDirections: () => void;
  onStart: () => void;
  onAddStop?: () => void;
  onSaveHome: () => void;
  onSaveWork: () => void;
  onClose: () => void;
}

function formatCoords(pin: LatLng): string {
  return `${pin[1].toFixed(5)}, ${pin[0].toFixed(5)}`;
}

const wrapStyle: CSSProperties = {
  position: 'fixed',
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 35,
  display: 'flex',
  justifyContent: 'center',
  padding: `${DP.P2}px ${DP.P2}px max(${DP.P3}px, env(safe-area-inset-bottom))`,
  pointerEvents: 'none',
};

const sheetStyle: CSSProperties = {
  pointerEvents: 'auto',
  width: '100%',
  maxWidth: 540,
  background: 'var(--surface-card, #262019)',
  color: 'var(--ink-primary, #F7F0E1)',
  borderRadius: R.R5,
  border: '1px solid var(--ink-divider, rgba(255,255,255,0.12))',
  boxShadow: 'var(--shadow-3, 0 6px 16px rgba(0,0,0,0.44), 0 12px 32px rgba(0,0,0,0.32))',
  padding: `${DP.P2}px ${DP.P4}px ${DP.P4}px`,
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P3,
};

const handleStyle: CSSProperties = {
  width: 40,
  height: 4,
  borderRadius: R.R6,
  background: 'var(--ink-outline, rgba(255,255,255,0.24))',
  alignSelf: 'center',
};

const headerRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: DP.P2,
};

const titleColStyle: CSSProperties = {
  minWidth: 0,
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: DP.P0,
};

const coordsRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: DP.P2,
  background: 'var(--surface-raised, #322A21)',
  borderRadius: R.R3,
  padding: `${DP.P1}px ${DP.P2}px`,
};

const primaryRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: DP.P2,
};

const secondaryRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: DP.P1,
};

export default function PlaceSheet({
  pin,
  loading,
  place,
  distanceM,
  units,
  hasActiveRoute,
  savedLists,
  onSaveToList,
  onDirections,
  onStart,
  onAddStop,
  onSaveHome,
  onSaveWork,
  onClose,
}: PlaceSheetProps) {
  const [copied, setCopied] = useState(false);
  const [listPickerOpen, setListPickerOpen] = useState(false);
  const timerRef = useRef<number | null>(null);
  const [lon, lat] = pin;

  useEffect(() => {
    setCopied(false);
    setListPickerOpen(false);
  }, [lon, lat]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const coordsText = formatCoords(pin);
  const title = place?.label?.trim() || coordsText;

  const metaParts: string[] = [];
  if (place?.category) metaParts.push(place.category);
  if (distanceM !== null && Number.isFinite(distanceM) && distanceM >= 0) {
    metaParts.push(formatDistance(distanceM, units));
  }
  const metaLine = metaParts.join(SEP);
  const subtitle = loading && !place
    ? 'Looking up address…'
    : place?.detail?.trim() || '';

  const handleCopy = () => {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clip?.writeText) return;
    void clip.writeText(coordsText).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => {
      // Clipboard may be blocked in non-secure contexts; ignore silently.
    });
  };

  return (
    <div style={wrapStyle}>
      <section
        role="region"
        aria-label="Selected place"
        style={sheetStyle}
      >
        <div style={handleStyle} aria-hidden="true" />

        <div style={headerRowStyle}>
          <div style={titleColStyle}>
            <h2
              style={{
                ...T.body1m,
                color: 'var(--ink-primary, #F7F0E1)',
                margin: 0,
                overflowWrap: 'anywhere',
              }}
            >
              {title}
            </h2>
            {metaLine && (
              <div style={{ ...T.sub2, color: 'var(--ink-tertiary, #BCAA8F)' }}>
                {metaLine}
              </div>
            )}
            {subtitle && (
              <div
                style={{
                  ...T.sub1,
                  color: 'var(--ink-secondary, #DED2BE)',
                  overflowWrap: 'anywhere',
                }}
              >
                {subtitle}
              </div>
            )}
          </div>

          <button
            type="button"
            className="pill-btn ghost pill-btn-icon"
            aria-label="Close"
            onClick={onClose}
            style={{ minWidth: 44, minHeight: 44, height: 44, flexShrink: 0 }}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>

        <div style={coordsRowStyle}>
          <span
            style={{
              ...T.sub3,
              color: 'var(--ink-secondary, #DED2BE)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {coordsText}
          </span>
          <button
            type="button"
            className="text-btn"
            onClick={handleCopy}
            style={{ height: 36, padding: `0 ${DP.P2}px`, fontSize: 15 }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>

        <div style={primaryRowStyle}>
          <button
            type="button"
            className="primary-btn"
            onClick={onDirections}
            style={{ flex: 1 }}
          >
            Directions
          </button>
          <button
            type="button"
            className="pill-btn"
            onClick={onStart}
            style={{ flex: 1 }}
          >
            Start
          </button>
        </div>

        <div style={secondaryRowStyle}>
          {hasActiveRoute && onAddStop && (
            <button
              type="button"
              className="secondary-btn"
              onClick={onAddStop}
              style={{ flex: '1 1 auto' }}
            >
              Add stop
            </button>
          )}
          <button
            type="button"
            className="secondary-btn"
            onClick={onSaveHome}
            style={{ flex: '1 1 auto' }}
          >
            Set Home
          </button>
          <button
            type="button"
            className="secondary-btn"
            onClick={onSaveWork}
            style={{ flex: '1 1 auto' }}
          >
            Set Work
          </button>
          {savedLists && savedLists.length > 0 && onSaveToList && (
            <button
              type="button"
              className="secondary-btn"
              aria-expanded={listPickerOpen}
              onClick={() => setListPickerOpen((o) => !o)}
              style={{ flex: '1 1 auto' }}
            >
              Save to list
            </button>
          )}
        </div>

        {listPickerOpen && savedLists && savedLists.length > 0 && onSaveToList && (
          <div
            role="group"
            aria-label="Choose a saved list"
            style={{ display: 'flex', flexWrap: 'wrap', gap: DP.P1 }}
          >
            {savedLists.map((list) => {
              const inList = list.places.some(
                (p) => Math.abs(p.pos[0] - lon) < 1e-4 && Math.abs(p.pos[1] - lat) < 1e-4,
              );
              return (
                <button
                  key={list.id}
                  type="button"
                  className={`mode-pill ${inList ? 'on' : ''}`}
                  onClick={() => {
                    onSaveToList(list.id);
                    setListPickerOpen(false);
                  }}
                >
                  {inList ? `✓ ${list.name}` : list.name}
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
