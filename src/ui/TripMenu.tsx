import { useRef } from 'react';
import { type as T, ICON } from '../theme';
import { IconClose, IconLayers, IconMinus, IconOverview, IconPlus, ManeuverIcon } from '../icons';
import { focusQuietly, trapTabKey } from './focus';

export default function TripMenu(props: {
  onSteps: () => void;
  onOverview: () => void;
  onLayers: () => void;
  onZoom: (dir: 'in' | 'out') => void;
  onClose: () => void;
}) {
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel trip-menu"
      role="dialog"
      tabIndex={-1}
      aria-modal="true"
      aria-label="Trip options"
      onKeyDown={(e) => { trapTabKey(e, e.currentTarget); }}
      ref={(el) => {
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Trip options</h2>
        <button className="icon-btn" onClick={props.onClose} aria-label="Close trip options">
          <IconClose size={ICON.secondary} />
        </button>
      </div>
      <div className="layer-list">
        <button className="report-row" onClick={props.onSteps} aria-label="Route steps">
          <span className="report-icon" aria-hidden="true"><ManeuverIcon kind="continue" size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Steps</span>
            <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>The turn-by-turn list for this trip</span>
          </span>
        </button>
        <button className="report-row" onClick={props.onOverview} aria-label="Route overview">
          <span className="report-icon" aria-hidden="true"><IconOverview size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Route overview</span>
            <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>Frame the whole route on the map</span>
          </span>
        </button>
        <button className="report-row" onClick={props.onLayers} aria-label="Map layers">
          <span className="report-icon" aria-hidden="true"><IconLayers size={ICON.secondary} /></span>
          <span className="layer-text">
            <span style={T.body3m}>Map layers</span>
            <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>Map detail and traffic</span>
          </span>
        </button>
        <div className="trip-zoom">
          <button className="pill-btn" onClick={() => props.onZoom('in')} aria-label="Zoom in">
            <IconPlus size={ICON.secondary} />
            <span style={T.body3}>Zoom in</span>
          </button>
          <button className="pill-btn" onClick={() => props.onZoom('out')} aria-label="Zoom out">
            <IconMinus size={ICON.secondary} />
            <span style={T.body3}>Zoom out</span>
          </button>
        </div>
      </div>
    </div>
  );
}
