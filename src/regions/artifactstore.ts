/** Uncompressed random-access artifacts. OPFS on web, app-private files on
 * Android. The native bridge reads *ranges*, never base64-encodes a province. */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
export interface PackFilesPlugin {
  readRange(o: { path: string; offset: number; length: number }): Promise<{ data: string }>;
  getFreeSpace(): Promise<{ bytes: number }>;
  downloadToFile(o: {
    url: string;
    path: string;
    headers?: Record<string, string>;
    maxBytes?: number;
  }): Promise<{ bytes: number }>;
}

/** Largest single native range read crossing the bridge. Requests above this are split client-side. */
export const MAX_RANGE_BYTES = 4 * 1024 * 1024;
const ranges = registerPlugin<PackFilesPlugin>('PackFiles');
const native = () => Capacitor.isNativePlatform();

/** Free disk bytes available in app-private storage on native, or `null` on web. */
export async function getNativeFreeSpace(): Promise<number | null> {
  if (!native()) return null;
  try {
    const res = await ranges.getFreeSpace();
    const bytes = typeof res === 'number' ? res : res?.bytes;
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** Stream a URL directly to app-private artifact storage on native, or return `null` on web. */
export async function downloadNativeFile(
  id: string,
  name: string,
  url: string,
  headers?: Record<string, string>,
  maxBytes?: number,
): Promise<number | null> {
  if (!native()) return null;
  const p = path(id, name);
  try {
    const res = await ranges.downloadToFile({ url, path: p, headers, ...(maxBytes !== undefined ? { maxBytes } : {}) });
    return typeof res?.bytes === 'number' && Number.isFinite(res.bytes) && res.bytes >= 0
      ? res.bytes
      : null;
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'UNIMPLEMENTED') return null;
    throw e;
  }
}
function path(id: string, name: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !/^[a-zA-Z0-9_.-]+$/.test(name) || name.startsWith('.')) throw new Error('Invalid artifact path');
  return `canopy-bundles/${id}/${name}`;
}
async function dir(id: string, create = false): Promise<FileSystemDirectoryHandle> {
  path(id, 'check');
  const root = await navigator.storage.getDirectory();
  return (await root.getDirectoryHandle('canopy-bundles', { create })).getDirectoryHandle(id, { create });
}
function decode(s: string): Uint8Array { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
function encode(b: Uint8Array): string {
  let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
}
export async function putArtifact(id: string, name: string, blob: Blob): Promise<void> {
  const p = path(id, name);
  if (native()) {
    await Filesystem.writeFile({ path: p, directory: Directory.Data, data: '', recursive: true });
    for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
      await Filesystem.appendFile({ path: p, directory: Directory.Data, data: encode(new Uint8Array(await blob.slice(offset, offset + 1024 * 1024).arrayBuffer())) });
    }
  } else {
    const handle = await (await dir(id, true)).getFileHandle(name, { create: true });
    const writer = await handle.createWritable();
    try { await writer.write(blob); await writer.close(); } catch (e) { await writer.abort(); throw e; }
  }
}
export async function readRange(id: string, name: string, offset: number, length: number): Promise<ArrayBuffer> {
  const p = path(id, name);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw new Error('Invalid artifact range');
  if (!native()) {
    const file = await (await (await dir(id)).getFileHandle(name)).getFile();
    return file.slice(offset, offset + length).arrayBuffer();
  }
  // Split oversized requests at the bridge cap instead of one giant base64
  // string crossing JS/Java in a single call.
  if (length <= MAX_RANGE_BYTES) {
    return decode((await ranges.readRange({ path: p, offset, length })).data).buffer as ArrayBuffer;
  }
  const parts: Uint8Array[] = [];
  for (let at = offset; at < offset + length; at += MAX_RANGE_BYTES) {
    const chunkLen = Math.min(MAX_RANGE_BYTES, offset + length - at);
    parts.push(decode((await ranges.readRange({ path: p, offset: at, length: chunkLen })).data));
    if (parts[parts.length - 1].length < chunkLen) break; // EOF: short read
  }
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of parts) { out.set(c, at); at += c.length; }
  return out.buffer as ArrayBuffer;
}

/**
 * Stream a response body straight into OPFS artifact storage, chunk by chunk,
 * never materialising the payload as a heap Blob. Web only (native callers
 * use `downloadNativeFile`). Returns bytes written.
 */
export async function streamToArtifact(
  id: string,
  name: string,
  body: ReadableStream<Uint8Array>,
  onProgress?: (bytes: number) => void,
  maxBytes?: number,
): Promise<number> {
  if (native()) throw new Error('streamToArtifact is web-only; use downloadNativeFile on native');
  path(id, name);
  const handle = await (await dir(id, true)).getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new Error(`Download exceeds the ${maxBytes}-byte limit`);
      }
      await writer.write(value as unknown as BufferSource);
      onProgress?.(total);
    }
    await writer.close();
  } catch (e) {
    try { await writer.abort(); } catch { /* already closed */ }
    try { reader.releaseLock(); } catch { /* noop */ }
    throw e;
  }
  reader.releaseLock();
  return total;
}

/**
 * Download a URL into artifact storage without a heap Blob: native streams
 * socket->file in Java; web streams response->OPFS. Returns bytes, or null
 * when the platform path is unavailable (web fetch failed is an error, not null).
 */
export async function downloadToArtifact(
  id: string,
  name: string,
  url: string,
  opts: {
    headers?: Record<string, string>; maxBytes?: number; signal?: AbortSignal;
    onProgress?: (bytes: number) => void;
    /** Web fetch restrictions (e.g. a public catalog URL must not carry credentials or follow redirects). Native ignores them — the Java downloader has no equivalent knobs. */
    credentials?: RequestCredentials; redirect?: RequestRedirect; referrerPolicy?: ReferrerPolicy;
  } = {},
): Promise<number | null> {
  if (native()) {
    const bytes = await downloadNativeFile(id, name, url, opts.headers, opts.maxBytes);
    if (bytes !== null) opts.onProgress?.(bytes);
    return bytes;
  }
  const res = await fetch(url, {
    headers: opts.headers, signal: opts.signal,
    ...(opts.credentials !== undefined ? { credentials: opts.credentials } : {}),
    ...(opts.redirect !== undefined ? { redirect: opts.redirect } : {}),
    ...(opts.referrerPolicy !== undefined ? { referrerPolicy: opts.referrerPolicy } : {}),
  });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  if (!res.body) throw new Error('Download response has no body to stream');
  return streamToArtifact(id, name, res.body, opts.onProgress, opts.maxBytes);
}
/** Fresh staging id for a not-yet-installed download (`dl-…`). */
export function newStagingId(): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `dl-${rand}`;
}
export async function getArtifact(id: string, name: string): Promise<Blob> {
  if (!native()) return (await (await dir(id)).getFileHandle(name)).getFile();
  const stat = await Filesystem.stat({ path: path(id, name), directory: Directory.Data });
  const chunks: ArrayBuffer[] = [];
  for (let o = 0; o < stat.size; o += 1024 * 1024) chunks.push(await readRange(id, name, o, Math.min(1024 * 1024, stat.size - o)));
  return new Blob(chunks);
}
export async function hasArtifact(id: string, name: string): Promise<boolean> {
  const p = path(id, name);
  try {
    if (native()) {
      await Filesystem.stat({ path: p, directory: Directory.Data });
      return true;
    }
    await (await dir(id)).getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

export async function deleteArtifacts(id: string): Promise<void> {
  path(id, 'check');
  if (native()) await Filesystem.rmdir({ path: `canopy-bundles/${id}`, directory: Directory.Data, recursive: true });
  else {
    const root = await navigator.storage.getDirectory();
    try { await (await root.getDirectoryHandle('canopy-bundles')).removeEntry(id, { recursive: true }); }
    catch (e) { if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e; }
  }
}
