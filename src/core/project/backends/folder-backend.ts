// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * folder-backend — the File System Access implementation of
 * {@link ProjectBackend}.
 *
 * The read half is the former `FolderReadProvider` from `project-store.ts`,
 * **moved, not copied**. The write half is not new code either: this class
 * owns an `RVProjectFolderWriter` and delegates to it, so the RR1 filename
 * contract (`_checkPathOwnership` before every write and every delete) and
 * the RR3 write seams stay exactly where they were verified. Nothing here
 * writes a scene file directly.
 *
 * ## The writer is created in `activate()`, never in the constructor
 *
 * Workspace discovery constructs one of these per candidate folder. The
 * scene mutation bus is global and unscoped, so a writer per discovered
 * folder would mean every save landing in every folder. Construction is
 * therefore inert: no writer, no bus subscription, and every write method
 * throws. `activate()` is the single moment where that changes, and the
 * store guarantees only one backend is ever in that state.
 */

import {
  connectFolderOf,
  getOrCreateSubfolder,
  writeAborted,
} from '../../engine/rv-local-filesystem';
import { emitSceneMutation } from '../../hmi/scene/rv-scene-mutations';
import { readLocalInput, registerLocalInputUrl } from '../../engine/rv-script-trust';
import {
  atomicReplaceFile,
  readManifest,
  readSettingsFile,
  splitRelPath,
} from '../rv-project-storage';
import { assertReadableScenePath } from '../rv-legacy-format';
import {
  CONNECT_CONFIG_SUFFIX,
  MARKDOWN_FILE_SUFFIX,
  isProjectScriptPath,
} from '../rv-project-refs';
import {
  assertRevisionPrecondition,
  revisionOfBytes,
  type SceneRevision,
} from '../rv-scene-record';
import {
  RVProjectFolderWriter,
  type FolderWriterHost,
  type FolderWriterStatus,
  type FolderWriterStatusListener,
} from '../rv-project-folder-writer';
import {
  documentOfEntry,
  readDocuments,
  type DocumentStat,
} from '../rv-project-documents';
import { isPrivateSegment, isStagingPath } from '../rv-asset-identity';
import { invalidateHashMemo } from '../rv-project-hash-memo';
import {
  type RvDocumentEntry,
  type RvProject,
} from '../rv-project-types';
import {
  assertWritable,
  docPathOf,
  docRefOf,
  documentRecord,
  isInternalProjectPath,
  preconditionOf,
  WriteQueue,
  type DocRef,
  type DocumentRecord,
  type ProjectBackend,
  type ResolvedBackendBlob,
  type WriteDocumentOptions,
} from './project-backend';

// plan-2297 S1, decided by Thomas 2026-11-09: the CAS pre-write check reuses a cached revision while
// File.size + lastModified are unchanged (accepted residual risk: same size AND same mtime). Rollback:
// set trusted to false - the check then always hashes the stored file in full.
export const PRECONDITION_REVISION_CACHE = { trusted: true };

export interface FolderBackendOptions {
  /** Did the folder grant readwrite? A refusal degrades to read-only, never to a throw. */
  writable?: boolean;
  /** Stable backend id. Defaults to `folder:<dirname>`. */
  id?: string;
  /**
   * Everything the writer needs from its host. Absent for a discovered
   * (never-opened) backend — such a backend can be activated, but stays
   * non-writing, because there is no manifest to keep in sync.
   */
  writerHost?: FolderWriterHost;
  /** Test seam: shorten the coalescing window. */
  debounceMs?: number;
}

/** plan-2394 M6: the named error of an incomplete CONNECT tree (checked by name, no import). */
function isTreeIncomplete(error: unknown): boolean {
  const e = error as { name?: string; code?: string } | null;
  return e?.name === 'ConnectFolderError' && e.code === 'TREE_INCOMPLETE';
}

export class FolderBackend implements ProjectBackend {
  readonly kind = 'folder' as const;
  readonly id: string;

  private readonly _dir: FileSystemDirectoryHandle;
  private _writable: boolean;
  private _writerHost: FolderWriterHost | null;
  private readonly _debounceMs: number | undefined;

  private _writer: RVProjectFolderWriter | null = null;
  private _active = false;
  private _hasReadManifest = false;
  private _statusListeners = new Set<FolderWriterStatusListener>();
  /**
   * Serialises every write of THIS backend (plan-709 §2.2.1-3).
   *
   * The precondition below is a read-then-write, so it has a TOCTOU window by
   * construction. The queue closes that window for everything inside this tab;
   * a SECOND tab holding the same folder handle remains racy exactly as it is
   * today, and is documented as an accepted residual rather than claimed fixed.
   */
  private readonly _writes = new WriteQueue();
  /** Raw-byte revisions, reusable only while a fresh file stat still matches. */
  private readonly _revisions = new Map<string, {
    revision: SceneRevision;
    size: number;
    lastModified: number;
  }>();

  constructor(dir: FileSystemDirectoryHandle, opts: FolderBackendOptions = {}) {
    this._dir = dir;
    this._writable = opts.writable ?? false;
    this._writerHost = opts.writerHost ?? null;
    this._debounceMs = opts.debounceMs;
    this.id = opts.id ?? `folder:${dir.name ?? 'unnamed'}`;
  }

  get writable(): boolean { return this._writable; }
  get isActive(): boolean { return this._active; }
  get hasReadManifest(): boolean { return this._hasReadManifest; }
  /** The open folder handle — the store still needs it for the manifest write. */
  get directory(): FileSystemDirectoryHandle { return this._dir; }
  /** Diagnostics and tests: is a writer in service? */
  get hasWriter(): boolean { return this._writer !== null; }

  /**
   * Install the writer host after construction.
   *
   * Discovery has no host to give; the store does. Setting it while active
   * is refused rather than silently ignored — swapping the manifest source
   * under a running writer is how a write ends up in the wrong project.
   */
  setWriterHost(host: FolderWriterHost | null): void {
    if (this._active) throw new Error('Cannot change the writer host of an active backend.');
    this._writerHost = host;
  }

  /** Reflect a late readwrite grant/refusal. Refused while active, same reason. */
  setWritable(writable: boolean): void {
    if (this._active) throw new Error('Cannot change writability of an active backend.');
    this._writable = writable;
  }

  // ─── Read ─────────────────────────────────────────────────────────────

  async readManifest(): Promise<RvProject | null> {
    const result = await readManifest(this._dir);
    if (result) this._hasReadManifest = true;
    return result?.project ?? null;
  }

  /**
   * Read one document body — bytes, manifest metadata, revision.
   *
   * The former `readScene` plus `readBlobBytes`, which on a folder backend were
   * always the same file read: one attached the manifest row and hashed the
   * bytes, the other threw both away. Reading a model now costs exactly what
   * reading a scene did and answers the same three questions, which is what
   * lets every caller hand the revision straight back to
   * {@link writeDocument}.
   *
   * A `.scene.json` path is refused before any I/O rather than parsed and
   * found wanting: the bytes of a JSON body are perfectly readable, so a
   * tolerant reader would hand back a "GLB" that only fails four layers later,
   * as a broken render instead of a sentence the user can act on.
   */
  async readDocument(ref: DocRef): Promise<DocumentRecord | null> {
    const relPath = docPathOf(ref);
    assertReadableScenePath(relPath);
    const meta = await this._entryForPath(relPath);
    const file = await this._fileAt(relPath);
    if (!file) return null;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readLocalInput(file));
    } catch (error) {
      this._revisions.delete(this._revisionKey(relPath));
      this._rethrowUnlessAbsent(error);
      return null;
    }
    // plan-2394 M7: on a CONNECT folder the metadata comes from a cached tree, the bytes from a
    // fresh read; the revision is the hash of exactly these bytes, never one cached against metadata.
    if (connectFolderOf(this._dir)) return documentRecord(bytes, { ...meta, path: relPath }, await revisionOfBytes(bytes));
    const revision = this._cachedRevision(relPath, file)
      ?? await revisionOfBytes(bytes);
    this._rememberRevision(relPath, file, revision);
    return documentRecord(bytes, { ...meta, path: relPath }, revision);
  }

  /**
   * A fresh file snapshot at a project-relative path, or null.
   *
   * Resolves the folder half segment by segment — see the note in
   * {@link writeDocument}. `readSceneGlbFile` does it in one `getDirectoryHandle`
   * call, which works for `scenes/` and for nothing deeper, and a document can
   * live anywhere in the tree since plan-716.
   */
  private async _fileAt(relPath: string): Promise<File | null> {
    const { folder, filename } = splitRelPath(relPath);
    const dir = folder ? await this._resolveDir(folder) : this._dir;
    if (!dir) {
      this._revisions.delete(this._revisionKey(relPath));
      return null;
    }
    try {
      return await (await dir.getFileHandle(filename)).getFile();
    } catch (error) {
      this._revisions.delete(this._revisionKey(relPath));
      this._rethrowUnlessAbsent(error);
      return null;
    }
  }

  /**
   * plan-2394 rework 2 (3a): on a CONNECT folder only a confirmed NotFound means "absent"; offline,
   * locked, denied or an incomplete tree propagate, so no caller removes a row for a file that may
   * still be there. A browser folder keeps reading every failure as absent, as before.
   */
  private _rethrowUnlessAbsent(error: unknown): void {
    if (connectFolderOf(this._dir) && (error as { name?: string } | null)?.name !== 'NotFoundError') throw error;
  }

  private _revisionKey(relPath: string): string {
    const { folder, filename } = splitRelPath(relPath);
    return folder ? `${folder}/${filename}` : filename;
  }

  private _cachedRevision(relPath: string, file: File): SceneRevision | undefined {
    const key = this._revisionKey(relPath);
    const known = this._revisions.get(key);
    if (known && known.size === file.size && known.lastModified === file.lastModified) {
      return known.revision;
    }
    this._revisions.delete(key);
    return undefined;
  }

  private _rememberRevision(relPath: string, file: File, revision: SceneRevision): void {
    const key = this._revisionKey(relPath);
    // Missing/invalid metadata cannot justify skipping a content hash.
    if (!Number.isFinite(file.size) || file.size < 0
      || !Number.isFinite(file.lastModified) || file.lastModified < 0) {
      this._revisions.delete(key);
      return;
    }
    this._revisions.set(key, { revision, size: file.size, lastModified: file.lastModified });
  }

  readSettings(relPath?: string): Promise<unknown | null> {
    return readSettingsFile(this._dir, relPath);
  }

  // ─── Listing ──────────────────────────────────────────────────────────

  /** File extensions the library layer understands. */
  private static readonly ASSET_EXTENSIONS = ['.glb', '.gltf', '.splat', '.ksplat', '.ply'];

  /**
   * Every asset file under `root`, recursively, as manifest paths.
   *
   * Depth-first and sorted, so a library's folder structure survives as the
   * collection chips the provider derives from it. A missing root is normal.
   */
  private async _walkAssets(root: string): Promise<string[]> {
    return this._walkMatching(root, lower =>
      FolderBackend.ASSET_EXTENSIONS.some(ext => lower.endsWith(ext)));
  }

  /** The one recursive walk — `matches` gets the LOWERCASED file name. */
  private async _walkMatching(
    root: string,
    matches: (lowerName: string) => boolean,
  ): Promise<string[]> {
    const dir = await this._resolveDir(root);
    if (!dir) return [];
    // The empty root is the project itself — its files are paths with no
    // folder half, not paths starting with a slash.
    const prefix = root === '' ? '' : `${root}/`;
    const out: string[] = [];
    const subdirs: string[] = [];
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') {
          // `.thumbnails` and friends are sidecars, not assets — the one
          // dot-segment rule, imported rather than restated (plan-744).
          if (!isPrivateSegment(name)) subdirs.push(`${prefix}${name}`);
          continue;
        }
        if (matches(name.toLowerCase())) {
          out.push(`${prefix}${name}`);
        }
      }
    } catch (error) {
      // plan-2394 M6: an incomplete CONNECT tree is a named failure, never an empty listing.
      // Rework 2: a CONNECT that stopped answering mid-walk is named too, never a partial listing.
      if (isTreeIncomplete(error) || (error as { code?: string } | null)?.code === 'OFFLINE') throw error;
      return out.sort();
    }
    out.sort();
    for (const sub of subdirs.sort()) out.push(...await this._walkMatching(sub, matches));
    return out;
  }

  /** Walk a slash-separated folder path down from the project root. */
  /** {@link _resolveDir}, creating each missing segment as it goes. */
  private async _createDir(folder: string): Promise<FileSystemDirectoryHandle> {
    let dir: FileSystemDirectoryHandle = this._dir;
    for (const segment of folder.split('/').filter(Boolean)) {
      dir = await getOrCreateSubfolder(dir, segment);
    }
    return dir;
  }

  private async _resolveDir(folder: string): Promise<FileSystemDirectoryHandle | null> {
    let dir: FileSystemDirectoryHandle = this._dir;
    for (const segment of folder.split('/').filter(Boolean)) {
      try {
        dir = await dir.getDirectoryHandle(segment);
      } catch (error) {
        this._rethrowUnlessAbsent(error);
        return null;
      }
    }
    return dir;
  }

  /**
   * The one list (plan-413 §2.4) — ONE walk of the whole project tree, ONE row
   * shape (plan-744 F2).
   *
   * This used to be composed from three section listings, which made the folder
   * layout a type system through the back door: scenes were manifest-driven,
   * `models/` and `library/` were each walked separately, and a GLB anywhere
   * else — the project root included — existed on disk and in the manifest yet
   * fell out of the list on every rescan. plan-716/717 replaced the three walks
   * with this one; plan-744 removed the last of the old shape, the
   * **re-bucketing** that still ran the scan's paths back through
   * `sectionOfDocument` only to hand three arrays to `documentsFromLists`
   * and get one list back. Nothing downstream could tell the difference, which
   * is the whole point: the bucket never survived the trip.
   *
   * So a row is built where it is found, from the file and the manifest row
   * that claims its path, and `imports/` is the one folder the walk enters and
   * the listing skips — it is a staging area for bytes on their way in, not a
   * place documents live.
   *
   * The manifest's `documents[]` stays the metadata overlay — it is where the
   * classification cache lives — but it never adds an entry the folder does
   * not have, because a document with no bytes is a phantom. That phantom rule
   * covers scenes too: a scene row whose body is gone is a card that opens
   * to nothing, and listing it was the old split's bug, not its feature.
   */
  async listDocuments(): Promise<RvDocumentEntry[]> {
    const manifest = await this.readManifest();
    const declared = readDocuments(manifest) ?? [];
    const declaredByPath = new Map(declared.map(d => [d.path, d] as const));
    const out: RvDocumentEntry[] = [];
    for (const path of await this._walkAssets('')) {
      if (isStagingPath(path)) continue;
      const row = declaredByPath.get(path);
      // The merge `documentsFromLists` used to do, inline and without the
      // detour: the manifest row wins on everything it carries, the lift
      // supplies the id and name it may be missing, and `classification` is
      // pinned to the row because the lift does not compute one.
      const base = documentOfEntry(row ?? { path });
      out.push(row ? { ...row, ...base, classification: row.classification } : base);
    }
    return out;
  }

  /**
   * Every `*.connect.json` under the project root — by ENDING, not by folder
   * (see the interface). The walk includes `connect/`, which the asset walk
   * also enters but never matches anything in.
   */
  async listConnectConfigs(): Promise<string[]> {
    return this._walkMatching('', lower => lower.endsWith(CONNECT_CONFIG_SUFFIX));
  }

  /** Every Markdown file under the project root — see the interface. */
  async listKnowledgeFiles(): Promise<string[]> {
    return this._walkMatching('', lower => lower.endsWith(MARKDOWN_FILE_SUFFIX));
  }

  /**
   * Every bindable project script (plan-479 Phase 1) — see the interface.
   *
   * Filtered off the FULL walk rather than off `_walkMatching`, because the
   * classification is folder AND ending and `_walkMatching`'s predicate only
   * ever sees the file NAME. One traversal either way; the dashboard does not
   * call this at all (it classifies `listAllFiles` once, in
   * `classifyProjectFiles`), so this exists for the backends and callers that
   * ask per ending.
   */
  async listProjectScripts(): Promise<string[]> {
    return (await this.listAllFiles()).filter(isProjectScriptPath);
  }

  /**
   * EVERY file under the project root, internals excluded (plan-445 F1).
   *
   * The same `_walkMatching` the two listings above run, with the predicate
   * opened up: a catch-all instead of an ending. That is the whole difference,
   * and it is what lets the dashboard replace two walks with one — the by-ending
   * split happens afterwards, on the paths, in `classifyProjectFiles`.
   *
   * The filter runs on the PATH, not on the file name the walk matches with:
   * `thumbnails/x.png` is internal because of its folder, and the predicate
   * never sees a folder. (Dot-directories are skipped by the walk itself, so
   * that clause of the rule is enforced twice — cheaply, and in the direction
   * that fails safe.)
   */
  async listAllFiles(): Promise<string[]> {
    const all = await this._walkMatching('', () => true);
    return all.filter(path => !isInternalProjectPath(path));
  }

  async listFolders(): Promise<string[]> {
    const folders: string[] = [];
    const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      for await (const [name, handle] of dir.entries()) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind !== 'directory' || isInternalProjectPath(path)) continue;
        folders.push(path);
        await walk(handle as FileSystemDirectoryHandle, path);
      }
    };
    await walk(this._dir, '');
    return folders.sort();
  }

  async deleteEmptyFolder(relPath: string): Promise<void> {
    assertWritable(this);
    const parts = relPath.split('/');
    if (parts.some(p => !p || p === '.' || p === '..' || /[\\:]/.test(p))
      || isInternalProjectPath(relPath)) throw new Error('Invalid project folder.');
    const name = parts.pop()!;
    let parent = this._dir;
    try {
      for (const part of parts) parent = await parent.getDirectoryHandle(part);
      // Verify the entry is a directory before attempting removal.
      const dir = await parent.getDirectoryHandle(name);
      for await (const _entry of dir.entries()) {
        throw new Error('This folder is not empty. Delete its contents first.');
      }
      await parent.removeEntry(name, { recursive: false });
    } catch (error) {
      if ((error as { name?: string }).name !== 'NotFoundError') throw error;
    }
  }

  /** Real `(size, mtime)` for every stored document. See the interface. */
  async statDocuments(): Promise<DocumentStat[]> {
    // The same one walk the listing uses: a stat for every file that exists,
    // which is the only kind of stat there is.
    const paths = await this._walkAssets('');

    const out: DocumentStat[] = [];
    for (const path of paths) {
      const { folder, filename } = splitRelPath(path);
      const dir = folder ? await this._resolveDir(folder) : this._dir;
      if (!dir) continue;
      try {
        const file = await (await dir.getFileHandle(filename)).getFile();
        out.push({ path, size: file.size, mtime: file.lastModified });
      } catch (error) {
        // Gone, or unreadable. No stat means "not scannable", which leaves the
        // manifest entry alone — the honest answer for a file we cannot see.
        if (isTreeIncomplete(error)) throw error;
      }
    }
    return out;
  }

  // ─── Lifecycle (§2.2.1b) ──────────────────────────────────────────────

  async activate(): Promise<void> {
    if (this._active) return;
    this._active = true;
    if (!this._writable || !this._writerHost) return;   // active but non-writing
    const writer = new RVProjectFolderWriter(this._writerHost, this._debounceMs);
    for (const l of this._statusListeners) writer.onStatus(l);
    writer.start();
    this._writer = writer;
  }

  async deactivate(): Promise<void> {
    if (!this._active) return;
    this._active = false;
    const writer = this._writer;
    this._writer = null;
    if (!writer) return;
    try {
      await writer.flush();
    } catch { /* the status already carries the failure */ }
    writer.dispose();
  }

  // ─── Write (delegated — see the file header) ──────────────────────────

  /**
   * Write one document body into the project folder, under a precondition.
   *
   * ## Why this does *not* go through `RVProjectFolderWriter`
   *
   * The file header says scene writes are delegated to the writer, and for
   * the manifest they still are — the writer is what carries the RR1
   * ownership check and the debounce that keeps a save from writing the file
   * five times a second. But the writer is driven by the scene **mutation
   * bus**, whose events carry an `RvScene`, and its whole reason for existing
   * is to serialise that object. A byte body is not derivable from it.
   *
   * Rather than push bytes through a bus that speaks op-logs, the body path is
   * direct and keeps the two guarantees the writer would have provided:
   * `_assertPathMatchesEntry` is the RR1 check, unchanged, and
   * `writeSceneGlbFile` is atomic. What it does not keep is the debounce —
   * that belongs on the *caller* side, because a compare-and-swap write cannot
   * be coalesced by something that does not know which revision each queued
   * version was based on.
   *
   * ## What plan-736 changed here
   *
   * `writeBlob` used to sit beside this with a *conditional* precondition and a
   * non-atomic `writeBlobFile`. Both differences are gone: every document is
   * written through the atomic replace, and every write states its expectation.
   * The read that the precondition costs is the price scenes have always paid;
   * `'any'` is still available for a caller that genuinely has nothing to
   * compare against, and it skips the read exactly as before.
   *
   * `relPath` is validated rather than obeyed: a path owned by another
   * document is refused here, which is cheaper than discovering it after the
   * file is gone.
   */
  async writeDocument(
    ref: DocRef,
    bytes: Uint8Array,
    opts: WriteDocumentOptions,
  ): Promise<{ revision: SceneRevision }> {
    assertWritable(this);
    const { path: relPath, id, meta } = docRefOf(ref);
    // A caller that hands over a row hands over its id with it — see the same
    // guard, with the same words and the same reasoning, in `BrowserBackend`.
    if (meta && !meta.id) throw new Error('writeScene needs meta.id.');
    // The RR1 collision guard, now for every document rather than for scenes
    // only. A caller that does not know its id cannot be checked — which is the
    // same position `writeBlob` left every asset write in, so this is strictly
    // more protection than before, never less.
    const ownId = meta?.id ?? id;
    if (ownId) this._assertPathMatchesEntry(relPath, ownId);
    const { folder, filename } = splitRelPath(relPath);
    const expected = preconditionOf(opts.expectedRevision);

    // CONNECT overwrites; only a caller requiring a new target uses create (E26).
    const connect = connectFolderOf(this._dir);
    if (connect) {
      return this._writes.run(async () => {
        if (opts.signal?.aborted) throw writeAborted();
        this._revisions.delete(this._revisionKey(relPath));
        return connect.ops.writeDocument(relPath, bytes, opts.expectedRevision, opts.signal);
      });
    }

    return this._writes.run(async () => {
      // plan-2229: a write aborted while it waited in the queue touches
      // nothing — not even the precondition read or `_createDir` below.
      if (opts.signal?.aborted) throw writeAborted();
      // Read-before-write: the stored revision is the only thing that can tell
      // us somebody edited this file in the folder since we last looked. On the
      // queue, so a write already accepted cannot land between this read and
      // the write below. Skipped entirely for `'any'`, which is what makes an
      // unconditional overwrite skip the precondition read.
      if (expected !== undefined) {
        const actual = await this._blobRevision(relPath);
        if (actual === null && expected !== null) await (await import('../rv-project-folder-error')).assertProjectFolderAvailable(this);
        assertRevisionPrecondition(relPath, expected, actual);
      }
      // AFTER the precondition, deliberately: `_createDir` creates, and a
      // refused write must not leave an empty directory behind as its trace.
      //
      // Segment by segment, for the same reason `readDocumentUrl` resolves that
      // way: `getDirectoryHandle` takes ONE name, and `library/Custom` is not a
      // directory called "library/Custom" — it is two lookups. Handing the whole
      // string to the real API throws; handing it to a Map-shaped test double
      // quietly "works", which is how a nested path can look tested and still be
      // unreachable on disk. (`writeSceneGlbFile` resolves the one-shot way and
      // was only ever given the single-segment `scenes/`, which is why the bug
      // it carries has never fired.)
      const dir = folder ? await this._createDir(folder) : this._dir;
      // A failed/rolled-back write may change the stat, so retire the old entry
      // before touching the file. Cache only the stat observed after commit.
      this._revisions.delete(this._revisionKey(relPath));
      await invalidateHashMemo(this._dir, relPath);
      await atomicReplaceFile(
        dir,
        filename,
        new Blob([bytes as unknown as BlobPart], { type: 'model/gltf-binary' }),
        // Checked once more right before the swap file commits (see writeBlobFile).
        opts.signal,
      );
      let file: File | null = null;
      try {
        file = await (await dir.getFileHandle(filename)).getFile();
      } catch {
        // The write succeeded; a failed stat only forfeits the cache shortcut.
      }
      const revision = await revisionOfBytes(bytes);
      if (file?.size === bytes.byteLength) this._rememberRevision(relPath, file, revision);
      return { revision };
    });
  }

  /**
   * Delete one document body.
   *
   * Direct rather than through the mutation bus: the writer would have to
   * derive the filename from the document id, and the manifest path is the
   * only thing that actually knows it. The bus still hears about it when a row
   * owns the path, so the writer retires that row.
   *
   * ## Why the "no manifest entry owns this" refusal is gone
   *
   * `deleteScene` used to throw for an unowned path while `deleteBlob`, one
   * screen down, deleted it without a word. That was not two policies; it was
   * the `section` split showing through on the delete path. Tolerance wins
   * because it is the one of the two that is idempotent: the caller's intent
   * ("this must not be there") is already satisfied by a file that is not
   * there, and R2 — never tidy away what nobody asked about — is a rule about
   * the *writer's* own sweeps, not about an explicit delete.
   */
  async deleteDocument(ref: DocRef): Promise<void> {
    assertWritable(this);
    const relPath = docPathOf(ref);
    const id = docRefOf(ref).id ?? this._entryIdForPath(relPath);
    const { folder, filename } = splitRelPath(relPath);
    // CONNECT deletes deliberately, like a browser folder; failures still propagate.
    const connect = connectFolderOf(this._dir);
    if (connect) {
      await this._writes.run(async () => {
        this._revisions.delete(this._revisionKey(relPath));
        await connect.ops.deleteDocument(relPath);
      });
      if (id) emitSceneMutation({ type: 'delete', id });
      return;
    }
    await this._writes.run(async () => {
      this._revisions.delete(this._revisionKey(relPath));
      await invalidateHashMemo(this._dir, relPath);
      try {
        // Segment by segment, like every other path resolution here.
        const dir = folder ? await this._resolveDir(folder) : this._dir;
        if (!dir) return;            // the folder never existed — already gone
        await dir.removeEntry(filename);
      } catch {
        // Already gone — the desired end state.
      }
    });
    if (id) emitSceneMutation({ type: 'delete', id });
  }

  /** SHA-256 of what is stored at `relPath`, or null when nothing is. */
  private async _blobRevision(relPath: string): Promise<SceneRevision | null> {
    try {
      const file = await this._fileAt(relPath);
      if (!file) return null;
      const known = PRECONDITION_REVISION_CACHE.trusted
        ? this._cachedRevision(relPath, file) : undefined;
      if (known) return known;
      const revision = await revisionOfBytes(await file.arrayBuffer());
      this._rememberRevision(relPath, file, revision);
      return revision;
    } catch {
      this._revisions.delete(this._revisionKey(relPath));
      return null;                     // no such file — "this is new" holds
    }
  }

  async readDocumentUrl(ref: DocRef): Promise<ResolvedBackendBlob | null> {
    const { folder, filename } = splitRelPath(docPathOf(ref));
    // `folder` can be several segments deep (`models/library/PalletHandling`),
    // and `getDirectoryHandle` takes ONE name — a slashed string is not a
    // directory called "a/b", it is a lookup that always fails.
    const dir = folder ? await this._resolveDir(folder) : this._dir;
    if (!dir) return null;
    let file: Blob;
    try {
      // plan-2394 §2.9 seam "content as a Blob": an object URL needs a real Blob, which a CONNECT
      // folder fetches; a browser handle's `File` already is one.
      const connect = connectFolderOf(dir);
      const blob = connect ? await connect.readBlob(filename) : await (await dir.getFileHandle(filename)).getFile();
      if (!blob) return null;
      file = blob;
    } catch {
      return null;
    }
    const url = URL.createObjectURL(file);
    const unmark = registerLocalInputUrl(url);
    return { url, release: () => { unmark(); URL.revokeObjectURL(url); } };
  }

  /**
   * The lazy half of {@link readDocumentUrl} (plan-751).
   *
   * Returns the `File` itself rather than an object URL. A `File` IS a `Blob`,
   * and — unlike a blob URL put through `fetch().blob()` — it is still a handle
   * to the file on disk: `slice(a, b)` reads that range and nothing else. A
   * header scan over a folder of GLBs therefore costs its headers instead of
   * its bytes, which is what makes a project on a network share openable.
   *
   * No `release()` to mirror: nothing was allocated, so there is nothing to
   * revoke. That asymmetry is deliberate and is why this is a second method
   * instead of a flag on the first one.
   */
  async readDocumentBlob(ref: DocRef): Promise<Blob | null> {
    const { folder, filename } = splitRelPath(docPathOf(ref));
    const dir = folder ? await this._resolveDir(folder) : this._dir;
    if (!dir) return null;
    try {
      return await (await dir.getFileHandle(filename)).getFile();
    } catch {
      return null;
    }
  }

  async flush(): Promise<void> {
    await this._writes.drain();
    await this._writer?.flush();
  }

  // ─── Writer status pass-through ───────────────────────────────────────

  getStatus(): FolderWriterStatus | undefined {
    return this._writer?.getStatus();
  }

  /** Subscribe to writer status. Survives activate/deactivate cycles. */
  onStatus(listener: FolderWriterStatusListener): () => void {
    this._statusListeners.add(listener);
    const off = this._writer?.onStatus(listener);
    return () => {
      this._statusListeners.delete(listener);
      off?.();
    };
  }

  /** Emit a mutation the writer will pick up. Used by the store's own seams. */
  notifyMutation(...args: Parameters<typeof emitSceneMutation>): void {
    emitSceneMutation(...args);
  }

  // ─── Internals ────────────────────────────────────────────────────────

  private _requireWriter(): RVProjectFolderWriter {
    if (!this._writer) {
      throw new Error(`Backend "${this.id}" has no writer — activate it with a writer host first.`);
    }
    return this._writer;
  }

  private _manifest(): RvProject | null {
    try {
      return this._writerHost?.getManifest() ?? null;
    } catch {
      return null;
    }
  }

  // The three helpers below read the ONE document list, not the scenes
  // projection. They used to consult `sceneDocumentsOf`, which made the RR1
  // collision guard, the delete-ownership check and the meta lookup silently
  // blind for any document outside `scenes/` — a hole that only opened up once
  // documents could legitimately live anywhere in the project tree.

  private _entryIdForPath(relPath: string): string | null {
    return (readDocuments(this._manifest()) ?? []).find(e => e.path === relPath)?.id ?? null;
  }

  /**
   * Manifest metadata for a scene path, for {@link SceneRecord.meta}.
   *
   * Prefers the writer host's in-memory manifest (no I/O, and the version the
   * rest of the store is already working against) and only reads `project.json`
   * when there is none — which is the discovered/read-only case, where a
   * body read is rare enough that one small JSON read does not matter.
   *
   * A path the manifest does not know is **not** an error: an id is never
   * invented from a filename here, because a wrong id is worse than a missing
   * one — it would make the record claim to be a scene it is not.
   */
  private async _entryForPath(relPath: string): Promise<Partial<RvDocumentEntry>> {
    const fromHost = (readDocuments(this._manifest()) ?? []).find(e => e.path === relPath);
    if (fromHost) return fromHost;
    let onDisk: RvDocumentEntry | undefined;
    try {
      onDisk = (readDocuments(await this.readManifest()) ?? []).find(e => e.path === relPath);
    } catch {
      onDisk = undefined;
    }
    return onDisk ?? {};
  }

  private _assertPathMatchesEntry(relPath: string, id: string): void {
    const owner = (readDocuments(this._manifest()) ?? []).find(e => e.path === relPath);
    // An unknown path is a *new* scene — legitimate. A path owned by someone
    // else is the RR1 collision, and refusing it here is cheaper than
    // discovering it after the file is gone.
    if (owner && owner.id !== id) {
      throw new Error(`"${relPath}" belongs to scene ${owner.id}, not ${id}.`);
    }
  }
}
