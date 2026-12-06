import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type { OsmDataset } from '../osm/engine.worker';
import { PROVIDERS } from '../nav/providers';
import {
  describeProvenance, ANY_ONLINE, ANY_ONLINE_LABEL,
  type EngineSelection,
} from '../nav/engines';
import { summariseTrace, type GuidanceTraceEntry } from '../nav/guidance';
import {
  startSimulator, stopSimulator, simulatorInstalled, currentSimulator,
  onSimulatorChange, simulatorState, progressFraction,
} from '../nav/simulate';
import type { SimulatorState } from '../nav/simulator';
import { formatDistance, type LatLng } from '../geo';
import { ink, type as T, DP, ICON } from '../theme';
import type { Fix } from '../nav/location';
import type { StoredAvoidances } from '../settings';
import { IconBack, IconChevronRight } from '../icons';
import type { EnginesRouteProvenance } from './EnginesScreen';

const PackServiceSettings = lazy(() => import('../regions/PackServiceSettings'));

export default function SettingsScreen(props: {
  selection: EngineSelection; setSelection: (s: EngineSelection) => void;
  online: boolean;
  dataset: OsmDataset | null;
  regionCount: number;
  apiKey: string; setApiKey: (v: string) => void;
  endpoint: string; setEndpoint: (v: string) => void;
  units: 'metric' | 'imperial'; setUnits: (u: 'metric' | 'imperial') => void;
  avoidances: StoredAvoidances; setAvoidances: (a: StoredAvoidances) => void;
  provenance: EnginesRouteProvenance | null;
  storageNotice?: string | null;
  onBack: () => void; onImport: () => void; onRegions: () => void;
  onEngines: () => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
  simAppFix?: Fix | null;
  guidanceTrace?: GuidanceTraceEntry[];
  simRoute?: LatLng[] | null;
}) {
  const [, setSimTick] = useState(0);
  const [simState, setSimState] = useState<SimulatorState | null>(simulatorState());
  useEffect(() => onSimulatorChange((s) => { setSimState(s); setSimTick((n) => n + 1); }), []);
  const simRunning = simulatorInstalled();
  const simMountedAt = useRef(Date.now());
  const [, forceSimRender] = useState(0);
  useEffect(() => {
    if (!simRunning) return;
    const id = setInterval(() => forceSimRender((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [simRunning]);
  const simReceivedFix = !!props.simAppFix && props.simAppFix.ts >= simMountedAt.current;
  const simRoute = (props.simRoute ?? []).length >= 2 ? props.simRoute! : null;
  const simRouteRef = useRef(simRoute);
  simRouteRef.current = simRoute;
  const simFrac = simRoute && simState ? progressFraction(simState, simRoute) : 0;
  const simEmitted = simState?.emitted ?? 0;
  const simActive = simState?.active ?? [];
  const serving = props.provenance
    ? describeProvenance(props.provenance.used, props.provenance.fellBack)
    : null;

  useEffect(() => {
    const el = props.headingRef && typeof props.headingRef === 'object'
      ? props.headingRef.current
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
        <button className="icon-btn" onClick={props.onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={props.headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Settings</h1>
      </div>

      <div className="settings-body">
        {props.storageNotice && (
          <div className="hint-card warn" role="status">{props.storageNotice}</div>
        )}
        <div className="section-head" style={T.body3m}>Routing</div>
        <button className="hint-card settings-row" onClick={props.onEngines} style={{ textAlign: 'left', width: '100%' }}>
          <span className="settings-row-text">
            <span style={T.body3m}>
              {props.selection.preferred === ANY_ONLINE
                ? ANY_ONLINE_LABEL
                : PROVIDERS.find((p) => p.id === props.selection.preferred)?.label ?? 'Engine'}
            </span>
            <span style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {serving
                ? `Last route answered by ${serving}`
                : 'No route requested yet — choose an engine'}
            </span>
            <span style={{ ...T.sub3, color: ink.secondary }}>
              {props.selection.allowFallback
                ? 'May substitute another engine if this one cannot route'
                : 'Fails rather than substituting'}
            </span>
          </span>
          <span className="result-tail">
            <IconChevronRight size={ICON.secondary} color={ink.tertiary} />
          </span>
        </button>

        <div className="choice-row" style={{ marginTop: DP.P2 }} role="group" aria-label="Route avoidances">
          {([
            ['avoidTolls', 'Avoid tolls'],
            ['avoidHighways', 'Avoid highways'],
            ['avoidFerries', 'Avoid ferries'],
          ] as const).map(([key, label]) => {
            const on = props.avoidances[key];
            return (
              <button
                key={key}
                type="button"
                className={`choice ${on ? 'on' : ''}`}
                aria-pressed={on}
                onClick={() => props.setAvoidances({ ...props.avoidances, [key]: !on })}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div className="section-head" style={T.body3m}>Drive simulator (debug)</div>
        <div className="hint-card">
          <div style={T.body3m}>
            Replaces the GPS with a car driving a chosen route, so a turn instruction can be
            checked without going there. Off by default.
          </div>
          {simRoute === null ? (
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P2 }}>
              No route to drive yet — plan one, or preview a route, then come back.
            </div>
          ) : (
            <>
              <div className="seg" style={{ marginTop: DP.P2 }}>
                <button
                  className={simRunning ? 'on' : ''}
                  data-testid="sim-toggle"
                  onClick={() => {
                    if (simRunning) { stopSimulator(); return; }
                    startSimulator({ route: simRoute, speed: 13, jitter: 2, seed: 1 },
                      () => simRouteRef.current ?? []);
                  }}
                >
                  {simRunning ? 'Driving' : 'Start'}
                </button>
              </div>
              {simRunning && (
                <div data-testid="sim-panel" style={{ marginTop: DP.P2 }}>
                  <label style={{ ...T.sub3, display: 'block' }}>
                    {`Position along the route: ${Math.round(simFrac * 100)}%`}
                    <input
                      type="range" min={0} max={1000} value={Math.round(simFrac * 1000)}
                      data-testid="sim-scrub"
                      onChange={(e) => currentSimulator()?.scrubTo(Number(e.target.value) / 1000)}
                      style={{ width: '100%' }}
                    />
                  </label>
                  <div style={{ display: 'flex', gap: DP.P1, flexWrap: 'wrap', marginTop: DP.P2 }}>
                    <button className="pill-btn" data-testid="sim-offroute"
                      onClick={() => currentSimulator()?.fault({ kind: 'off-route', metres: 120 })}>
                      Wrong exit
                    </button>
                    <button className="pill-btn" data-testid="sim-freeze"
                      onClick={() => currentSimulator()?.fault({ kind: 'freeze', ms: 15_000 })}>
                      Lose the fix
                    </button>
                    <button className="pill-btn" data-testid="sim-stop"
                      onClick={() => currentSimulator()?.fault({ kind: 'stop', ms: 10_000 })}>
                      Stop at a light
                    </button>
                    <button className="pill-btn" data-testid="sim-teleport"
                      onClick={() => currentSimulator()?.fault({
                        kind: 'teleport',
                        to: [simRoute[0]![0] + 0.5, simRoute[0]![1] + 0.5],
                      })}>
                      Wrong side of town
                    </button>
                  </div>
                </div>
              )}
              <div data-testid="sim-app-fix" style={{ ...T.sub3, color: ink.secondary }}>
                {simReceivedFix
                  ? `App received ${props.simAppFix!.pos[1].toFixed(4)}, `
                    + `${props.simAppFix!.pos[0].toFixed(4)} at `
                    + `${Math.round(props.simAppFix!.speed * 3.6)} km/h`
                  : 'App has received no position yet'}
              </div>
              <div data-testid="sim-state" style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P2 }}>
                {`${simEmitted} fixes · ${Math.round(simFrac * 100)}% along · `}
                {`${simActive.length} active fault${simActive.length === 1 ? '' : 's'}`}
              </div>
            </>
          )}
        </div>

        {props.guidanceTrace && (
          <div className="hint-card" style={{ marginTop: DP.P2 }}>
            <div style={T.body3m}>
              {props.guidanceTrace.length > 0
                ? `Guidance trace — ${summariseTrace(props.guidanceTrace)}`
                : 'Guidance trace — this route is too short to read turns from'}
            </div>
            <div style={{ ...T.sub3, color: ink.secondary, marginTop: DP.P1 }}>
              {props.guidanceTrace.length > 0
                ? 'Every window the inference looked at, in route order. A window with no '
                  + 'step is one it considered and rejected.'
                : 'The inference samples every eighth point and needs eight either side, so '
                  + 'a route with fewer than 17 points has no window at all. That is a '
                  + 'different thing from looking and finding nothing, and the Steps screen '
                  + 'tells the two apart.'}
            </div>
            <div data-testid="guidance-trace" style={{ ...T.sub3, marginTop: DP.P2, maxHeight: 220, overflowY: 'auto' }}>
              {props.guidanceTrace.map((e) => (
                <div key={e.index} style={{ display: 'flex', gap: DP.P2, paddingBottom: 2 }}>
                  <span style={{ color: e.kind ? ink.primary : ink.tertiary, minWidth: 116 }}>
                    {e.kind ?? '— no step —'}
                  </span>
                  <span style={{ color: ink.secondary, minWidth: 68 }}>
                    {`${e.turn > 0 ? '+' : ''}${e.turn.toFixed(1)}°`}
                  </span>
                  <span style={{ color: ink.tertiary, flex: 1 }}>
                    {e.reason ?? `index ${e.index} · ${formatDistance(e.legMetres, props.units)}`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="section-head" style={T.body3m}>Units</div>
        <div className="seg">
          <button className={props.units === 'metric' ? 'on' : ''} onClick={() => props.setUnits('metric')}>Metric</button>
          <button className={props.units === 'imperial' ? 'on' : ''} onClick={() => props.setUnits('imperial')}>Imperial</button>
        </div>

        <div className="section-head" style={T.body3m}>Offline map</div>
        <div className="hint-card">
          <div style={T.body3m}>
            {props.dataset ? `${props.dataset.counts.ways.toLocaleString()} ways, ${props.dataset.gaz.length.toLocaleString()} places indexed` : 'No map loaded'}
          </div>
          <div style={{ ...T.sub3, color: ink.secondary, margin: `${DP.P1}px 0 ${DP.P3}px` }}>
            {props.dataset
              ? `Bounds ${props.dataset.bbox.map((v) => v.toFixed(3)).join(', ')}`
              : 'Import a .osm extract to enable offline routing and search.'}
          </div>
          <div className="region-actions">
            <button className="text-btn" onClick={props.onImport}>Import .osm or pack</button>
            <button className="pill-btn" onClick={props.onRegions}>
              Regions ({props.regionCount})
            </button>
          </div>
        </div>
        <Suspense fallback={null}><PackServiceSettings /></Suspense>
      </div>
    </div>
  );
}
