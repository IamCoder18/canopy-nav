import React, { useEffect, useState } from 'react';
import type { ProviderId, EngineAttempt } from '../nav/providers';
import {
  engineStatuses, probeEngine, describeProvenance,
  describeAttempt, hasManeuvers, ANY_ONLINE,
  type EngineSelection, type EngineId, type EngineProbe,
} from '../nav/engines';
import { validateEndpoint } from '../settings';
import { radioGroupKey } from './focus';
import { type as T, DP, ICON } from '../theme';
import { IconBack, IconTraffic, IconFile } from '../icons';

export interface EnginesRouteProvenance {
  used: ProviderId;
  fellBack: boolean;
  attempts: EngineAttempt[];
  totalMs: number;
  when: number;
}

export default function EnginesScreen(props: {
  selection: EngineSelection;
  setSelection: (s: EngineSelection) => void;
  online: boolean;
  hasMap: boolean;
  hasPacks: boolean;
  apiKey: string; setApiKey: (v: string) => void;
  endpoint: string; setEndpoint: (v: string) => void;
  provenance: EnginesRouteProvenance | null;
  storageNotice?: string | null;
  headingRef?: React.Ref<HTMLHeadingElement>;
  onBack: () => void;
}) {
  const statuses = engineStatuses(
    { endpoint: props.endpoint, apiKey: props.apiKey },
    props.hasMap,
    props.hasPacks,
  );
  const [probes, setProbes] = useState<Record<string, EngineProbe>>({});
  const [probing, setProbing] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [endpointTouched, setEndpointTouched] = useState(false);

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

  const test = async (id: EngineId) => {
    setProbing(id);
    try {
      const r = await probeEngine(id, { endpoint: props.endpoint, apiKey: props.apiKey }, props.hasMap, props.hasPacks);
      setProbes((p) => ({ ...p, [id]: r }));
    } finally {
      setProbing(null);
    }
  };

  const chosen = props.selection.preferred;
  const servedNow = props.provenance?.used;
  const chosenStatus = statuses.find((s) => s.id === chosen) ?? statuses[0];
  const readyNow = chosenStatus.ready;
  const summaryLine = !readyNow
    ? `${chosenStatus.reason} — ${
        props.selection.allowFallback
          ? 'another engine will answer instead.'
          : 'routing will fail until that is fixed.'
      }`
    : props.selection.allowFallback
      ? 'If it cannot answer, another engine is tried in order, and the route is labelled with whichever one actually served it.'
      : 'If it cannot answer, the request fails — no other engine will be substituted.';
  const endpointProblem =
    chosen === 'valhalla-custom' || chosen === ANY_ONLINE ? validateEndpoint(props.endpoint) : null;

  return (
    <div className="search-root">
      <div className="top-app-bar">
        <button className="icon-btn" onClick={props.onBack} aria-label="Back"><IconBack size={ICON.primary} /></button>
        <h1 ref={props.headingRef} tabIndex={-1} className="screen-title" style={{ ...T.body1m, marginLeft: DP.P2 }}>Engines</h1>
      </div>

      <div className="settings-body">
        <div className="engine-summary" role="status">
          <span className="engine-summary-dot" aria-hidden="true"
            style={{ background: readyNow ? 'var(--semantic-ok, #7FD3A0)' : 'var(--semantic-danger, #F2B8B5)' }} />
          <div>
            <div style={T.body3m}>
              {readyNow ? 'Routing with ' : 'Preferred: '}
              {chosenStatus.label}
              {!readyNow ? '' : props.selection.allowFallback ? '' : ' only'}
            </div>
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
              {summaryLine}
            </div>
          </div>
        </div>

        {props.storageNotice && (
          <div className="hint-card warn" role="status" style={{ marginTop: DP.P2 }}>
            {props.storageNotice}
          </div>
        )}

        <div className="section-head" style={T.body3m}>Route with</div>
        <div role="radiogroup" aria-label="Route with" onKeyDown={(e) => { radioGroupKey(e, e.currentTarget); }}>
        {statuses.map((s) => (
          <button
            key={s.id}
            role="radio"
            className={`provider-row ${chosen === s.id ? 'selected' : ''}`}
            aria-disabled={!s.ready && !s.fixable}
            aria-checked={chosen === s.id}
            onClick={() => {
              if (!s.ready && !s.fixable) return;
              props.setSelection({ ...props.selection, preferred: s.id });
            }}
          >
            <span className={`result-icon ${s.ready ? 'ok' : ''}`}>
              {s.online ? <IconTraffic size={ICON.secondary} /> : <IconFile size={ICON.secondary} />}
            </span>
            <span className="result-text">
              <span style={T.body3m}>{s.label}</span>
              <span style={{ ...T.sub3, color: s.ready ? 'var(--semantic-ok, #7FD3A0)' : 'var(--semantic-danger, #F2B8B5)' }}>
                {s.ready ? `Ready — ${s.subtitle}` : `Unavailable — ${s.reason}`}
              </span>
              {servedNow === s.id && props.provenance && (
                <span style={{ ...T.sub3, color: 'var(--accent-text, var(--accent))' }}>served the current route</span>
              )}
            </span>
            <span className={`radio ${chosen === s.id ? 'on' : ''}`} />
          </button>
        ))}
        </div>

        <div className="section-head" style={T.body3m}>If it cannot route</div>
        <div className="seg" role="radiogroup" aria-label="If it cannot route" onKeyDown={(e) => { radioGroupKey(e, e.currentTarget); }}>
          <button
            role="radio"
            aria-checked={props.selection.allowFallback}
            className={props.selection.allowFallback ? 'on' : ''}
            onClick={() => props.setSelection({ ...props.selection, allowFallback: true })}
          >
            Use another engine
          </button>
          <button
            role="radio"
            aria-checked={!props.selection.allowFallback}
            className={!props.selection.allowFallback ? 'on' : ''}
            onClick={() => props.setSelection({ ...props.selection, allowFallback: false })}
          >
            Fail instead
          </button>
        </div>
        <div className="hint-card" style={{ marginTop: DP.P2 }}>
          <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
            {props.selection.allowFallback
              ? 'Engines are tried in order and the first one that can route wins. The route is labelled with whichever engine actually answered.'
              : 'Only the engine above may answer. If it cannot route, the request fails instead of quietly using another one.'}
          </div>
        </div>

        {(chosen === 'valhalla-simplerouting' || chosen === ANY_ONLINE) && (
          <div className="field">
            <label htmlFor="api-key-input" style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>API key (Simplerouting.io)</label>
            <div className="field-row">
              <input
                id="api-key-input"
                type={showKey ? 'text' : 'password'}
                value={props.apiKey}
                onChange={(e) => props.setApiKey(e.target.value)}
                placeholder="sk-…"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                aria-label="API key for Simplerouting.io"
              />
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => setShowKey((s) => !s)}
                aria-pressed={showKey}
                aria-label={showKey ? 'Hide the API key' : 'Show the API key'}
              >
                {showKey ? 'Hide' : 'Show'}
              </button>
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => props.setApiKey('')}
                disabled={!props.apiKey}
                aria-label="Remove the saved API key"
              >
                Remove
              </button>
            </div>
            <span style={{ ...T.sub3, color: props.apiKey ? 'var(--semantic-ok, #7FD3A0)' : 'var(--ink-tertiary)' }}>
              {props.apiKey
                ? 'Saved on this device. It is sent to Simplerouting.io and nowhere else.'
                : 'Stored on this device only. It is sent to Simplerouting.io and nowhere else.'}
            </span>
          </div>
        )}
        {(chosen === 'valhalla-custom' || chosen === ANY_ONLINE) && (
          <div className="field">
            <label htmlFor="endpoint-input" style={{ ...T.sub2, color: 'var(--ink-secondary)' }}>Custom endpoint</label>
            <div className="field-row">
              <input
                id="endpoint-input"
                value={props.endpoint}
                onChange={(e) => props.setEndpoint(e.target.value)}
                onBlur={() => setEndpointTouched(true)}
                placeholder="http://192.168.1.10:8002"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                inputMode="url"
                aria-label="Custom Valhalla endpoint URL"
                aria-invalid={endpointTouched && endpointProblem ? true : undefined}
                aria-describedby={endpointTouched && endpointProblem ? 'endpoint-error' : undefined}
              />
              <button
                type="button"
                className="pill-btn ghost"
                onClick={() => props.setEndpoint('')}
                disabled={!props.endpoint}
                aria-label="Remove the custom endpoint"
              >
                Remove
              </button>
            </div>
            {endpointTouched && endpointProblem && (
              <span id="endpoint-error" role="alert" style={{ ...T.sub3, color: 'var(--semantic-danger, #F2B8B5)' }}>
                {endpointProblem}
              </span>
            )}
            {endpointTouched && !endpointProblem && props.endpoint && (
              <span style={{ ...T.sub3, color: 'var(--semantic-ok, #7FD3A0)' }}>
                Saved on this device.
              </span>
            )}
          </div>
        )}

        <div className="section-head" style={T.body3m}>Last route request</div>
        {props.provenance ? (
          <div className="hint-card">
            <div style={T.body3m}>
              Answered by {describeProvenance(props.provenance.used, props.provenance.fellBack)}
            </div>
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)', marginBottom: DP.P2 }}>
              {props.provenance.totalMs} ms total ·{' '}
              {hasManeuvers(props.provenance.used)
                ? 'turn-by-turn available'
                : 'no turn-by-turn from this engine'}
            </div>
            {props.provenance.attempts.map((a, attemptIdx) => (
              <div key={`${a.engine}-${attemptIdx}`} style={{ ...T.sub3, color: 'var(--ink-secondary)', marginBottom: DP.P1 / 2 }}>
                <span
                  style={{
                    color: a.outcome === 'served'
                      ? 'var(--semantic-ok, #7FD3A0)'
                      : a.outcome === 'not-tried'
                        ? 'var(--ink-secondary)'
                        : a.outcome === 'skipped'
                          ? 'var(--ink-secondary)'
                          : 'var(--semantic-danger, #F2B8B5)',
                  }}
                >
                  {describeAttempt(a)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="hint-card">
            <div style={{ ...T.sub3, color: 'var(--ink-secondary)' }}>
              No route requested yet, so no engine has proven itself.
            </div>
          </div>
        )}

        <div className="section-head" style={T.body3m}>Test engines</div>
        {statuses.map((s) => {
          const probe = probes[s.id];
          return (
            <div key={s.id} className="test-row">
              <span className="test-name" style={T.body3}>{s.label}</span>
              <span
                className="test-result"
                role="status"
                style={{
                  ...T.sub3,
                  color: !probe ? 'var(--ink-tertiary)' : probe.ok ? 'var(--semantic-ok, #7FD3A0)' : 'var(--semantic-danger, #F2B8B5)',
                }}
              >
                {!probe
                  ? 'Not tested yet'
                  : `${probe.detail}${probe.ms != null ? ` — ${probe.ms} ms` : ''}`}
              </span>
              <button
                className="pill-btn"
                onClick={() => test(s.id)}
                disabled={probing === s.id}
                aria-label={`Test ${s.label}`}
                aria-busy={probing === s.id}
              >
                {probing === s.id ? 'Testing…' : 'Test'}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
