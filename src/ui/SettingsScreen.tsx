import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import type { OsmDataset } from '../osm/engine.worker';
import { PROVIDERS } from '../nav/providers';
import {
  describeProvenance, ANY_ONLINE, ANY_ONLINE_LABEL,
  type EngineSelection,
} from '../nav/engines';
import { summariseTrace, type GuidanceTraceEntry } from '../nav/guidance';
import {
  startSimulator, stopSimulator, simulatorInstalled, currentSimulator, simulatorAllowed,
  onSimulatorChange, simulatorState, progressFraction,
} from '../nav/simulate';
import type { SimulatorState } from '../nav/simulator';
import { formatDistance, type LatLng } from '../geo';
import { type as T, DP, ICON, type ThemeMode } from '../theme';
import type { Fix } from '../nav/location';
import { validateEndpoint, type SearchSettings, type StoredAvoidances } from '../settings';
import { ONLINE_SEARCH_PROVIDERS } from '../nav/searchProviders';
import { IconBack, IconChevronRight } from '../icons';
import { radioGroupKey } from './focus';
import type { EnginesRouteProvenance } from './EnginesScreen';

const PackServiceSettings = lazy(() => import('../regions/PackServiceSettings'));

const TTS_CACHE_URLS = [
  './tts/kokoro/config.json',
  './tts/kokoro/tokenizer.json',
  './tts/kokoro/tokenizer_config.json',
  './tts/kokoro/onnx/model_quantized.onnx',
  './tts/kokoro/voices/af_heart.bin',
  './tts/kokoro/voices/af_bella.bin',
  './tts/kokoro/voices/af_nicole.bin',
  './tts/kokoro/voices/am_michael.bin',
  './tts/kokoro/voices/am_fenrir.bin',
  './tts/kokoro/voices/bf_emma.bin',
  './tts/ort/ort-wasm-simd-threaded.asyncify.mjs',
  './tts/ort/ort-wasm-simd-threaded.asyncify.wasm',
] as const;

export default function SettingsScreen(props: {
  selection: EngineSelection; setSelection: (s: EngineSelection) => void;
  online: boolean;
  dataset: OsmDataset | null;
  regionCount: number;
  apiKey: string; setApiKey: (v: string) => void;
  endpoint: string; setEndpoint: (v: string) => void;
  units: 'metric' | 'imperial'; setUnits: (u: 'metric' | 'imperial') => void;
  themeMode: ThemeMode; setThemeMode: (m: ThemeMode) => void;
  bluetoothSco: boolean; setBluetoothSco: (on: boolean) => void;
  avoidances: StoredAvoidances; setAvoidances: (a: StoredAvoidances) => void;
  searchSettings: SearchSettings; setSearchSettings: (s: SearchSettings) => void;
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
  useEffect(() => { simRouteRef.current = simRoute; }, [simRoute]);
  const simFrac = simRoute && simState ? progressFraction(simState, simRoute) : 0;
  const simEmitted = simState?.emitted ?? 0;
  const simActive = simState?.active ?? [];
  const serving = props.provenance
    ? describeProvenance(props.provenance.used, props.provenance.fellBack)
    : null;

  const canCacheTts =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    !Capacitor.isNativePlatform();
  const [ttsCaching, setTtsCaching] = useState(false);
  const [ttsCacheStatus, setTtsCacheStatus] = useState<string | null>(null);
  const [showSearchKey, setShowSearchKey] = useState(false);
  const [searchEpTouched, setSearchEpTouched] = useState(false);
  const activeSearchMeta =
    ONLINE_SEARCH_PROVIDERS.find((p) => p.id === props.searchSettings.provider) ??
    ONLINE_SEARCH_PROVIDERS[0];
  const searchEndpointProblem =
    props.searchSettings.provider === 'custom' ? validateEndpoint(props.searchSettings.endpoint) : null;

  useEffect(() => {
    if (!canCacheTts) return;
    const sw = navigator.serviceWorker;
    const onMsg = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; cached?: number; failed?: number; total?: number } | null;
      if (!data || data.type !== 'CACHE_TTS_DONE') return;
      setTtsCaching(false);
      const cached = data.cached ?? 0;
      const failed = data.failed ?? 0;
      const total = data.total ?? TTS_CACHE_URLS.length;
      setTtsCacheStatus(
        failed > 0
          ? `Cached ${cached}/${total} voice files (${failed} failed).`
          : `Cached ${cached}/${total} voice files for offline use.`,
      );
    };
    sw.addEventListener('message', onMsg);
    return () => sw.removeEventListener('message', onMsg);
  }, [canCacheTts]);

  const handleCacheVoice = () => {
    if (!canCacheTts) return;
    void (async () => {
      const ctrl =
        navigator.serviceWorker.controller ??
        (await navigator.serviceWorker.ready.catch(() => null))?.active ??
        null;
      if (!ctrl) {
        setTtsCacheStatus('Service worker is not active yet — reload once and try again.');
        return;
      }
      setTtsCaching(true);
      setTtsCacheStatus('Caching offline voice assets…');
      ctrl.postMessage({ type: 'CACHE_TTS', urls: [...TTS_CACHE_URLS] });
    })();
  };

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
            <span style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1 }}>
              {serving
                ? `Last route answered by ${serving}`
                : 'No route requested yet — choose an engine'}
            </span>
            <span style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
              {props.selection.allowFallback
                ? 'May substitute another engine if this one cannot route'
                : 'Fails rather than substituting'}
            </span>
          </span>
          <span className="result-tail">
            <IconChevronRight size={ICON.secondary} color="var(--ink-tertiary)" />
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

        {simulatorAllowed() && (<>
        <div className="section-head" style={T.body3m}>Drive simulator (debug)</div>
        <div className="hint-card">
          <div style={T.body3m}>
            Replaces the GPS with a car driving a chosen route, so a turn instruction can be
            checked without going there. Off by default.
          </div>
          {simRoute === null ? (
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P2 }}>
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
              <div data-testid="sim-app-fix" style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
                {simReceivedFix
                  ? `App received ${props.simAppFix!.pos[1].toFixed(4)}, `
                    + `${props.simAppFix!.pos[0].toFixed(4)} at `
                    + `${Math.round(props.simAppFix!.speed * 3.6)} km/h`
                  : 'App has received no position yet'}
              </div>
              <div data-testid="sim-state" style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P2 }}>
                {`${simEmitted} fixes · ${Math.round(simFrac * 100)}% along · `}
                {`${simActive.length} active fault${simActive.length === 1 ? '' : 's'}`}
              </div>
            </>
          )}
        </div>

        </>)}
        {props.guidanceTrace && (
          <div className="hint-card" style={{ marginTop: DP.P2 }}>
            <div style={T.body3m}>
              {props.guidanceTrace.length > 0
                ? `Guidance trace — ${summariseTrace(props.guidanceTrace)}`
                : 'Guidance trace — this route is too short to read turns from'}
            </div>
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P1 }}>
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
                  <span style={{ color: e.kind ? 'var(--ink-primary)' : 'var(--ink-tertiary)', minWidth: 116 }}>
                    {e.kind ?? '— no step —'}
                  </span>
                  <span style={{ color: 'var(--ink-secondary)', minWidth: 68 }}>
                    {`${e.turn > 0 ? '+' : ''}${e.turn.toFixed(1)}°`}
                  </span>
                  <span style={{ color: 'var(--ink-tertiary)', flex: 1 }}>
                    {e.reason ?? `index ${e.index} · ${formatDistance(e.legMetres, props.units)}`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="section-head" style={T.body3m}>Online search</div>
        <div className="hint-card">
          <div className="choice-row" role="radiogroup" aria-label="Online search provider" onKeyDown={(e) => { radioGroupKey(e, e.currentTarget); }}>
            {ONLINE_SEARCH_PROVIDERS.map((p) => {
              const on = props.searchSettings.provider === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`choice ${on ? 'on' : ''}`}
                  onClick={() => props.setSearchSettings({ ...props.searchSettings, provider: p.id })}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
          <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginTop: DP.P2 }}>
            {activeSearchMeta.description}
          </div>
          {activeSearchMeta.needsEndpoint && (
            <div className="field" style={{ marginTop: DP.P3 }}>
              <label htmlFor="search-endpoint-input" style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>
                Search endpoint URL
              </label>
              <div className="field-row">
                <input
                  id="search-endpoint-input"
                  value={props.searchSettings.endpoint}
                  onChange={(e) => props.setSearchSettings({ ...props.searchSettings, endpoint: e.target.value })}
                  onBlur={() => setSearchEpTouched(true)}
                  placeholder="https://photon.example.com/api"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  inputMode="url"
                  aria-label="Custom online search endpoint URL"
                  aria-invalid={searchEpTouched && searchEndpointProblem ? true : undefined}
                />
              </div>
              {searchEpTouched && searchEndpointProblem && (
                <div role="status" style={{ ...T.sub3, color: 'var(--semantic-err, #F28B82)', marginTop: DP.P1 }}>
                  {searchEndpointProblem}
                </div>
              )}
            </div>
          )}
          {activeSearchMeta.needsKey && (
            <div className="field" style={{ marginTop: DP.P3 }}>
              <label htmlFor="search-api-key-input" style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>
                {props.searchSettings.provider === 'mapbox'
                  ? 'Mapbox access token'
                  : props.searchSettings.provider === 'here'
                    ? 'HERE API key'
                    : 'API key (optional for custom)'}
              </label>
              <div className="field-row">
                <input
                  id="search-api-key-input"
                  type={showSearchKey ? 'text' : 'password'}
                  value={props.searchSettings.apiKey}
                  onChange={(e) => props.setSearchSettings({ ...props.searchSettings, apiKey: e.target.value })}
                  placeholder={props.searchSettings.provider === 'mapbox' ? 'pk.…' : 'API key…'}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-label="Online search API key"
                />
                <button
                  type="button"
                  className="pill-btn ghost"
                  onClick={() => setShowSearchKey((s) => !s)}
                  aria-pressed={showSearchKey}
                >
                  {showSearchKey ? 'Hide' : 'Show'}
                </button>
                <button
                  type="button"
                  className="pill-btn ghost"
                  onClick={() => props.setSearchSettings({ ...props.searchSettings, apiKey: '' })}
                  disabled={!props.searchSettings.apiKey}
                >
                  Remove
                </button>
              </div>
              <span style={{ ...T.sub3, color: props.searchSettings.apiKey ? 'var(--semantic-ok, #7FD3A0)' : 'var(--ink-tertiary)' }}>
                Stored on this device only and sent solely to the chosen search provider.
              </span>
            </div>
          )}
        </div>

        <div className="section-head" style={T.body3m}>Theme</div>
        <div className="seg" role="radiogroup" aria-label="Theme" onKeyDown={(e) => { radioGroupKey(e, e.currentTarget); }}>
          {([
            ['night', 'Night'],
            ['day', 'Day'],
            ['auto', 'Auto'],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={props.themeMode === mode}
              className={props.themeMode === mode ? 'on' : ''}
              onClick={() => props.setThemeMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="section-head" style={T.body3m}>Voice & audio</div>
        <div className="hint-card">
          <div className="choice-row" role="group" aria-label="Audio routing">
            <button
              type="button"
              className={`choice ${props.bluetoothSco ? 'on' : ''}`}
              aria-pressed={props.bluetoothSco}
              onClick={() => props.setBluetoothSco(!props.bluetoothSco)}
            >
              Bluetooth HFP/SCO audio
            </button>
          </div>
          <div style={{ ...T.sub3, color: 'var(--ink-secondary, #DED2BE)', marginTop: DP.P2 }}>
            Routes voice prompts over hands-free Bluetooth SCO when connected to a car head unit.
          </div>
          {canCacheTts && (
            <div style={{ marginTop: DP.P3, display: 'flex', flexDirection: 'column', gap: DP.P1, alignItems: 'flex-start' }}>
              <button
                type="button"
                className="pill-btn"
                disabled={ttsCaching}
                onClick={handleCacheVoice}
              >
                {ttsCaching ? 'Caching voice…' : 'Cache voice for offline'}
              </button>
              {ttsCacheStatus && (
                <div role="status" style={{ ...T.sub3, color: 'var(--ink-secondary, #DED2BE)' }}>
                  {ttsCacheStatus}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="section-head" style={T.body3m}>Units</div>
        <div className="seg">
          <button className={props.units === 'metric' ? 'on' : ''} onClick={() => props.setUnits('metric')}>Metric</button>
          <button className={props.units === 'imperial' ? 'on' : ''} onClick={() => props.setUnits('imperial')}>Imperial</button>
        </div>

        <div className="section-head" style={T.body3m}>Offline map</div>
        <div className="hint-card">
          <div style={T.body3m}>
            {props.dataset ? `${props.dataset.counts.ways.toLocaleString()} ways, ${(props.dataset.gazCount ?? props.dataset.gaz.length).toLocaleString()} places indexed` : 'No map loaded'}
          </div>
          <div style={{ ...T.sub3, color: 'var(--ink-secondary)', margin: `${DP.P1}px 0 ${DP.P3}px` }}>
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
