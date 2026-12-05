/**
 * Pack server configuration: the validated add/edit form, the manager list,
 * and the picker used where a build has to choose a server.
 *
 * ## Why this is its own module
 *
 * Three screens need "which pack servers exist": Settings (manage them),
 * Create a pack (choose one to build on, and add one from scratch), and
 * Import a pack (choose whose builds to browse). The setup wizard the first
 * run needs — address proven reachable *before* an API key is asked for, then
 * the key proven valid before anything is saved — is the same wizard wherever
 * it appears, and a second copy of it would be the copy that rots.
 *
 * ## The validation order is the point
 *
 * Health first, key second: a user should never paste an API key into an
 * address that is not a pack server. Each step validates what it collected and
 * says what it found (the key's name back from `/v1/me`, the host from
 * `/healthz`) so a wrong value is visible as the wrong thing, not as a generic
 * failure.
 */

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  packServerId, type PackServer,
} from '../settings';
import { PackService, checkHealth, isInsecureTransport, packServerUrl, type MeInfo } from './service';
import { hostOf } from './packservers';
import { describeError } from '../errors';
import { DP, ICON } from '../theme';
import { IconCheck } from '../icons';

/**
 * Add or edit one pack server, validating as it goes.
 *
 * `initial` present means "editing": when the address and key are untouched
 * the Save button is enabled without revalidation, because renaming a server
 * must not demand a network round-trip to prove what was already proven.
 */
export function PackServerForm(props: {
  initial?: PackServer;
  onSaved: (server: PackServer) => void;
  /** Omitted where there is nothing to cancel *to* (a first server, no list behind it). */
  onCancel?: () => void;
}) {
  const [url, setUrl] = useState(props.initial?.url ?? '');
  const [apiKey, setApiKey] = useState(props.initial?.apiKey ?? '');
  const [name, setName] = useState(props.initial?.name ?? '');
  /** 'address' asks for and proves the URL; 'key' collects and proves the key. */
  const [step, setStep] = useState<'address' | 'key'>('address');
  const [busy, setBusy] = useState<'health' | 'key' | null>(null);
  const [health, setHealth] = useState<{ ok: boolean; msg: string } | null>(null);
  const [keyCheck, setKeyCheck] = useState<{ ok: boolean; msg: string } | null>(null);
  const [me, setMe] = useState<MeInfo | null>(null);
  const controller = useRef<AbortController | null>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => controller.current?.abort(), []);
  // Focus the field the step is asking for: the wizard is a short sequence and
  // a tap-to-focus hunt through two screens is friction with no information in
  // it. The heading keeps screen-reader arrival focus on the screen itself;
  // this only moves caret focus once a step is entered.
  useEffect(() => {
    (step === 'address' ? addressRef.current : keyRef.current)?.focus();
  }, [step]);

  const trimmedUrl = url.trim();
  const trimmedKey = apiKey.trim();
  // Editing without touching the credentials is already proven by the server
  // having accepted them; only changed values need re-checking.
  const untouched = !!props.initial && trimmedUrl === props.initial.url && trimmedKey === props.initial.apiKey;
  // Any edit to the address invalidates both proofs downwind of it.
  const onUrlEdit = (next: string) => {
    setUrl(next);
    setHealth(null);
    setKeyCheck(null);
    setMe(null);
  };

  let insecure = false;
  let urlProblem: string | null = null;
  try { insecure = isInsecureTransport(packServerUrl(trimmedUrl)); } catch (e) { if (trimmedUrl) urlProblem = describeError(e); }

  const checkConnection = async () => {
    const ctrl = new AbortController(); controller.current = ctrl;
    setBusy('health'); setHealth(null);
    try {
      const report = await checkHealth(trimmedUrl, { signal: ctrl.signal });
      setHealth({ ok: true, msg: `Connected — ${report.host} is a pack server.` });
      setStep('key');
    } catch (e) {
      setHealth({ ok: false, msg: ctrl.signal.aborted ? 'Cancelled.' : describeError(e) });
    } finally { setBusy(null); controller.current = null; }
  };
  const validateKey = async () => {
    const ctrl = new AbortController(); controller.current = ctrl;
    setBusy('key'); setKeyCheck(null); setMe(null);
    try {
      const info = await new PackService({ url: trimmedUrl, apiKey: trimmedKey }).me(ctrl.signal);
      setMe(info);
      setKeyCheck({ ok: true, msg: info.keyName ? `Accepted — key “${info.keyName}”.` : 'Accepted.' });
    } catch (e) {
      setKeyCheck({ ok: false, msg: ctrl.signal.aborted ? 'Cancelled.' : describeError(e) });
    } finally { setBusy(null); controller.current = null; }
  };

  const ready = untouched || (keyCheck?.ok === true && !!me);
  const save = () => {
    props.onSaved({
      id: props.initial?.id ?? packServerId(),
      name: name.trim() || me?.keyName || hostOf(trimmedUrl),
      url: trimmedUrl,
      apiKey: trimmedKey,
    });
  };

  return (
    <section className="hint-card" aria-label={props.initial ? 'Edit pack server' : 'Add a pack server'}>
      <h2>{props.initial ? `Edit ${props.initial.name}` : 'Connect a pack server'}</h2>
      {/* The two-step shape of the wizard, visible up front: what is being
          asked for now and what comes next. Same strip language as the import
          pipeline; aria-hidden because the steps are the headings below. */}
      <div className="import-steps" aria-hidden="true" style={{ margin: `0 0 ${DP.P3}px` }}>
        {(['address', 'key'] as const).map((s, i) => {
          const state = step === s ? 'active' : (s === 'address' ? 'done' : 'pending');
          return (
            <Fragment key={s}>
              {i > 0 && <div className={`import-connector ${step === 'key' ? 'on' : ''}`} />}
              <div className={`import-step ${state}`}>
                <span className="import-dot">{state === 'done' ? <IconCheck size={ICON.tertiary} /> : i + 1}</span>
                <span className="import-label">{s === 'address' ? 'Server address' : 'API key'}</span>
              </div>
            </Fragment>
          );
        })}
      </div>
      {step === 'address' ? (
        <>
          <p>The address is checked first — no API key is sent until it answers like a pack server.</p>
          <label className="field">Server address
            <input
              ref={addressRef}
              type="url" value={url} placeholder="https://packs.example.org"
              onChange={(e) => onUrlEdit(e.target.value)}
              autoCapitalize="none" autoComplete="off" spellCheck={false}
            />
          </label>
          {urlProblem && <p role="status">{urlProblem}</p>}
          {insecure && <p role="status" style={{ color: '#F0B45A' }}>Plain HTTP — the API key will be sent unencrypted. Use this only on a network you trust.</p>}
          {health && <p role={health.ok ? 'status' : 'alert'}>{health.msg}</p>}
          <div className="region-actions">
            <button
              className="pill-btn"
              disabled={busy !== null || !trimmedUrl || !!urlProblem}
              onClick={() => void checkConnection()}
            >{busy === 'health' ? 'Checking…' : 'Check connection'}</button>
            {props.onCancel && <button className="text-btn" onClick={props.onCancel}>Cancel</button>}
          </div>
        </>
      ) : (
        <>
          <p>{health?.ok ? health.msg : `Connected — ${hostOf(trimmedUrl)}.`} Now paste the API key for this server.</p>
          {insecure && <p role="status" style={{ color: '#F0B45A' }}>Plain HTTP — the API key will be sent unencrypted. Use this only on a network you trust.</p>}
          <label className="field">API key
            <input
              ref={keyRef}
              type="password" value={apiKey}
              onChange={(e) => { setApiKey(e.target.value); setKeyCheck(null); setMe(null); }}
              autoComplete="off" spellCheck={false}
            />
          </label>
          <label className="field">Name (optional)
            <input
              value={name} maxLength={60} placeholder={hostOf(trimmedUrl)}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off" spellCheck={false}
            />
          </label>
          {keyCheck && <p role={keyCheck.ok ? 'status' : 'alert'}>{keyCheck.msg}</p>}
          {me?.maxUploadBytes != null && (
            <p role="status">Upload limit {Math.round(me.maxUploadBytes / 1048576)} MB · {me.concurrentUploads ?? '?'} at a time · {me.uploadsPerHour ?? '?'} per hour.</p>
          )}
          <div className="region-actions">
            {/* Emphasis follows the next real step: Validate is primary until
                the key is proven, Save takes over once it is. */}
            <button
              className={`pill-btn ${keyCheck?.ok === true ? 'ghost' : ''}`}
              disabled={busy !== null || !trimmedKey || keyCheck?.ok === true}
              onClick={() => void validateKey()}
            >{busy === 'key' ? 'Validating…' : keyCheck?.ok === true ? 'Key validated' : 'Validate key'}</button>
            <button className={`pill-btn ${ready ? '' : 'ghost'}`} disabled={!ready} onClick={save}>
              {props.initial ? 'Save changes' : 'Save server'}
            </button>
            <button className="text-btn" disabled={busy !== null} onClick={() => setStep('address')}>Change address</button>
            {!props.initial && props.onCancel && <button className="text-btn" onClick={props.onCancel}>Cancel</button>}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * The manager list: every configured server with its state and what you can do
 * about it — pick it as default, edit it in place, re-check it, remove it.
 *
 * Editing is inline (`PackServerForm` replaces the row) rather than a dialog:
 * the same form the first run saw, in the same place, with the same two
 * validation steps.
 */
export function PackServerList(props: {
  servers: PackServer[];
  activeId: string | null;
  onChange: (servers: PackServer[], activeId: string | null) => void;
  /** Context copy rendered under the heading, where a screen has something to say. */
  intro?: ReactNode;
}) {
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, { ok: boolean; msg: string }>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const upsert = (server: PackServer) => {
    const exists = props.servers.some((s) => s.id === server.id);
    const next = exists ? props.servers.map((s) => (s.id === server.id ? server : s)) : [...props.servers, server];
    props.onChange(next, exists ? props.activeId : server.id);
    setEditing(null);
  };
  const recheck = async (server: PackServer) => {
    const ctrl = new AbortController(); controller.current = ctrl;
    setBusyId(server.id);
    setChecks((c) => ({ ...c, [server.id]: { ok: false, msg: 'Checking…' } }));
    try {
      const info = await new PackService({ url: server.url, apiKey: server.apiKey }).me(ctrl.signal);
      setChecks((c) => ({ ...c, [server.id]: { ok: true, msg: info.keyName ? `Key “${info.keyName}” accepted.` : 'Accepted.' } }));
    } catch (e) {
      setChecks((c) => ({ ...c, [server.id]: { ok: false, msg: ctrl.signal.aborted ? 'Cancelled.' : describeError(e) } }));
    } finally { setBusyId(null); controller.current = null; }
  };

  if (editing) {
    const initial = editing === 'new' ? undefined : props.servers.find((s) => s.id === editing);
    return <PackServerForm initial={initial} onSaved={upsert} onCancel={() => setEditing(null)} />;
  }
  return (
    <section className="hint-card" aria-label="Pack servers">
      <h2>Pack servers</h2>
      {props.intro}
      {!props.servers.length && <p>No pack server yet. Add one to build and import packs.</p>}
      {props.servers.map((s) => (
        <div key={s.id} style={{ margin: '12px 0' }}>
          <div className="field-row">
            <span className="truncate" style={{ flex: 1, alignSelf: 'center' }}>
              {s.name}
              {s.id === props.activeId && <span className="chip ok" style={{ marginLeft: 8 }}>Default</span>}
            </span>
          </div>
          <div style={{ color: 'var(--ink-secondary, #DED2BE)' }}>{hostOf(s.url)}</div>
          {isInsecureSafe(s) && <p role="status" style={{ color: '#F0B45A' }}>Plain HTTP — the API key is sent unencrypted.</p>}
          {checks[s.id] && <p role={checks[s.id].ok ? 'status' : 'alert'}>{checks[s.id].msg}</p>}
          <div className="region-actions">
            {s.id !== props.activeId && (
              <button className="text-btn" onClick={() => props.onChange(props.servers, s.id)}>Use by default</button>
            )}
            <button className="text-btn" onClick={() => setEditing(s.id)}>Edit</button>
            <button className="text-btn" disabled={busyId === s.id} onClick={() => void recheck(s)}>{busyId === s.id ? 'Checking…' : 'Check'}</button>
            {confirmRemove === s.id ? (
              <>
                <button className="pill-btn danger" onClick={() => { props.onChange(props.servers.filter((x) => x.id !== s.id), props.activeId === s.id ? null : props.activeId); setConfirmRemove(null); }}>Remove {s.name}</button>
                <button className="text-btn" onClick={() => setConfirmRemove(null)}>Keep</button>
              </>
            ) : (
              <button className="text-btn" onClick={() => setConfirmRemove(s.id)}>Remove</button>
            )}
          </div>
        </div>
      ))}
      <div className="region-actions">
        <button className="pill-btn" onClick={() => setEditing('new')}>Add a pack server</button>
      </div>
    </section>
  );
}

/** `isInsecureTransport` needs a parsed URL; a stored-but-bad URL just is not flagged here. */
function isInsecureSafe(s: PackServer): boolean {
  try { return isInsecureTransport(packServerUrl(s.url)); } catch { return false; }
}

/**
 * Choose which server a build or browse talks to — one chip per server, the
 * active one filled. "Default" is just the preselection: picking here is the
 * last-used choice and the picker opens there next time.
 */
export function PackServerPicker(props: {
  servers: PackServer[];
  activeId: string | null;
  onPick: (id: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="chip-row" role="radiogroup" aria-label="Pack server">
      {props.servers.map((s) => (
        <button
          key={s.id}
          className={`chip ${s.id === props.activeId ? 'ok' : ''}`}
          role="radio"
          aria-checked={s.id === props.activeId}
          disabled={props.disabled}
          onClick={() => props.onPick(s.id)}
        >{s.name}</button>
      ))}
    </div>
  );
}
