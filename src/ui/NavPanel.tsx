import { useRef } from 'react';
import type { BasemapMode } from '../map/style';
import { type as T, DP, ICON } from '../theme';
import { IconClose, IconRefresh } from '../icons';
import { focusQuietly } from './focus';

export type LayerId = 'default' | 'traffic';

export interface LayerOption {
  id: LayerId;
  label: string;
  detail: string;
  available: boolean;
}

export default function NavPanel(props: {
  layer: LayerId;
  options: LayerOption[];
  onPick: (id: LayerId) => void;
  basemapMode: BasemapMode;
  onPickBasemap: (mode: BasemapMode) => void;
  onClose: () => void;
  onCheckTraffic: () => void;
  checking: boolean;
  canCheckTraffic: boolean;
}) {
  const basemaps: { id: BasemapMode; label: string; detail: string }[] = [
    { id: 'default', label: 'Default', detail: 'Vector street map' },
    { id: 'satellite', label: 'Satellite', detail: 'Aerial imagery' },
    { id: 'terrain', label: 'Terrain', detail: 'Topographic contour relief' },
  ];
  const sheetHadFocus = useRef(false);
  return (
    <div
      className="nav-panel"
      role="dialog"
      tabIndex={-1}
      aria-modal="true"
      aria-label="Map layers"
      ref={(el) => {
        if (el && !sheetHadFocus.current) {
          sheetHadFocus.current = true;
          focusQuietly(el);
        }
      }}
    >
      <div className="panel-head">
        <h2 className="panel-title" style={T.body3m}>Map layers</h2>
        {props.canCheckTraffic && (
          <button
            className="icon-btn"
            onClick={props.onCheckTraffic}
            disabled={props.checking}
            aria-label="Ask the routing provider for traffic data again"
          >
            <IconRefresh size={ICON.secondary} />
          </button>
        )}
        <button className="icon-btn" onClick={props.onClose} aria-label="Close map layers">
          <IconClose size={ICON.secondary} />
        </button>
      </div>

      <div className="layer-list" role="radiogroup" aria-label="Map layer">
        {props.options.map((o) => (
          <button
            key={o.id}
            role="radio"
            aria-checked={o.id === props.layer}
            className={`layer-row ${o.id === props.layer ? 'on' : ''} ${o.available ? '' : 'unavailable'}`}
            onClick={() => { if (o.available) props.onPick(o.id); }}
            aria-disabled={!o.available}
            aria-label={`${o.label} map layer. ${o.detail}`}
          >
            <span className="layer-text">
              <span style={T.body3m}>{o.label}</span>
              <span style={{ ...T.body3, color: o.available ? 'var(--ink-secondary)' : 'var(--ink-tertiary)' }}>
                {o.detail}
              </span>
            </span>
            <span aria-hidden="true" className={`radio ${o.id === props.layer ? 'on' : ''}`} />
          </button>
        ))}
      </div>

      <div className="section-head" style={{ ...T.sub3, color: 'var(--ink-tertiary)', padding: `${DP.P1}px ${DP.P2}px 0` }}>
        Basemap
      </div>
      <div className="layer-list" role="radiogroup" aria-label="Basemap style">
        {basemaps.map((b) => (
          <button
            key={b.id}
            role="radio"
            aria-checked={b.id === props.basemapMode}
            className={`layer-row ${b.id === props.basemapMode ? 'on' : ''}`}
            onClick={() => props.onPickBasemap(b.id)}
            aria-label={`${b.label} basemap. ${b.detail}`}
          >
            <span className="layer-text">
              <span style={T.body3m}>{b.label}</span>
              <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>{b.detail}</span>
            </span>
            <span aria-hidden="true" className={`radio ${b.id === props.basemapMode ? 'on' : ''}`} />
          </button>
        ))}
      </div>
    </div>
  );
}
