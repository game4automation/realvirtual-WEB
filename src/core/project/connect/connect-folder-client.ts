// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-folder-client — the HTTP side of CONNECT-managed project folders (plan-2394 Phase 4).
 *
 * The routes (`/project-folders/**`, CONNECT `ProjectFolderEndpoints.cs`) answer every loopback page on
 * any port (plan-2394 E27): every request is a `fetch` carrying `X-RV-Project-Folders: 1` and
 * `X-RV-Page-Origin: <location.origin>`; the browser adds `Sec-Fetch-Site` and `Origin` (always for a
 * cross-port page, which CONNECT answers with CORS). File bytes are only ever fetched, never handed to
 * an element or a loader as a URL (§2.8).
 *
 * What the server API gives (E22–E24), and how this client uses it:
 * - the tree is metadata only and may be `truncated`; only an answer ending in `"truncated": false`
 *   is complete, and a scan that needs completeness treats anything else as `TREE_INCOMPLETE`;
 * - a full GET up to 1 MiB carries an ETag; Range reads and HEAD never do;
 * - writes and file deletes state an expectation; saves overwrite, create-only collisions return 412;
 * - LOCKED (423) and BUSY (503) are retried a bounded number of times, honouring `Retry-After`.
 */

import {
  ConnectFolderError,
  connectFolderMessage,
  type ConnectFolderErrorCode,
} from './connect-folder-errors';
import type {
  ConnectEntryStat,
  ConnectProjectFolderRow,
  ConnectWriteExpectation,
} from './connect-folder-types';

/** How the client reaches CONNECT. Tests inject `fetch` and `sleep`. */
export interface ConnectFolderEndpoint {
  /** The page's own origin, sent as `X-RV-Page-Origin`. */
  pageOrigin: string;
  /** Where CONNECT answers; defaults to `pageOrigin`. A worktree port calls CONNECT's port on the page's hostname. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** The wait between two retries; it ends early (rejecting) when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Retries of a LOCKED/BUSY answer after the first attempt. Default 3. */
  maxRetries?: number;
}

/** One snapshot of a folder's tree. */
export interface ConnectTree {
  /** Path (slash-joined, relative to the folder root) → metadata. */
  entries: Map<string, ConnectEntryStat>;
  /** True only when the answer ended with `"truncated": false`. */
  complete: boolean;
}

const KNOWN_CODES = new Set<string>([
  'LOCKED', 'BUSY', 'INVALID_EXPECTATION', 'LICENSE_REQUIRED', 'MANAGED_BY_CONNECT', 'NOT_FOUND',
  'UNSUPPORTED', 'UNAPPROVED', 'FORBIDDEN', 'INVALID_PATH', 'NOT_EMPTY', 'PRECONDITION_FAILED',
  'PRECONDITION_REQUIRED', 'TOO_LARGE',
]);

const MAX_RETRY_WAIT_MS = 5000;

/**
 * Deadlines (plan-2394 M4). A request that never answers must not hold anything up: discovery is
 * short, so the dashboard and `web_project_list` settle to `offline`; transfers get a generous
 * deadline instead of none. Body reads of file content use an IDLE deadline (reset by every chunk),
 * not a total one, so a slow but moving download of a large GLB is never cut off.
 */
export const CONNECT_DEADLINES = {
  /** `GET /project-folders` — discovery, whole answer. */
  listMs: 3000,
  /** Tree, mkdir, delete - whole answer. */
  metadataMs: 30_000,
  /** File reads: until the answer starts, then between two body chunks. */
  readIdleMs: 30_000,
  /**
   * Uploads: an IDLE deadline like reads (plan-2394 rework 2) — until the first byte is sent, then
   * between two upload progress events and until the answer. A slow but moving upload is never cut.
   */
  writeIdleMs: 60_000,
};

function abortedError(): Error {
  return Object.assign(new Error('The request was aborted'), { name: 'AbortError' });
}

/**
 * Run `run(signal)` under a deadline that `touch()` can push back. A caller's abort stays an
 * `AbortError`; the deadline expiring becomes the named `OFFLINE` error.
 */
async function withDeadline<T>(
  ms: number,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal, touch: () => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { expired = true; controller.abort(); }, ms);
  };
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) throw abortedError();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  arm();
  try {
    return await run(controller.signal, arm);
  } catch (error) {
    if (expired) throw new ConnectFolderError('OFFLINE', 0, 'CONNECT did not answer in time.');
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/** A retry wait that ends with an AbortError the moment `signal` aborts (so a deadline holds). */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortedError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortedError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * A PUT whose upload progress is observable (fetch does not report upload progress, and a streamed
 * request body needs HTTP/2, which CONNECT on loopback does not speak). Every progress event calls
 * `progress`, which pushes the idle deadline back. The answer comes back as an ordinary `Response`.
 */
function putWithProgress(url: string, init: RequestInit, progress: () => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const signal = init.signal ?? undefined;
    const onAbort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.responseType = 'blob';
    xhr.withCredentials = false;
    for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = progress;
    xhr.onprogress = progress;
    xhr.onload = () => {
      signal?.removeEventListener('abort', onAbort);
      const headers = new Headers();
      for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
        const at = line.indexOf(':');
        if (at > 0) headers.append(line.slice(0, at).trim(), line.slice(at + 1).trim());
      }
      resolve(new Response(xhr.status === 204 ? null : xhr.response as Blob, { status: xhr.status, headers }));
    };
    xhr.onerror = () => { signal?.removeEventListener('abort', onAbort); reject(new TypeError('Failed to fetch')); };
    xhr.onabort = () => { signal?.removeEventListener('abort', onAbort); reject(abortedError()); };
    if (signal?.aborted) { reject(abortedError()); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(init.body as Blob);
  });
}

/** Encode a relative path segment by segment; slashes stay separators. */
export function encodeRelPath(relPath: string): string {
  return relPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function fallbackCode(status: number): ConnectFolderErrorCode {
  switch (status) {
    case 404: return 'NOT_FOUND';
    case 403: return 'FORBIDDEN';
    case 409: return 'NOT_EMPTY';
    case 412: return 'PRECONDITION_FAILED';
    case 413: return 'TOO_LARGE';
    case 423: return 'LOCKED';
    case 428: return 'PRECONDITION_REQUIRED';
    case 503: return 'BUSY';
    default: return 'HTTP_ERROR';
  }
}

/** Turn a non-2xx answer into a named error. Unknown bodies fall back to the status. */
async function errorOf(response: Response): Promise<ConnectFolderError> {
  let code: ConnectFolderErrorCode = fallbackCode(response.status);
  let currentRevision: string | undefined;
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object') {
      const record = body as Record<string, unknown>;
      if (typeof record.code === 'string' && KNOWN_CODES.has(record.code)) code = record.code as ConnectFolderErrorCode;
      if (typeof record.currentRevision === 'string') currentRevision = record.currentRevision;
    }
  } catch { /* not JSON — the status decides */ }
  return new ConnectFolderError(code, response.status, connectFolderMessage(code), currentRevision);
}

function retryDelayOf(response: Response, attempt: number): number {
  const header = Number(response.headers.get('Retry-After'));
  const base = Number.isFinite(header) && header > 0 ? header * 1000 : 1000;
  return Math.min(MAX_RETRY_WAIT_MS, base * (attempt + 1));
}

/**
 * The client of ONE page origin. Folder ids are per call, so the dashboard's list and every opened
 * folder share one instance shape.
 */
export class ConnectFolderClient {
  private readonly _fetch: typeof fetch;
  private readonly _sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly _maxRetries: number;
  /** Uploads report progress only through XHR; an injected `fetch` (tests) keeps the fetch path. */
  private readonly _xhrUploads: boolean;

  constructor(readonly endpoint: ConnectFolderEndpoint) {
    this._xhrUploads = !endpoint.fetch && typeof XMLHttpRequest !== 'undefined';
    this._fetch = endpoint.fetch ?? ((input, init) => fetch(input, init));
    this._sleep = endpoint.sleep ?? defaultSleep;
    this._maxRetries = Math.max(0, endpoint.maxRetries ?? 3);
  }

  private _url(route: string): string {
    return `${(this.endpoint.baseUrl ?? this.endpoint.pageOrigin).replace(/\/$/, '')}/project-folders${route}`;
  }

  /** One request with the two own headers, retried on LOCKED/BUSY. Throws on every non-2xx. */
  private async _request(
    route: string,
    init: { method?: string; headers?: Record<string, string>; body?: Blob; signal?: AbortSignal; progress?: () => void } = {},
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        const request: RequestInit = {
          method: init.method ?? 'GET',
          headers: {
            'X-RV-Project-Folders': '1',
            'X-RV-Page-Origin': this.endpoint.pageOrigin,
            ...init.headers,
          },
          body: init.body,
          cache: 'no-store',
          credentials: 'same-origin',
          signal: init.signal,
        };
        response = init.progress && this._xhrUploads
          ? await putWithProgress(this._url(route), request, init.progress)
          : await this._fetch(this._url(route), request);
      } catch (error) {
        if ((error as { name?: string })?.name === 'AbortError') throw error;
        throw new ConnectFolderError('OFFLINE', 0);
      }
      if (response.ok) return response;
      if ((response.status === 423 || response.status === 503) && attempt < this._maxRetries) {
        const wait = retryDelayOf(response, attempt);
        try { await response.body?.cancel(); } catch { /* nothing to release */ }
        if (init.signal?.aborted) throw abortedError();
        await this._sleep(wait, init.signal);
        if (init.signal?.aborted) throw abortedError();
        continue;
      }
      throw await errorOf(response);
    }
  }

  /** `GET /project-folders` — the rows of every linked folder. Bounded by the discovery deadline. */
  async list(signal?: AbortSignal): Promise<ConnectProjectFolderRow[]> {
    const body: unknown = await withDeadline(CONNECT_DEADLINES.listMs, signal, async inner => {
      const response = await this._request('', { signal: inner });
      return response.json();
    });
    const folders = body && typeof body === 'object' ? (body as { folders?: unknown }).folders : null;
    if (!Array.isArray(folders)) throw new ConnectFolderError('HTTP_ERROR', 200);
    const rows: ConnectProjectFolderRow[] = [];
    for (const raw of folders) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== 'string' || typeof r.projectId !== 'string') continue;
      const state = r.state === 'ready' || r.state === 'missing' || r.state === 'unapproved' ? r.state : 'missing';
      rows.push({
        id: r.id,
        projectId: r.projectId,
        ...(r.kind === null || typeof r.kind === 'string' ? { kind: r.kind } : {}),
        name: typeof r.name === 'string' && r.name ? r.name : r.projectId,
        folderName: typeof r.folderName === 'string' ? r.folderName : '',
        canonicalPathKey: typeof r.canonicalPathKey === 'string' ? r.canonicalPathKey : '',
        ...(typeof r.path === 'string' && r.path ? { path: r.path } : {}),
        hasConnectConfig: r.hasConnectConfig === true,
        state,
      });
    }
    return rows;
  }

  /**
   * `GET …/{id}/tree` — metadata of the whole folder. `complete` is true only when the JSON ended
   * with `"truncated": false`; a cut-off stream does not parse and is reported as incomplete.
   */
  async tree(folderId: string, signal?: AbortSignal): Promise<ConnectTree> {
    const entries = new Map<string, ConnectEntryStat>();
    const text = await withDeadline(CONNECT_DEADLINES.metadataMs, signal, async inner => {
      const response = await this._request(`/${encodeURIComponent(folderId)}/tree`, { signal: inner });
      // A stream cut off by the server or the network is an incomplete tree, not an error page.
      return response.text().catch(() => null);
    });
    let parsed: unknown;
    try {
      parsed = text === null ? null : JSON.parse(text);
    } catch {
      return { entries, complete: false };
    }
    if (parsed === null) return { entries, complete: false };
    const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    if (Array.isArray(record.entries)) {
      for (const raw of record.entries) {
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as Record<string, unknown>;
        if (typeof e.path !== 'string' || !e.path) continue;
        const kind = e.kind === 'directory' ? 'directory' : 'file';
        const lastModified = typeof e.lastWriteTime === 'string' ? Date.parse(e.lastWriteTime) : Number.NaN;
        entries.set(e.path, {
          kind,
          size: typeof e.size === 'number' && e.size >= 0 ? e.size : 0,
          lastModified,
        });
      }
    }
    return { entries, complete: record.truncated === false && Array.isArray(record.entries) };
  }

  /** `GET …/files/{path}`, optionally one byte range (end exclusive), as a real Blob. */
  async read(folderId: string, relPath: string, range?: { start: number; end: number }, signal?: AbortSignal): Promise<Blob> {
    if (range && range.end <= range.start) return new Blob([]);
    const headers: Record<string, string> = {};
    if (range) headers.Range = `bytes=${range.start}-${range.end - 1}`;
    return withDeadline(CONNECT_DEADLINES.readIdleMs, signal, async (inner, touch) => {
      const response = await this._request(`/${encodeURIComponent(folderId)}/files/${encodeRelPath(relPath)}`, { headers, signal: inner });
      const reader = response.body?.getReader();
      if (!reader) return response.blob();
      const chunks: BlobPart[] = [];
      for (;;) {
        touch();   // idle deadline: every chunk pushes it back
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value as unknown as BlobPart);
      }
      return new Blob(chunks);
    });
  }

  /** `PUT …/files/{path}` under exactly one expectation. Returns the server's revision of the new bytes. */
  async write(
    folderId: string,
    relPath: string,
    body: Blob,
    expectation: ConnectWriteExpectation,
    signal?: AbortSignal,
  ): Promise<{ revision: string }> {
    const answer = await withDeadline(CONNECT_DEADLINES.writeIdleMs, signal, async (inner, touch) => {
      const response = await this._request(`/${encodeURIComponent(folderId)}/files/${encodeRelPath(relPath)}`, {
        method: 'PUT',
        headers: { ...expectationHeaders(expectation), 'Content-Type': 'application/octet-stream' },
        body,
        signal: inner,
        progress: touch,
      });
      return await response.json().catch(() => null) as Record<string, unknown> | null;
    });
    if (!answer || typeof answer.revision !== 'string') throw new ConnectFolderError('HTTP_ERROR', 200);
    return { revision: answer.revision };
  }

  /** `POST …/dirs/{path}` — idempotent, creates parents. */
  async mkdir(folderId: string, relPath: string): Promise<void> {
    await withDeadline(CONNECT_DEADLINES.metadataMs, undefined, inner =>
      this._request(`/${encodeURIComponent(folderId)}/dirs/${encodeRelPath(relPath)}`, { method: 'POST', signal: inner }));
  }

  /** `DELETE …/files/{path}` under an expectation (R3-2). */
  async removeFile(folderId: string, relPath: string, expectation: ConnectWriteExpectation): Promise<void> {
    await withDeadline(CONNECT_DEADLINES.metadataMs, undefined, inner =>
      this._request(`/${encodeURIComponent(folderId)}/files/${encodeRelPath(relPath)}`, {
        method: 'DELETE',
        headers: expectationHeaders(expectation),
        signal: inner,
      }));
  }

  /** `DELETE …/dirs/{path}` — empty directories only. */
  async removeDir(folderId: string, relPath: string): Promise<void> {
    await withDeadline(CONNECT_DEADLINES.metadataMs, undefined, inner =>
      this._request(`/${encodeURIComponent(folderId)}/dirs/${encodeRelPath(relPath)}`, { method: 'DELETE', signal: inner }));
  }
}

/** The one header an expectation becomes. */
export function expectationHeaders(expectation: ConnectWriteExpectation): Record<string, string> {
  switch (expectation.kind) {
    case 'create': return { 'If-None-Match': '*' };
    case 'any': return { 'X-RV-Overwrite': 'any' };
  }
}
