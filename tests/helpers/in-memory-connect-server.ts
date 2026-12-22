// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * in-memory-connect-server — CONNECT's `/project-folders` routes as a `fetch` double (plan-2394 Phase 4).
 *
 * Models the server AS BUILT (CONNECT `ProjectFolderEndpoints.cs`, doc-connect.md "Linked project file
 * access"), not plan §2.9: tree = metadata only with `truncated`; ETag only on a full GET up to 1 MiB;
 * a revision route; PUT/DELETE need exactly one expectation (428 without, 400 INVALID_EXPECTATION
 * when ambiguous); 412 with `currentRevision`; LOCKED/BUSY with `Retry-After`. Every request must
 * carry `X-RV-Project-Folders: 1` and `X-RV-Page-Origin` equal to the page origin; PUT, POST and
 * DELETE additionally need `Origin` (the browser adds it; {@link InMemoryConnectServer.fetchFor}
 * plays the browser and adds it too).
 *
 * The storage of each linked folder is a `FakeDir`, so the existing fixtures can be served as they
 * are. A per-path lock makes compare-and-commit atomic per file, like CONNECT's file gate, and a
 * commit-time recheck (the bytes are compared again right before the commit, E23) refuses a change
 * made by someone outside the lock. The tree cap is applied DURING traversal, and an enumeration that
 * cannot finish (`treeEnumerationFails`) answers `truncated: true`. An unsatisfiable Range is 416.
 *
 * NOT modelled (covered by CONNECT's own tests and the E2E spec against the real server):
 * `Sec-Fetch-Site`, peer and Host admission, the licence check, managed-file protection
 * (`MANAGED_BY_CONNECT`), hard links, reparse points, 8.3 names and the revocation generation.
 */

import { sha256 } from '../../src/core/engine/rv-sha256';
import { FakeDir, FakeFile } from './fake-fs-handles';

export interface ServedFolder {
  id: string;
  projectId: string;
  name: string;
  root: FakeDir;
  state?: 'ready' | 'missing' | 'unapproved';
  canonicalPathKey?: string;
  hasConnectConfig?: boolean;
  kind?: string | null;
}

export interface ServerLogEntry {
  method: string;
  route: string;
  status: number;
  /** Request body bytes (PUT) or response body bytes (GET). */
  bytes: number;
  expectation?: string;
}

type Hook = (info: { method: string; path: string; folderId: string }) => Promise<void> | void;

const SECRET = /(^|\/)(secrets\.local\.json(\.bak|\.tmp)?|\.env)$/i;

async function revisionOf(blob: Blob): Promise<string> {
  const digest = await sha256(await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  const h = init?.headers;
  if (!h) return null;
  if (h instanceof Headers) return h.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(h as Record<string, string>)) if (k.toLowerCase() === lower) return v;
  return null;
}

export class InMemoryConnectServer {
  readonly folders = new Map<string, ServedFolder>();
  readonly log: ServerLogEntry[] = [];
  /** Runs after the expectation check and before the commit, under the path lock. */
  betweenCheckAndCommit: Hook | null = null;
  /** Runs when a PUT/DELETE arrives, before its path lock and its expectation check. */
  beforeMutation: Hook | null = null;
  /** Runs after a PUT committed (another client acting right after this write). */
  afterCommit: Hook | null = null;
  /** Queued status answers for the next matching requests (LOCKED, BUSY, …). */
  private readonly _inject: Array<{ status: number; code: string; retryAfter?: string; method?: string; route?: string }> = [];
  /** When set, the tree answer is cut at this many entries and says `truncated: true`. */
  treeCap: number | null = null;
  /** When true, the directory enumeration fails partway: the answer says `truncated: true`. */
  treeEnumerationFails = false;
  /** When set, the tree answer is cut off mid-stream (no final field). */
  treeCutOff = false;
  /** When false, the server is unreachable (fetch rejects). */
  online = true;
  /** When true, every request hangs until the caller aborts it (a CONNECT that never answers). */
  hang = false;

  private readonly _locks = new Map<string, Promise<void>>();
  private readonly _mtimes = new WeakMap<Blob, number>();
  private _clock = Date.UTC(2026, 10, 25, 9, 0, 0);

  constructor(readonly pageOrigin = 'http://127.0.0.1:5100') {}

  addFolder(folder: ServedFolder): ServedFolder {
    this.folders.set(folder.id, folder);
    return folder;
  }

  /** Fixture-only timestamp control, e.g. an external checkout with unchanged bytes. */
  setLastModified(blob: Blob, mtime: number): void {
    this._mtimes.set(blob, mtime);
  }

  /** Queue an error answer (e.g. 423 LOCKED) for the next request (of `method` / on a route containing `route`, if given). */
  injectOnce(status: number, code: string, opts: { retryAfter?: string; method?: string; route?: string } = {}): void {
    this._inject.push({ status, code, ...opts });
  }

  /** The `fetch` a page on `origin` uses. Plays the browser: adds `Origin` to PUT/POST/DELETE. */
  fetchFor(origin = this.pageOrigin): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!this.online) throw new TypeError('Failed to fetch');
      if (this.hang) {
        const signal = init?.signal;
        this.log.push({ method: (init?.method ?? 'GET').toUpperCase(), route: '(hung)', status: 0, bytes: 0 });
        return new Promise<Response>((_, reject) => {
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
        });
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = {};
      const raw = init?.headers;
      if (raw instanceof Headers) raw.forEach((v, k) => { headers[k] = v; });
      else if (raw) Object.assign(headers, raw as Record<string, string>);
      if (method !== 'GET' && method !== 'HEAD') headers.Origin = origin;
      return this.handle(String(input), { ...init, method, headers });
    }) as typeof fetch;
  }

  /** Requests of one method (and exactly one route). */
  requests(method?: string, route?: string): ServerLogEntry[] {
    return this.log.filter(e => (!method || e.method === method) && (!route || e.route === route));
  }

  /** Bytes of file content sent to the client (GET …/files). */
  get contentBytesRead(): number {
    return this.log.filter(e => e.method === 'GET' && e.route.includes('/files/')).reduce((n, e) => n + e.bytes, 0);
  }

  async handle(url: string, init: RequestInit & { method: string }): Promise<Response> {
    const response = await this._handle(url, init);
    return response;
  }

  private async _handle(url: string, init: RequestInit & { method: string }): Promise<Response> {
    const parsed = new URL(url, this.pageOrigin);
    const method = init.method;
    const route = parsed.pathname.replace(/^\/project-folders/, '');
    const record = (status: number, bytes = 0, expectation?: string) => {
      this.log.push({ method, route, status, bytes, expectation });
    };

    // ── The guard (doc-connect.md: same for every method) ──
    if (parsed.origin !== this.pageOrigin
      || headerOf(init, 'X-RV-Project-Folders') !== '1'
      || headerOf(init, 'X-RV-Page-Origin') !== this.pageOrigin) {
      record(403);
      return json(403, { error: 'refused', code: 'FORBIDDEN' });
    }
    const origin = headerOf(init, 'Origin');
    if ((method === 'PUT' || method === 'POST' || method === 'DELETE') && origin !== this.pageOrigin) {
      record(403);
      return json(403, { error: 'refused', code: 'FORBIDDEN' });
    }
    if (origin !== null && origin !== this.pageOrigin) {
      record(403);
      return json(403, { error: 'refused', code: 'FORBIDDEN' });
    }
    const injected = this._inject.findIndex(i => (!i.method || i.method === method) && (!i.route || route.includes(i.route)));
    if (injected >= 0) {
      const hit = this._inject.splice(injected, 1)[0];
      record(hit.status);
      return json(hit.status, { error: 'injected', code: hit.code }, hit.retryAfter ? { 'Retry-After': hit.retryAfter } : {});
    }

    if (route === '' || route === '/') {
      if (method !== 'GET') { record(404); return json(404, { error: 'no route', code: 'NOT_FOUND' }); }
      record(200);
      return json(200, {
        folders: [...this.folders.values()].map(f => ({
          id: f.id, projectId: f.projectId, name: f.name, folderName: f.root.name,
          canonicalPathKey: f.canonicalPathKey ?? `key-${f.id}`, hasConnectConfig: f.hasConnectConfig ?? f.root.has('connect'),
          state: f.state ?? 'ready',
          ...(f.kind !== undefined ? { kind: f.kind } : {}),
        })),
      });
    }

    const match = /^\/([^/]+)\/(tree|files|revision|dirs)(?:\/(.*))?$/.exec(route);
    if (!match) { record(404); return json(404, { error: 'no route', code: 'NOT_FOUND' }); }
    const folder = this.folders.get(decodeURIComponent(match[1]));
    if (!folder) { record(404); return json(404, { error: 'no folder', code: 'NOT_FOUND' }); }
    if (folder.state === 'unapproved') { record(403); return json(403, { error: 'unapproved', code: 'UNAPPROVED' }); }
    if (folder.state === 'missing') { record(404); return json(404, { error: 'missing', code: 'NOT_FOUND' }); }
    const kind = match[2];
    const relPath = (match[3] ?? '').split('/').filter(Boolean).map(decodeURIComponent).join('/');

    if (kind === 'tree') {
      if (method !== 'GET') { record(404); return json(404, { error: 'no route', code: 'NOT_FOUND' }); }
      const state = { cap: this.treeCap ?? Number.POSITIVE_INFINITY, truncated: false };
      const listed = await this._tree(folder.root, '', state);
      const cut = state.truncated;
      record(200);
      if (this.treeCutOff) return new Response(`{"entries":${JSON.stringify(listed)}`, { status: 200 });
      return json(200, { entries: listed, truncated: cut });
    }

    if (!relPath || relPath.split('/').some(s => s === '..' || s === '.')) {
      record(400);
      return json(400, { error: 'unsafe', code: 'INVALID_PATH' });
    }
    if (SECRET.test(relPath) || relPath.split('/').some(s => s.toLowerCase() === '.runtime')) {
      record(404);
      return json(404, { error: 'hidden', code: 'NOT_FOUND' });
    }

    if (kind === 'dirs') {
      if (method === 'POST') {
        await this._dir(folder.root, relPath.split('/'), true);
        record(204);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        const parts = relPath.split('/');
        const name = parts.pop()!;
        const parent = await this._dir(folder.root, parts, false).catch(() => null);
        const dir = parent ? await parent.getDirectoryHandle(name).catch(() => null) : null;
        if (!parent || !dir) { record(404); return json(404, { error: 'missing', code: 'NOT_FOUND' }); }
        if (dir.childNames().length > 0) { record(409); return json(409, { error: 'not empty', code: 'NOT_EMPTY' }); }
        await parent.removeEntry(name);
        record(204);
        return new Response(null, { status: 204 });
      }
      record(404);
      return json(404, { error: 'no route', code: 'NOT_FOUND' });
    }

    if (kind === 'revision') {
      const file = await this._file(folder.root, relPath);
      if (!file) { record(404); return json(404, { error: 'missing', code: 'NOT_FOUND' }); }
      const blob = await file.getFile();
      record(200);
      return json(200, { revision: await revisionOf(blob), size: blob.size, lastWriteTime: new Date(this._mtime(blob)).toISOString() });
    }

    // kind === 'files'
    if (method === 'GET' || method === 'HEAD') {
      const file = await this._file(folder.root, relPath);
      if (!file) { record(404); return json(404, { error: 'missing', code: 'NOT_FOUND' }); }
      const blob = await file.getFile();
      if (method === 'HEAD') {
        record(200);
        return new Response(null, { status: 200, headers: { 'Content-Length': String(blob.size), 'Content-Type': 'application/octet-stream' } });
      }
      const range = headerOf(init, 'Range');
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!m) { record(416); return new Response(null, { status: 416 }); }
        const start = Number(m[1]);
        if (start >= blob.size) {
          record(416);
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
        }
        const end = Math.min(Number(m[2]) + 1, blob.size);
        const part = blob.slice(start, end);
        record(206, part.size);
        return new Response(part, { status: 206, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
      if (blob.size <= 1024 * 1024) headers.ETag = `"${await revisionOf(blob)}"`;
      record(200, blob.size);
      return new Response(blob, { status: 200, headers });
    }

    const expectation = this._expectation(init);
    if (method === 'PUT' || method === 'DELETE') {
      if (expectation.kind === 'missing') { record(428); return json(428, { error: 'no expectation', code: 'PRECONDITION_REQUIRED' }); }
      if (expectation.kind === 'invalid') { record(400); return json(400, { error: 'bad expectation', code: 'INVALID_EXPECTATION' }); }
    }
    const label = expectation.kind === 'revision' ? `revision:${expectation.revision.slice(0, 8)}` : expectation.kind;

    if (method === 'PUT' || method === 'DELETE') await this.beforeMutation?.({ method, path: relPath, folderId: folder.id });

    if (method === 'PUT') {
      const body = init.body instanceof Blob ? init.body : new Blob([init.body as BlobPart ?? '']);
      return this._locked(`${folder.id}/${relPath}`, async () => {
        const current = await this._file(folder.root, relPath);
        const currentBlob = current ? await current.getFile() : null;
        const currentRevision = currentBlob ? await revisionOf(currentBlob) : null;
        if ((expectation.kind === 'create' && currentBlob)
          || (expectation.kind === 'revision' && currentRevision !== expectation.revision)) {
          record(412, body.size, label);
          return json(412, { error: 'conflict', code: 'PRECONDITION_FAILED', ...(currentRevision ? { currentRevision } : {}) },
            currentRevision ? { ETag: `"${currentRevision}"` } : {});
        }
        await this.betweenCheckAndCommit?.({ method, path: relPath, folderId: folder.id });
        // Commit-time recheck (E23): a change made outside the lock since the check is refused.
        const again = await this._file(folder.root, relPath);
        const againRevision = again ? await revisionOf(await again.getFile()) : null;
        if (expectation.kind !== 'any' && againRevision !== currentRevision) {
          record(412, body.size, label);
          return json(412, { error: 'conflict', code: 'PRECONDITION_FAILED', ...(againRevision ? { currentRevision: againRevision } : {}) });
        }
        const parts = relPath.split('/');
        const name = parts.pop()!;
        const parent = await this._dir(folder.root, parts, true);
        const handle = await parent.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        const stored = new Blob([await body.arrayBuffer()]);
        await writable.write(stored);
        await writable.close();
        this._mtimes.set(stored, ++this._clock);
        const revision = await revisionOf(stored);
        record(200, body.size, label);
        await this.afterCommit?.({ method, path: relPath, folderId: folder.id });
        return json(200, { revision }, { ETag: `"${revision}"` });
      });
    }

    if (method === 'DELETE') {
      return this._locked(`${folder.id}/${relPath}`, async () => {
        const current = await this._file(folder.root, relPath);
        if (!current) {
          // Like the real server (BoundFileOps.CheckExpectation): a revision expectation compared with
          // a missing file is 412 while the parent exists; only a missing parent is 404.
          const parent = await this._dir(folder.root, relPath.split('/').slice(0, -1), false).catch(() => null);
          if (parent && expectation.kind === 'revision') {
            record(412, 0, label);
            return json(412, { error: 'conflict', code: 'PRECONDITION_FAILED' });
          }
          record(404, 0, label);
          return json(404, { error: 'missing', code: 'NOT_FOUND' });
        }
        const currentRevision = await revisionOf(await current.getFile());
        if (expectation.kind === 'create'
          || (expectation.kind === 'revision' && currentRevision !== expectation.revision)) {
          record(412, 0, label);
          return json(412, { error: 'conflict', code: 'PRECONDITION_FAILED', currentRevision });
        }
        await this.betweenCheckAndCommit?.({ method, path: relPath, folderId: folder.id });
        const again = await this._file(folder.root, relPath);
        const againRevision = again ? await revisionOf(await again.getFile()) : null;
        if (expectation.kind !== 'any' && againRevision !== currentRevision) {
          record(412, 0, label);
          return json(412, { error: 'conflict', code: 'PRECONDITION_FAILED', ...(againRevision ? { currentRevision: againRevision } : {}) });
        }
        const parts = relPath.split('/');
        const name = parts.pop()!;
        await (await this._dir(folder.root, parts, false)).removeEntry(name);
        record(204, 0, label);
        return new Response(null, { status: 204 });
      });
    }

    record(404);
    return json(404, { error: 'no route', code: 'NOT_FOUND' });
  }

  private _expectation(init: RequestInit):
    | { kind: 'missing' } | { kind: 'invalid' } | { kind: 'create' } | { kind: 'any' } | { kind: 'revision'; revision: string } {
    const match = headerOf(init, 'If-Match');
    const none = headerOf(init, 'If-None-Match');
    const any = headerOf(init, 'X-RV-Overwrite');
    const count = [match, none, any].filter(v => v !== null).length;
    if (count === 0) return { kind: 'missing' };
    if (count > 1) return { kind: 'invalid' };
    if (none === '*') return { kind: 'create' };
    if (any === 'any') return { kind: 'any' };
    if (match && /^"[0-9a-f]{64}"$/.test(match)) return { kind: 'revision', revision: match.slice(1, -1) };
    return { kind: 'invalid' };
  }

  private _mtime(blob: Blob): number {
    let t = this._mtimes.get(blob);
    if (t === undefined) { t = ++this._clock; this._mtimes.set(blob, t); }
    return t;
  }

  private async _tree(
    dir: FakeDir,
    prefix: string,
    state: { cap: number; truncated: boolean; count?: number },
  ): Promise<Array<{ path: string; kind: string; size: number; lastWriteTime: string }>> {
    const out: Array<{ path: string; kind: string; size: number; lastWriteTime: string }> = [];
    for await (const [name, child] of dir.entries()) {
      if (state.truncated) break;
      if (this.treeEnumerationFails && (state.count ?? 0) >= 1) { state.truncated = true; break; }
      if ((state.count ?? 0) >= state.cap) { state.truncated = true; break; }
      if (['.git', 'node_modules', '.cad-cache'].includes(name)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      if (SECRET.test(path) || name.toLowerCase() === '.runtime') continue;
      state.count = (state.count ?? 0) + 1;
      if (child instanceof FakeDir) {
        out.push({ path, kind: 'directory', size: 0, lastWriteTime: new Date(this._clock).toISOString() });
        out.push(...await this._tree(child, path, state));
      } else {
        const blob = await (child as FakeFile).getFile();
        out.push({ path, kind: 'file', size: blob.size, lastWriteTime: new Date(this._mtime(blob)).toISOString() });
      }
    }
    return out;
  }

  private async _dir(root: FakeDir, parts: string[], create: boolean): Promise<FakeDir> {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return dir;
  }

  private async _file(root: FakeDir, relPath: string): Promise<FakeFile | null> {
    const parts = relPath.split('/');
    const name = parts.pop()!;
    try {
      const dir = await this._dir(root, parts, false);
      return await dir.getFileHandle(name);
    } catch {
      return null;
    }
  }

  private async _locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this._locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this._locks.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this._locks.get(key) === tail) this._locks.delete(key);
    }
  }
}

// ─── Shim handles over the double ──────────────────────────────────────────

import { ConnectFolderClient } from '../../src/core/project/connect/connect-folder-client';
import { createConnectDirectoryHandle } from '../../src/core/project/connect/connect-directory-handle';

/** A client of `server` as a page on its origin would build it; retries do not wait. */
export function clientFor(server: InMemoryConnectServer, opts: { origin?: string; maxRetries?: number } = {}): ConnectFolderClient {
  return new ConnectFolderClient({
    pageOrigin: opts.origin ?? server.pageOrigin,
    fetch: server.fetchFor(opts.origin ?? server.pageOrigin),
    sleep: async () => {},
    maxRetries: opts.maxRetries,
  });
}

/** A CONNECT shim handle onto one served folder. Each call is an independent client (a second tab). */
export function connectHandleFor(server: InMemoryConnectServer, folderId: string): FileSystemDirectoryHandle {
  const folder = server.folders.get(folderId);
  if (!folder) throw new Error(`no served folder ${folderId}`);
  return createConnectDirectoryHandle(clientFor(server), folderId, folder.root.name, {
    canonicalPathKey: folder.canonicalPathKey ?? `key-${folderId}`,
  });
}

const servers = new WeakMap<FakeDir, InMemoryConnectServer>();

/**
 * Serve an existing `FakeDir` fixture through the double and hand back a shim handle onto it. The
 * same root always gets the same server (so two handles share its file locks), each call a new client.
 */
export function asConnectDirHandle(root: FakeDir): FileSystemDirectoryHandle {
  let server = servers.get(root);
  if (!server) {
    server = new InMemoryConnectServer();
    server.addFolder({ id: 'lpf_fixture', projectId: 'fixture', name: root.name, root });
    servers.set(root, server);
  }
  return connectHandleFor(server, 'lpf_fixture');
}

/** The double serving `root`, once {@link asConnectDirHandle} created it. */
export function serverOf(root: FakeDir): InMemoryConnectServer | undefined {
  return servers.get(root);
}
