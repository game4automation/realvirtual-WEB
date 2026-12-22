// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-directory-handle — a `FileSystemDirectoryHandle` over CONNECT's file routes
 * (plan-2394 A3, Phase 4).
 *
 * The folder project path of the viewer (`FolderBackend`, the folder writer, the manifest CAS) hangs
 * off a directory handle at about ten places. Rather than a fourth backend kind, a CONNECT-linked
 * folder is presented as such a handle: reading, listing and directory operations work as on a
 * browser folder. What a handle cannot express goes through three explicit seams that check the
 * capability under `Symbol.for('rv.connectFolder')` (§2.9):
 *
 * - **conditional write**: `createWritable()` refuses here; every write passes its expectation
 *   through the capability to the server, which compares under its file lock;
 * - **metadata without content**: `getFile()` answers size and modification time from the tree
 *   route and fetches bytes only when they are asked for (`slice()` reads a Range);
 * - **content as a Blob**: the capability's `readBlob()` returns a real `Blob` for consumers that
 *   need one (object URLs, the AAS readers).
 *
 * Permission questions answer `granted`: there is no browser grant that could lapse; CONNECT
 * checks every request itself. A shim handle is never stored in IndexedDB (it cannot be cloned,
 * and storing it would make a CONNECT link look like a browser link).
 */

import { ConnectFolderClient, type ConnectTree } from './connect-folder-client';
import { ConnectFolderError, ExpectationRequiredError } from './connect-folder-errors';
import { connectRawWriteRefusal, createConnectFolderOps, type ConnectFolderOps } from './connect-folder-ops';
import { invalidateConnectHashMemo } from '../rv-project-hash-memo';
import type {
  ConnectEntryStat,
  ConnectFolderCapability,
  ConnectWriteExpectation,
} from './connect-folder-types';

/** The capability key. The same value `rv-local-filesystem.ts` looks up. */
export const CONNECT_FOLDER: unique symbol = Symbol.for('rv.connectFolder') as never;
/** Marks a lazy file whose bytes are still on the server (`materializeConnectBlob`). */
export const CONNECT_LAZY_BLOB: unique symbol = Symbol.for('rv.connectLazyBlob') as never;
const CONNECT_SOURCE: unique symbol = Symbol.for('rv.connectSource') as never;

/** How long one tree answer serves stat/list calls before it is fetched again. */
export const TREE_TTL_MS = 1500;

/** A real DOMException where the platform has one: callers check `name === 'NotFoundError'`. */
function namedError(name: string, message: string): Error {
  if (typeof DOMException === 'function') return new DOMException(message, name);
  return Object.assign(new Error(message), { name });
}

function join(path: string, name: string): string {
  if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
    throw new TypeError(`Expected a single entry name, got "${name}"`);
  }
  return path ? `${path}/${name}` : name;
}

function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * The state shared by every handle of one opened CONNECT folder: the client, the folder id and one
 * cached tree. Own mutations drop the cache; otherwise it is reused for {@link TREE_TTL_MS}.
 */
export class ConnectFolderSession {
  /** The CONNECT implementations behind the startup seams (M9), shared by every handle. */
  readonly ops: ConnectFolderOps;
  private _tree: { value: ConnectTree; at: number } | null = null;
  private _pending: Promise<ConnectTree> | null = null;
  private _generation = 0;

  constructor(
    readonly client: ConnectFolderClient,
    readonly folderId: string,
    private readonly _now: () => number = () => Date.now(),
    /** Hash of the canonical path from CONNECT's list (E12); '' when unknown. */
    readonly canonicalPathKey = '',
  ) {
    this.ops = createConnectFolderOps(this);
  }

  /** The current tree (cached for {@link TREE_TTL_MS}). */
  async tree(): Promise<ConnectTree> {
    const cached = this._tree;
    if (cached && this._now() - cached.at < TREE_TTL_MS) return cached.value;
    if (this._pending) return this._pending;
    const generation = this._generation;
    const pending = this.client.tree(this.folderId).then(value => {
      if (generation === this._generation) this._tree = { value, at: this._now() };
      return value;
    }).finally(() => { if (this._pending === pending) this._pending = null; });
    this._pending = pending;
    return pending;
  }

  /** Drop the cached tree (after every own mutation). */
  invalidate(): void {
    this._tree = null;
    this._pending = null;
    this._generation++;
  }

  /**
   * Metadata of one path; null when it does not exist. The root always exists. An entry missing
   * from an incomplete tree is unknown, not absent: that is `TREE_INCOMPLETE`.
   */
  async stat(path: string): Promise<ConnectEntryStat | null> {
    if (path === '') return { kind: 'directory', size: 0, lastModified: Number.NaN };
    const tree = await this.tree();
    const entry = tree.entries.get(path);
    if (entry) return entry;
    if (!tree.complete) throw new ConnectFolderError('TREE_INCOMPLETE', 0);
    return null;
  }

  /** The direct children of a directory. Refuses an incomplete tree: a partial list is a wrong list. */
  async children(path: string): Promise<Array<[string, ConnectEntryStat]>> {
    const tree = await this.tree();
    if (!tree.complete) throw new ConnectFolderError('TREE_INCOMPLETE', 0);
    const out: Array<[string, ConnectEntryStat]> = [];
    for (const [entryPath, stat] of tree.entries) {
      if (parentOf(entryPath) !== path) continue;
      out.push([path ? entryPath.slice(path.length + 1) : entryPath, stat]);
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  }

  /** Write under an expectation; no expectation is refused before anything goes on the wire. */
  async write(path: string, body: Blob, expectation: ConnectWriteExpectation | undefined, signal?: AbortSignal): Promise<{ revision: string }> {
    if (!expectation) throw new ExpectationRequiredError();
    if (signal?.aborted) throw Object.assign(new Error('The write was aborted before its commit'), { name: 'AbortError', committed: false });
    invalidateConnectHashMemo(this.canonicalPathKey, this.folderId, path);
    try {
      return await this.client.write(this.folderId, path, body, expectation, signal);
    } finally {
      this.invalidate();
    }
  }

  async remove(path: string, expectation: ConnectWriteExpectation | undefined): Promise<void> {
    if (!expectation) throw new ExpectationRequiredError();
    invalidateConnectHashMemo(this.canonicalPathKey, this.folderId, path);
    try {
      await this.client.removeFile(this.folderId, path, expectation);
    } catch (error) {
      // Absent is the end state a delete wants.
      if (error instanceof ConnectFolderError && error.code === 'NOT_FOUND') return;
      throw error;
    } finally {
      this.invalidate();
    }
  }

  async readBlob(path: string, range?: { start: number; end: number }): Promise<Blob> {
    try {
      return await this.client.read(this.folderId, path, range);
    } catch (error) {
      if (error instanceof ConnectFolderError && error.code === 'NOT_FOUND') {
        throw namedError('NotFoundError', `${path} does not exist`);
      }
      throw error;
    }
  }

  async mkdir(path: string): Promise<void> {
    try {
      await this.client.mkdir(this.folderId, path);
    } finally {
      this.invalidate();
    }
  }

  async removeDir(path: string): Promise<void> {
    try {
      await this.client.removeDir(this.folderId, path);
    } catch (error) {
      if (error instanceof ConnectFolderError && error.code === 'NOT_EMPTY') {
        throw namedError('InvalidModificationError', `${path} is not empty`);
      }
      throw error;
    } finally {
      this.invalidate();
    }
  }
}

abstract class ConnectHandleBase {
  constructor(
    readonly session: ConnectFolderSession,
    /** Relative to the linked folder root; '' for the root. */
    readonly path: string,
    readonly name: string,
  ) {}

  /** Same linked folder and same relative path. */
  async isSameEntry(other: unknown): Promise<boolean> {
    return other instanceof ConnectHandleBase
      && other.session.folderId === this.session.folderId
      && other.path === this.path
      && other.kind === this.kind;
  }

  abstract readonly kind: 'file' | 'directory';

  async queryPermission(_opts?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState> {
    return 'granted';
  }

  async requestPermission(_opts?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState> {
    return 'granted';
  }
}

export class ConnectDirectoryHandle extends ConnectHandleBase {
  readonly kind = 'directory' as const;
  readonly [CONNECT_FOLDER]: ConnectFolderCapability;

  constructor(session: ConnectFolderSession, path: string, name: string) {
    super(session, path, name);
    const dirPath = path;
    this[CONNECT_FOLDER] = {
      folderId: session.folderId,
      canonicalPathKey: session.canonicalPathKey,
      path: dirPath,
      ops: session.ops,
      write: (filename, body, expectation, signal) => session.write(join(dirPath, filename), body, expectation, signal),
      remove: (filename, expectation) => session.remove(join(dirPath, filename), expectation),
      stat: async filename => {
        const stat = await session.stat(join(dirPath, filename));
        return stat && stat.kind === 'file' ? { size: stat.size, lastModified: stat.lastModified } : null;
      },
      readBlob: async filename => {
        try {
          return await session.readBlob(join(dirPath, filename));
        } catch (error) {
          if ((error as { name?: string })?.name === 'NotFoundError') return null;
          throw error;
        }
      },
    };
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<ConnectDirectoryHandle> {
    const target = join(this.path, name);
    const stat = await this.session.stat(target);
    if (stat?.kind === 'file') throw namedError('TypeMismatchError', `${target} is a file`);
    if (!stat) {
      if (!opts?.create) throw namedError('NotFoundError', `${target} does not exist`);
      await this.session.mkdir(target);
    }
    return new ConnectDirectoryHandle(this.session, target, name);
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<ConnectFileHandle> {
    const target = join(this.path, name);
    const stat = await this.session.stat(target);
    if (stat?.kind === 'directory') throw namedError('TypeMismatchError', `${target} is a directory`);
    // `create` does NOT create: an empty file would be a write without expectation. The file
    // appears when a conditioned write through the capability succeeds.
    if (!stat && !opts?.create) throw namedError('NotFoundError', `${target} does not exist`);
    return new ConnectFileHandle(this.session, target, name);
  }

  /**
   * Directories: empty ones only. A recursive delete would remove documents without the trash
   * (documents-projects 5) and is refused. Files: refused — a file delete needs an expectation and
   * goes through the capability's `remove()` (R3-2).
   */
  async removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void> {
    const target = join(this.path, name);
    const stat = await this.session.stat(target);
    if (!stat) throw namedError('NotFoundError', `${target} does not exist`);
    if (stat.kind === 'file') throw new ExpectationRequiredError();
    if (opts?.recursive) throw connectRawWriteRefusal('Deleting a folder with its contents');
    await this.session.removeDir(target);
  }

  async *entries(): AsyncGenerator<[string, ConnectDirectoryHandle | ConnectFileHandle]> {
    for (const [name, stat] of await this.session.children(this.path)) {
      const target = join(this.path, name);
      yield [name, stat.kind === 'directory'
        ? new ConnectDirectoryHandle(this.session, target, name)
        : new ConnectFileHandle(this.session, target, name)];
    }
  }

  async *keys(): AsyncGenerator<string> {
    for await (const [name] of this.entries()) yield name;
  }

  async *values(): AsyncGenerator<ConnectDirectoryHandle | ConnectFileHandle> {
    for await (const [, handle] of this.entries()) yield handle;
  }

  [Symbol.asyncIterator](): AsyncGenerator<[string, ConnectDirectoryHandle | ConnectFileHandle]> {
    return this.entries();
  }

  /** The browser API resolves a descendant to its path segments; same here, by path prefix. */
  async resolve(possibleDescendant: unknown): Promise<string[] | null> {
    if (!(possibleDescendant instanceof ConnectHandleBase)
      || possibleDescendant.session.folderId !== this.session.folderId) return null;
    const child = possibleDescendant.path;
    if (child === this.path) return [];
    const prefix = this.path ? `${this.path}/` : '';
    if (!child.startsWith(prefix)) return null;
    return child.slice(prefix.length).split('/');
  }
}

export class ConnectFileHandle extends ConnectHandleBase {
  readonly kind = 'file' as const;

  /** Metadata now, bytes on demand. Not a native `File`; see {@link ConnectLazyFile}. */
  async getFile(): Promise<ConnectLazyFile> {
    const stat = await this.session.stat(this.path);
    if (!stat) throw namedError('NotFoundError', `${this.path} does not exist`);
    if (stat.kind !== 'file') throw namedError('TypeMismatchError', `${this.path} is a directory`);
    return new ConnectLazyFile(this.session, this.path, this.name, stat.size, stat.lastModified);
  }

  /** Refused: a write needs an expectation, and that goes through the capability (§2.9). */
  async createWritable(): Promise<never> {
    throw new ExpectationRequiredError();
  }

  /** No rename/move over CONNECT in v1. */
  async move(): Promise<never> {
    throw connectRawWriteRefusal('Moving a file directly');
  }
}

/**
 * The `File`-like answer of `getFile()`: size, `lastModified` and name at once; bytes when asked.
 * `slice()` stays lazy and reads exactly its Range, which keeps a header scan at its header bytes.
 * Not a native `Blob` — whoever needs one (an object URL, a ZIP reader) asks the capability's
 * `readBlob()` or {@link materializeConnectBlob}.
 */
export class ConnectLazyFile {
  readonly [CONNECT_LAZY_BLOB] = true;
  readonly type: string;

  get relPath(): string { return this._path.replace(/\\/g, '/'); }
  get webkitRelativePath(): string { return this.relPath; }
  get [CONNECT_SOURCE]() {
    return this._range ? null : {
      folderId: this._session.folderId, relPath: this.relPath,
      size: this.size, lastModified: this.lastModified,
    };
  }

  constructor(
    private readonly _session: ConnectFolderSession,
    private readonly _path: string,
    readonly name: string,
    readonly size: number,
    readonly lastModified: number,
    private readonly _range?: { start: number; end: number },
    type = '',
  ) {
    this.type = type;
  }

  /** The bytes as a real Blob — the whole file, or this slice's Range. */
  materialize(): Promise<Blob> {
    return this._session.readBlob(this._path, this._range);
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return (await this.materialize()).arrayBuffer();
  }

  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await this.arrayBuffer());
  }

  async text(): Promise<string> {
    return (await this.materialize()).text();
  }

  stream(): ReadableStream<Uint8Array> {
    const read = () => this.materialize();
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(new Uint8Array(await (await read()).arrayBuffer()));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });
  }

  slice(start?: number, end?: number, contentType = ''): ConnectLazyFile {
    const from = sliceOffset(start, this.size, 0);
    const to = Math.max(from, sliceOffset(end, this.size, this.size));
    const offset = this._range?.start ?? 0;
    const type = /[^\x20-\x7e]/.test(contentType) ? '' : contentType.toLowerCase();
    return new ConnectLazyFile(this._session, this._path, this.name, to - from, this.lastModified,
      { start: offset + from, end: offset + to }, type);
  }
}

/** WebIDL [Clamp] long long, as Blob.slice declares it. */
function sliceOffset(value: number | undefined, size: number, fallback: number): number {
  if (value === undefined) return fallback;
  let integer = Number.isNaN(value) ? 0 : value;
  if (Number.isFinite(integer)) {
    const floor = Math.floor(integer);
    const diff = integer - floor;
    integer = diff < 0.5 ? floor : diff > 0.5 ? floor + 1 : (floor % 2 === 0 ? floor : floor + 1);
  }
  return integer < 0 ? Math.max(size + integer, 0) : Math.min(integer, size);
}

/** Open one linked folder as a directory handle. */
export function createConnectDirectoryHandle(
  client: ConnectFolderClient,
  folderId: string,
  name: string,
  opts: { canonicalPathKey?: string } = {},
): FileSystemDirectoryHandle {
  const session = new ConnectFolderSession(client, folderId, undefined, opts.canonicalPathKey ?? '');
  return new ConnectDirectoryHandle(session, '', name) as unknown as FileSystemDirectoryHandle;
}
