import React, { useEffect } from 'react';
import { formatDistance, formatDuration, type LatLng } from '../geo';
import type { Costing, Route } from '../nav/valhalla';
import type { PlaceSlot, SavedPlace } from '../settings';
import { type as T, ICON } from '../theme';
import { IconBack, IconGoto, IconHome } from '../icons';
import { focusQuietly } from './focus';

export default function PreviewCard(props: {
  route: Route | null;
  allRoutes: Route[];
  selectedAlt: number;
  onSelectAlt: (i: number) => void;
  travelMode: Costing;
  onChangeMode: (mode: Costing) => void;
  originLabel: string;
  waypoints: { pos: LatLng; label: string }[];
  onSwapEnds: () => void;
  onAddStop: () => void;
  onRemoveStop: (idx: number) => void;
  destination: { label: string } | null;
  units: 'metric' | 'imperial';
  routing: boolean;
  transitAvailable?: boolean;
  /** False when no Valhalla-capable engine (hosted or pack) is in the plan — the offline graph drives only. */
  walkBikeAvailable?: boolean;
  error: string | null;
  degraded?: string | null;
  places?: Partial<Record<PlaceSlot, SavedPlace>>;
  onSetPlace?: (slot: PlaceSlot) => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
  onGo: () => void;
  onBack: () => void;
  onProvider: () => void;
}) {
  useEffect(() => {
    const el = props.headingRef && typeof props.headingRef === 'object'
      ? props.headingRef.current
      : null;
    focusQuietly(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { route, allRoutes, selectedAlt, travelMode, waypoints, units, routing, error, degraded } = props;
  const transitUnavailable = props.transitAvailable === false;
  const walkBikeUnavailable = props.walkBikeAvailable === false;
  const modes: { id: Costing; label: string }[] = [
    { id: 'auto', label: 'Drive' },
    { id: 'pedestrian', label: 'Walk' },
    { id: 'bicycle', label: 'Bike' },
    { id: 'multimodal', label: 'Transit' },
  ];
  return (
    <div
      className="preview-root"
      role="dialog"
      aria-modal="true"
      aria-label="Route preview"
      aria-busy={routing}
    >
      <h1 ref={props.headingRef} tabIndex={-1} className="visually-hidden">Route preview</h1>
      <button className="floating-back" onClick={props.onBack} aria-label="Back">
        <IconBack size={ICON.primary} />
      </button>

      <div className="preview-card">
        <div className="preview-endpoints">
          <div className="preview-from-to">
            <span style={{ ...T.sub3, color: 'var(--ink-tertiary)' }}>From {props.originLabel}</span>
            <div className="preview-dest" style={T.body1m}>{props.destination?.label ?? 'Destination'}</div>
          </div>
          {props.destination && (
            <button type="button" className="pill-btn ghost" onClick={props.onSwapEnds} aria-label="Swap origin and destination">
              ⇅ Swap
            </button>
          )}
        </div>

        <div className="preview-modes" role="group" aria-label="Travel mode">
          {modes.map((m) => {
            const disabledTransit = m.id === 'multimodal' && transitUnavailable && travelMode !== 'multimodal';
            const disabledWalkBike = (m.id === 'pedestrian' || m.id === 'bicycle') && walkBikeUnavailable && travelMode !== m.id;
            const disabled = disabledTransit || disabledWalkBike;
            return (
              <button
                key={m.id}
                type="button"
                className={`mode-pill ${travelMode === m.id ? 'on' : ''}`}
                aria-pressed={travelMode === m.id}
                aria-disabled={disabled || undefined}
                aria-label={disabledTransit
                  ? 'Transit — unavailable offline, requires online routing'
                  : disabledWalkBike
                    ? `${m.label} — needs a Valhalla engine (hosted or an installed pack); the offline map graph drives only`
                    : undefined}
                onClick={() => {
                  if (disabled) return;
                  props.onChangeMode(m.id);
                }}
              >
                {m.label}
              </button>
            );
          })}
          <button type="button" className="mode-pill" onClick={props.onAddStop}>
            + Add stop
          </button>
        </div>
        {transitUnavailable && (
          <div style={{ ...T.sub3, color: 'var(--ink-tertiary)', marginTop: 4 }} role="note">
            Transit routing requires an online connection — offline map packs do not include transit schedules.
          </div>
        )}
        {walkBikeUnavailable && (
          <div style={{ ...T.sub3, color: 'var(--ink-tertiary)', marginTop: 4 }} role="note">
            Walking and cycling need a Valhalla engine — the offline map graph routes cars only. Install a routing pack or go online.
          </div>
        )}

        {waypoints.length > 0 && (
          <div className="preview-stops">
            {waypoints.map((w, i) => (
              <span key={`${w.label}-${i}`} className="stop-chip">
                <span>{w.label}</span>
                <button
                  type="button"
                  className="stop-chip-rm"
                  aria-label={`Remove stop ${w.label}`}
                  onClick={() => props.onRemoveStop(i)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {routing && (
          <div
            className="bar"
            role="progressbar"
            aria-label="Calculating route"
            aria-busy="true"
          >
            <div className="fill anim" />
          </div>
        )}
        {error && <div className="error-card" role="alert">{error}</div>}
        {!error && degraded && (
          <div className="error-card warn" role="status">
            <span className="warn-dot" aria-hidden="true" />
            <span>{degraded}</span>
          </div>
        )}

        {route && !routing && (
          <>
            {allRoutes.length > 1 && (
              <div className="preview-alts" role="group" aria-label="Route alternatives">
                {allRoutes.map((alt, i) => (
                  <button
                    key={i}
                    type="button"
                    className={`mode-pill ${selectedAlt === i ? 'on' : ''}`}
                    aria-pressed={selectedAlt === i}
                    onClick={() => props.onSelectAlt(i)}
                  >
                    Route {i + 1} · {formatDuration(alt.summary.time)}
                  </button>
                ))}
              </div>
            )}
            <div className="preview-rows" role="status">
              <PreviewRow label="Time" value={formatDuration(route.summary.time)} icon={<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>} />
              <PreviewRow label="Distance" value={formatDistance(route.summary.length, units)} />
              <PreviewRow
                label="Engine"
                value={
                  route.engine === 'valhalla'
                    ? 'Valhalla'
                    : route.engine === 'valhalla-local'
                      ? 'Valhalla (offline)'
                      : 'Offline .osm'
                }
              />
            </div>
            {props.onSetPlace && (
              <div className="save-places">
                {!props.places?.home && (
                  <button className="text-btn" onClick={() => props.onSetPlace?.('home')}>
                    <IconHome size={ICON.secondary} />
                    Set as Home
                  </button>
                )}
                {!props.places?.work && (
                  <button className="text-btn" onClick={() => props.onSetPlace?.('work')}>
                    <IconGoto size={ICON.secondary} />
                    Set as Work
                  </button>
                )}
              </div>
            )}
            <div className="preview-actions">
              <button className="secondary-btn" onClick={props.onProvider}>Options</button>
              <button className="primary-btn" onClick={props.onGo}>Start</button>
            </div>
          </>
        )}
        {!route && !routing && !error && <div style={T.body3}>Choose a destination.</div>}
      </div>
    </div>
  );
}

function PreviewRow({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return (
    <div className="preview-row">
      {icon ? <span className="preview-row-icon">{icon}</span> : null}
      <span style={{ ...T.body3, color: 'var(--ink-secondary)' }}>{label}</span>
      <span style={T.body3m}>{value}</span>
    </div>
  );
}
