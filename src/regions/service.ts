import { validateManifest, diskGate, type BundleManifest } from './bundle';
import type { BundleRecord } from './bundlestore';
import type { PackServiceSettings } from '../settings';
export interface BuildStatus {
  id: string; state: 'queued' | 'running' | 'done' | 'failed';
  stages: { name: string; state: string; ms: number }[];
  progress: Record<string, number>;
  error?: { code: string; message: string; detail: string };
}
/**
 * Validate a pack server address, without any credentials.
 *
 * The setup wizard must be able to check the address *before* asking for an API
 * key — health first, key second — so URL validation is shared rather than
 * living inside `serviceAddress`, which also demands a key.
 */
export function packServerUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error('Provide a pack server address, for example https://packs.example.org'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Pack server address must be an HTTP(S) URL without credentials, query or fragment');
  // Self-hosted pack servers may sit on plain HTTP (a LAN box, or a host whose
  // TLS is terminated elsewhere), and this app accepts that by explicit choice.
  // `isInsecureTransport` lets the UI say so out loud rather than pretending a
  // clear-text link is private.
  url.pathname = url.pathname.replace(/\/$/, ''); return url;
}

export function serviceAddress(settings: PackServiceSettings): URL {
  const url = packServerUrl(settings.url);
  if (!settings.apiKey.trim()) throw new Error('Provide the pack server API key');
  return url;
}

/**
 * Whether this address sends the API key over clear text.
 *
 * Loopback is exempt: it never leaves the device. Everything else on `http:`
 * crosses the network unencrypted, so the settings screen warns about it.
 */
export function isInsecureTransport(url: URL): boolean {
  return url.protocol === 'http:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname);
}
function address(base: URL, path: string): string { return `${base.href.replace(/\/$/,'')}${path}`; }

/**
 * The result of a pack server health check.
 *
 * Only the host is echoed back — enough for "Connected to packs.example.org"
 * without the check needing to know anything about the server's shape.
 */
export interface HealthReport { host: string; }

/**
 * Ask a pack server whether it is one, before any credentials exist.
 *
 * `GET /healthz` is the server's public liveness route (`{"ok":true}`), which
 * makes it the right first step of the setup wizard: the address can be proven
 * to reach a pack server before the user is asked to paste an API key into it.
 * No key is sent here, and none is needed — an address that answers anything
 * else is named for what it did instead.
 */
export async function checkHealth(
  input: string,
  options: { fetcher?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HealthReport> {
  const url = packServerUrl(input);
  const host = url.host;
  const timeoutMs = options.timeoutMs ?? 10_000;
  // Hand-rolled rather than `AbortSignal.timeout`/`AbortSignal.any`: those do
  // not both exist in every WebView this app ships to, and a health check that
  // cannot be cancelled is exactly what the wizard's Back button needs.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
  const onAbort = () => ctrl.abort(options.signal?.reason);
  if (options.signal?.aborted) { clearTimeout(timer); throw options.signal.reason ?? new DOMException('Cancelled', 'AbortError'); }
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await (options.fetcher ?? fetch)(address(url, '/healthz'), {
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctrl.signal,
    });
    if (!response.ok) {
      throw new Error(`That address answered (HTTP ${response.status}) but not like a pack server. Check the address.`);
    }
    const body = await response.json().catch(() => null);
    if ((body as { ok?: unknown } | null)?.ok !== true) {
      throw new Error('That address answered but not like a pack server. Check the address.');
    }
    return { host };
  } catch (e) {
    // The caller's abort is reported as the caller's, never as a failure to
    // reach the server — Back and Cancel must not read as network errors.
    if (options.signal?.aborted) throw options.signal.reason ?? e;
    // `fetch` reports "could not connect" as TypeError and a dead server as a
    // timeout; both are worded for the address the user typed.
    if ((e as Error).name === 'TypeError') throw new Error(`Could not reach the pack server at ${host}. Check the address and this device's connection.`);
    if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') throw new Error(`The pack server at ${host} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Check the address and this device's connection.`);
    throw e;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** What `GET /v1/me` says about the key and what the server will accept. */
export interface MeInfo {
  keyId: string;
  keyName: string;
  /** `null` when the server did not say; the default cap note applies. */
  maxUploadBytes: number | null;
  concurrentUploads: number | null;
  uploadsPerHour: number | null;
}

/** One build as `GET /v1/builds` lists it: the status record plus its inputs and age. */
export interface BuildSummary extends BuildStatus {
  /** What was uploaded into the build. */
  inputs: { filename: string; bytes: number }[];
  /** Seconds since the build was submitted, or `null` when the server is unsure. */
  ageSecs: number | null;
  /** Optional ISO-8601 build creation timestamp (e.g. from catalog metadata). */
  created?: string;
  /** Optional region name associated with the build. */
  region?: string;
}

/** One entry in an optional JSON pack catalog. */
export interface CatalogBuild {
  id: string;
  region?: string;
  created: string;
  url?: string;
  bytes?: number;
  inputs: { filename: string; bytes: number }[];
}

/**
 * Fetch an optional JSON pack catalog from `url`, returning `[]` when the
 * server responds with 404.
 */
export async function listCatalog(url: string, signal?: AbortSignal): Promise<CatalogBuild[]> {
  const parsed = packServerUrl(url);
  const res = await fetch(parsed.href, {
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Catalog request failed (HTTP ${res.status})`);
  const body = (await res.json()) as unknown;
  const rawList = Array.isArray(body)
    ? body
    : body && typeof body === 'object'
      ? Array.isArray((body as { builds?: unknown }).builds)
        ? (body as { builds: unknown[] }).builds
        : Array.isArray((body as { packs?: unknown }).packs)
          ? (body as { packs: unknown[] }).packs
          : Array.isArray((body as { catalog?: unknown }).catalog)
            ? (body as { catalog: unknown[] }).catalog
            : []
      : [];

  const out: CatalogBuild[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(r.id) ? r.id : '';
    if (!id) continue;
    const created =
      typeof r.created === 'string' && Number.isFinite(Date.parse(r.created))
        ? r.created
        : typeof r.created === 'number' && Number.isFinite(r.created)
          ? new Date(r.created).toISOString()
          : '';
    if (!created) continue;
    const region =
      typeof r.region === 'string'
        ? r.region
        : r.region && typeof r.region === 'object' && typeof (r.region as { name?: unknown }).name === 'string'
          ? (r.region as { name: string }).name
          : typeof r.name === 'string'
            ? r.name
            : undefined;
    const inputs = Array.isArray(r.inputs)
      ? r.inputs
          .map((i) => {
            const input = i as { filename?: unknown; bytes?: unknown };
            return {
              filename: typeof input.filename === 'string' ? input.filename : '',
              bytes: typeof input.bytes === 'number' && Number.isFinite(input.bytes) ? input.bytes : 0,
            };
          })
          .filter((i) => i.filename.length > 0)
      : [];
    out.push({
      id,
      ...(region ? { region } : {}),
      created,
      ...(typeof r.url === 'string' && r.url.trim() ? { url: r.url.trim() } : {}),
      ...(typeof r.bytes === 'number' && Number.isFinite(r.bytes) && r.bytes >= 0 ? { bytes: r.bytes } : {}),
      inputs,
    });
  }
  return out;
}

/** True when `build` has a `created` timestamp newer than an installed bundle with matching inputs or region. */
export function isBuildUpdateAvailable(
  build: {
    id: string;
    created?: string;
    region?: string;
    inputs?: readonly { filename: string }[];
    state?: string;
  },
  installed: readonly BundleRecord[],
): boolean {
  if (build.state && build.state !== 'done') return false;
  if (!build.created) return false;
  const buildMs = Date.parse(build.created);
  if (!Number.isFinite(buildMs)) return false;

  const buildInputs = (build.inputs ?? [])
    .map((i) => i.filename.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
  const rawBuildRegion = (build.region ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const buildRegion = /^bld_/i.test(rawBuildRegion) ? '' : rawBuildRegion;
  if (!buildInputs && !buildRegion) return false;

  for (const rec of installed) {
    if (rec.manifest.build.id === build.id) continue;
    const recMs = Date.parse(rec.manifest.build.created);
    if (!Number.isFinite(recMs) || buildMs <= recMs) continue;

    const recInputs = rec.manifest.inputs
      .map((i) => i.filename.trim().toLowerCase())
      .filter(Boolean)
      .sort()
      .join(',');
    const rawRecRegion = rec.manifest.region.name.trim().toLowerCase().replace(/\s+/g, ' ');
    const recRegion = /^bld_/i.test(rawRecRegion) ? '' : rawRecRegion;

    if (buildRegion && buildInputs) {
      if (buildRegion === recRegion && buildInputs === recInputs) return true;
    } else if (buildInputs) {
      if (buildInputs === recInputs) return true;
    } else if (buildRegion) {
      if (buildRegion === recRegion) return true;
    }
  }
  return false;
}

/**
 * Download progress: `received` bytes against `total`.
 *
 * `total` is the manifest's artifact bytes — an *estimate* of the compressed
 * bundle's size, because the bundle stream carries no Content-Length. The UI
 * says "about" where it shows a percentage from this; nothing pretends the
 * estimate is a measurement.
 */
export interface DownloadProgress {
  received: number;
  total: number | null;
  fraction: number | null;
}

/** Rolling-window speed/ETA for a transfer, from raw progress samples. */
export interface RateEstimate {
  bytesPerSecond: number | null;
  etaSeconds: number | null;
}

/**
 * Speed and ETA from `{at: ms, bytes}` samples, oldest first.
 *
 * The speed is taken over the trailing 8 seconds rather than the whole
 * transfer: a phone's radio ramps up, and an average from the first kilobyte
 * makes a gigabyte look like an hour. Two samples less than half a second
 * apart say nothing, so the result is `null` rather than a number made up from
 * rounding noise — the UI hides the line instead of showing "0 B/s".
 */
export function rateAndEta(samples: readonly { at: number; bytes: number }[], total: number | null): RateEstimate {
  const last = samples[samples.length - 1];
  if (!last) return { bytesPerSecond: null, etaSeconds: null };
  const window = samples.filter((s) => s.at >= last.at - 8000);
  const first = window[0];
  const spanMs = last.at - first.at;
  const bytesPerSecond = spanMs >= 500 && last.bytes > first.bytes ? (last.bytes - first.bytes) / (spanMs / 1000) : null;
  const etaSeconds = bytesPerSecond !== null && total !== null
    ? Math.max(0, (total - last.bytes) / bytesPerSecond)
    : null;
  return { bytesPerSecond, etaSeconds };
}

/** Bytes the *default* server configuration accepts (`PACKSERVER_MAX_UPLOAD_MB`). */
const DEFAULT_UPLOAD_CAP = 2048 * 1024 * 1024;

export interface UploadProgress {
  /** Bytes handed to the network so far. */
  sent: number;
  /** Total bytes, or `null` when the platform does not report one. */
  total: number | null;
  /** `sent / total`, or `null` when the total is unknown or zero. */
  fraction: number | null;
}
export interface SubmitOptions { region?: string; signal?: AbortSignal; onProgress?: (p: UploadProgress) => void; }

/**
 * The filename rules `server/src/api.rs` enforces *after* the bytes have arrived,
 * checked here first so a phone does not push a gigabyte at a server that will
 * refuse its name. Kept literal rather than regex-collapsed so each rule can be
 * matched to its counterpart in the Rust handler.
 */
export function validateUploads(files: File[]): File[] {
  if (!files.length) throw new Error('Choose one or more .osm.pbf files');
  if (files.length > 128) throw new Error('The pack server takes at most 128 extracts per build. Split these across several builds.');
  const seen = new Set<string>();
  for (const f of files) {
    if (!f.name.endsWith('.osm.pbf')) throw new Error(`“${f.name}” is not a .osm.pbf extract. Convert it first — osmium cat region.osm -o region.osm.pbf — and choose the converted file.`);
    // Mirrors the Rust handler's `filename.contains(['/', '\\', '\0', '\n', '\r', '\''])`
    // plus its length and leading-dot rules, character by character.
    const unsafe = f.name.startsWith('.') || f.name.length > 180 || ['/', '\\', '\0', '\n', '\r', "'"].some((c) => f.name.includes(c));
    if (unsafe) throw new Error(`“${f.name}” is not a filename the pack server accepts. Rename it to a plain name ending in .osm.pbf.`);
    if (seen.has(f.name)) throw new Error(`Two of the chosen files are both called “${f.name}”. Each input needs its own name.`);
    seen.add(f.name);
  }
  return files;
}

/**
 * An advisory, not a refusal: the cap is the *server's* configuration and only
 * the server knows it. Oversize bodies are refused from the Content-Length
 * before a byte is accepted, so the worst case is a fast failure — but the user
 * should hear about the limit before leaving on a multi-gigabyte send.
 */
export function uploadSizeNote(files: File[]): string | null {
  const total = files.reduce((n, f) => n + (Number.isFinite(f.size) ? f.size : 0), 0);
  if (total <= DEFAULT_UPLOAD_CAP) return null;
  return `These files total ${Math.round(total / 1048576)} MB. The pack server's default upload limit is 2 GB (PACKSERVER_MAX_UPLOAD_MB) — crop large extracts with osmium extract, or the upload will be refused.`;
}

/**
 * The service's `{error:{code,message,detail}}` contract as something a driver
 * can act on, with the server's own words kept alongside rather than replaced
 * (the same policy as the routing engine's error translation). Never includes
 * request headers or credentials.
 */
export function explainFailure(status: number, body: unknown, retryAfter?: string | null): string {
  const e = (body as { error?: { code?: string; message?: string; detail?: string } } | null | undefined)?.error;
  const code = typeof e?.code === 'string' ? e.code : '';
  const raw = [typeof e?.message === 'string' ? e.message : '', typeof e?.detail === 'string' ? e.detail : ''].filter(Boolean).join(' — ');
  const minutes = Number(retryAfter) / 60;
  const retry = Number.isFinite(minutes) && minutes >= 1 ? ` Try again in about ${Math.round(minutes)} minutes.` : ' Try again later.';
  let action = '';
  if (status === 401 || code === 'unauthorized') action = 'The pack server rejected the API key. Check the key configured for this server.';
  else if (status === 413 || code === 'too_large') action = 'The upload is larger than the pack server accepts. Crop the extract — osmium extract -b <west,south,east,north> in.osm.pbf -o area.osm.pbf — or raise PACKSERVER_MAX_UPLOAD_MB on the server.';
  else if (code === 'input_not_pbf') action = 'The pack server refused the input: every file must be a real .osm.pbf extract.';
  else if (code === 'input_unsorted') action = 'The pack server could not sort this extract. Sort it first — osmium sort in.osm.pbf -o sorted.osm.pbf — and upload again.';
  else if (status === 429 || code === 'rate_limited') action = `The pack server is limiting uploads for this key (2 at a time, 10 per hour by default).${retry}`;
  else if (code === 'not_ready') action = 'That build is not finished yet.';
  return action ? (raw ? `${action} The server said: ${raw}` : action) : (raw || `Pack service returned HTTP ${status}`);
}

/** An AbortSignal that fires on the caller's abort or after `ms`, whichever is first. */
function timeoutSignal(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const ctrl = new AbortController();
  let didTimeout = false;
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal?.aborted) ctrl.abort(signal.reason);
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    didTimeout = true;
    ctrl.abort(new DOMException('Timed out', 'TimeoutError'));
  }, ms);
  return {
    signal: ctrl.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class PackService {
  private base: URL;
  // The XHR factory is injectable because `upload()` is XHR-only (see below) and
  // a unit test must be able to drive it without a network.
  constructor(private settings: PackServiceSettings, private fetcher: typeof fetch = fetch, private xhr: () => XMLHttpRequest = () => new XMLHttpRequest()) { this.base = serviceAddress(settings); }
  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.fetcher(address(this.base,path), { ...init, headers: { ...init.headers, 'X-API-Key': this.settings.apiKey.trim() }, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) {
      const e = await response.json().catch(() => null);
      // Never interpolate request headers or credentials into errors/logs.
      throw new Error(explainFailure(response.status, e, response.headers.get('Retry-After')));
    } return response;
  }
  async submit(files: File[], options: SubmitOptions = {}): Promise<{ id: string }> {
    const body = new FormData();
    for (const file of validateUploads(files)) body.append('file', file, file.name);
    const region = options.region?.trim();
    if (region) body.append('region', region);
    return this.upload(body, options);
  }
  /**
   * POST the multipart build request.
   *
   * This is `XMLHttpRequest`, not `fetch`, for one reason: it is the only way a
   * WebView reports *upload* progress, and a province extract is a multi-minute,
   * multi-hundred-megabyte send from a phone. What `fetch` was buying here —
   * `redirect: 'error'`, the no-credentials/no-referrer policy — is
   * re-established explicitly below.
   */
  private upload(body: FormData, options: SubmitOptions): Promise<{ id: string }> {
    return new Promise((resolve, reject) => {
      const xhr = this.xhr();
      const onAbort = () => xhr.abort();
      let settled = false;
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        finish();
      };
      if (options.signal?.aborted) { settle(() => reject(options.signal?.reason ?? new DOMException('The upload was cancelled.', 'AbortError'))); return; }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      xhr.open('POST', address(this.base, '/v1/builds'));
      // Key only to the configured origin, exactly as `request()` sends it.
      xhr.setRequestHeader('X-API-Key', this.settings.apiKey.trim());
      xhr.upload.onprogress = (e) => options.onProgress?.({ sent: e.loaded, total: e.lengthComputable ? e.total : null, fraction: e.lengthComputable && e.total > 0 ? e.loaded / e.total : null });
      xhr.onload = () => settle(() => {
        // XHR follows redirects silently, so `redirect: 'error'` is enforced by
        // hand: a response that did not come from the configured origin is
        // refused before its body is trusted.
        if (xhr.responseURL && new URL(xhr.responseURL).origin !== this.base.origin) { reject(new Error('The pack server redirected the upload; the response is refused.')); return; }
        let payload: unknown = null;
        try { payload = JSON.parse(xhr.responseText); } catch { /* the status check says it plainly */ }
        if (xhr.status < 200 || xhr.status >= 300) { reject(new Error(explainFailure(xhr.status, payload, xhr.getResponseHeader('Retry-After')))); return; }
        const raw = (payload as { id?: unknown } | null)?.id;
        if (typeof raw !== 'string') { reject(new Error('The pack server did not return a build id')); return; }
        try { resolve({ id: this.id(raw) }); } catch (e) { reject(e); }
      });
      xhr.onerror = () => settle(() => reject(new Error(`Could not reach the pack server at ${this.base.host}. Check the address and this device's connection.`)));
      xhr.onabort = () => settle(() => reject(options.signal?.reason ?? new DOMException('The upload was cancelled.', 'AbortError')));
      xhr.send(body);
    });
  }
  private id(id: string): string { if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid build id'); return id; }
  /**
   * `GET /v1/me` — who this key is and what the server accepts.
   *
   * The wizard's second step: the key is proven against the *configured*
   * address before anything is uploaded, and the name it answers with is shown
   * back so a wrong key is visible as "someone else's key" rather than as a
   * failure three minutes into an upload.
   */
  async me(signal?: AbortSignal): Promise<MeInfo> {
    const body = (await (await this.request('/v1/me', { signal })).json()) as {
      key?: { id?: unknown; name?: unknown };
      limits?: { maxUploadBytes?: unknown; concurrentUploads?: unknown; uploadsPerHour?: unknown };
    } | null;
    const keyId = typeof body?.key?.id === 'string' ? body.key.id : '';
    if (!keyId) throw new Error('The pack server did not identify the API key.');
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      keyId,
      keyName: typeof body?.key?.name === 'string' ? body.key.name : '',
      maxUploadBytes: num(body?.limits?.maxUploadBytes),
      concurrentUploads: num(body?.limits?.concurrentUploads),
      uploadsPerHour: num(body?.limits?.uploadsPerHour),
    };
  }
  /**
   * `GET /v1/builds` — this key's builds, newest first.
   *
   * The browse list behind "import from your pack server": a build made from
   * another device (or curl) can be found here and installed without anyone
   * copying a build id by hand. Servers hold builds in memory until their TTL,
   * so a short list is not an error and the UI says as much.
   */
  async listBuilds(signal?: AbortSignal): Promise<BuildSummary[]> {
    const body = (await (await this.request('/v1/builds', { signal })).json()) as { builds?: unknown[] } | null;
    const builds = Array.isArray(body?.builds) ? body.builds : [];
    return builds.map((raw): BuildSummary => {
      const b = raw as Partial<BuildStatus> & {
        ageSecs?: unknown;
        inputs?: unknown;
        created?: unknown;
        region?: unknown;
      };
      const id = typeof b.id === 'string' ? b.id : '';
      this.id(id);
      const inputs = Array.isArray(b.inputs) ? b.inputs.map((i) => {
        const input = i as { filename?: unknown; bytes?: unknown };
        return { filename: typeof input.filename === 'string' ? input.filename : '', bytes: typeof input.bytes === 'number' ? input.bytes : 0 };
      }) : [];
      return {
        id,
        state: (['queued', 'running', 'done', 'failed'] as const).includes(b.state as never) ? b.state as BuildStatus['state'] : 'failed',
        stages: Array.isArray(b.stages) ? b.stages : [],
        progress: (b.progress && typeof b.progress === 'object' ? b.progress : {}) as Record<string, number>,
        inputs,
        error: b.error,
        ageSecs: typeof b.ageSecs === 'number' && Number.isFinite(b.ageSecs) ? b.ageSecs : null,
        ...(typeof b.created === 'string' ? { created: b.created } : {}),
        ...(typeof b.region === 'string' ? { region: b.region } : {}),
      };
    });
  }
  async status(id: string, signal?: AbortSignal): Promise<BuildStatus> { return (await this.request(`/v1/builds/${this.id(id)}`,{signal})).json(); }
  async poll(id: string, options: { signal?: AbortSignal; onProgress?: (s: BuildStatus) => void; timeoutMs?: number } = {}): Promise<BuildStatus> {
    let delay = 500; const deadline = Date.now() + (options.timeoutMs ?? 3 * 3600_000);
    let stallStrikes = 0;
    for (;;) {
      options.signal?.throwIfAborted();
      // Per-request deadline via a composed signal: a single hung status
      // request must not wedge the whole poll behind the overall deadline.
      const req = timeoutSignal(options.signal, 30_000);
      let status: BuildStatus;
      try {
        status = await this.status(id, req.signal);
        stallStrikes = 0;
      } catch (e) {
        if (req.timedOut() && !options.signal?.aborted) {
          if (++stallStrikes >= 3 || Date.now() >= deadline) {
            throw new Error('Pack build status stopped responding; you can retrieve it later using its build id');
          }
          await sleepUnlessAborted(delay, options.signal);
          delay = Math.min(10000, delay * 1.5);
          continue;
        }
        throw e;
      } finally {
        req.cleanup();
      }
      options.onProgress?.(status);
      if (status.state === 'done') return status;
      if (status.state === 'failed') throw new Error([status.error?.message ?? 'Pack build failed', status.error?.detail].filter(Boolean).join('\n'));
      if (!['queued','running'].includes(status.state)) throw new Error('Invalid build state');
      if (Date.now() >= deadline) throw new Error('Pack build timed out; you can retrieve it later using its build id');
      await new Promise<void>((resolve,reject) => {
        const abort = () => { clearTimeout(timer); reject(options.signal?.reason); };
        const timer = setTimeout(() => { options.signal?.removeEventListener('abort',abort); resolve(); },delay);
        options.signal?.addEventListener('abort',abort,{once:true});
      }); delay = Math.min(10000,delay * 1.5);
    }
  }
  async manifest(id: string, signal?: AbortSignal): Promise<BundleManifest> { return validateManifest(await (await this.request(`/v1/builds/${this.id(id)}/artifacts`,{signal})).json()); }
  /**
   * Stream the bundle into memory, reporting progress against the manifest's
   * artifact bytes (the stream has no Content-Length, so the total is that
   * estimate — see `DownloadProgress`).
   */
  async download(id: string, options: { signal?: AbortSignal; onProgress?: (p: DownloadProgress) => void } = {}): Promise<Blob> {
    const manifest = await this.manifest(id, options.signal); await diskGate(manifest);
    const response = await this.request(`/v1/builds/${this.id(id)}/bundle`, { signal: options.signal });
    if (!response.body) throw new Error('Empty bundle response');
    const estimated = manifest.artifacts.reduce((n, a) => n + a.bytes, 0);
    const clRaw = response.headers.get('Content-Length');
    const cl = clRaw !== null ? Number(clRaw) : NaN;
    const contentLength = Number.isFinite(cl) && cl >= 0 ? cl : null;
    const reader = response.body.getReader(); const parts: ArrayBuffer[] = []; let size = 0;
    const cap = estimated * 1.02 + 2 * 1024 * 1024;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        size += r.value.byteLength;
        if (size > cap) throw new Error('Bundle exceeds manifest size');
        options.onProgress?.({ received: size, total: estimated > 0 ? estimated : null, fraction: estimated > 0 ? Math.min(1, size / estimated) : null });
        parts.push(r.value.slice().buffer);
      }
    }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (contentLength !== null && size !== contentLength) {
      throw new Error(`Bundle download was truncated: received ${size} of ${contentLength} bytes.`);
    }
    return new Blob(parts,{ type: 'application/gzip' });
  }

  /**
   * Stream the bundle straight into artifact storage (native socket->file,
   * web response->OPFS) with no heap Blob. The pack flows stage the download
   * this way and install via `importBundleFromArtifact`, which pages the
   * staged file back through the streaming unpack. `download()` remains for
   * callers/tests that genuinely need the bytes in hand. Returns bytes stored.
   */
  async downloadToArtifact(
    id: string,
    destId: string,
    name = 'bundle.tar.gz',
    options: { signal?: AbortSignal; onProgress?: (p: DownloadProgress) => void } = {},
  ): Promise<number> {
    const manifest = await this.manifest(id, options.signal);
    await diskGate(manifest);
    const estimated = manifest.artifacts.reduce((n, a) => n + a.bytes, 0);
    const { downloadToArtifact } = await import('./artifactstore');
    const bytes = await downloadToArtifact(destId, name, address(this.base, `/v1/builds/${this.id(id)}/bundle`), {
      headers: { 'X-API-Key': this.settings.apiKey.trim() },
      signal: options.signal,
      maxBytes: estimated > 0 ? Math.ceil(estimated * 1.02) + 2 * 1024 * 1024 : undefined,
      onProgress: (received) => options.onProgress?.({
        received,
        total: estimated > 0 ? estimated : null,
        fraction: estimated > 0 ? Math.min(1, received / estimated) : null,
      }),
    });
    if (bytes === null) throw new Error('This platform cannot stream the bundle to storage.');
    return bytes;
  }
}
