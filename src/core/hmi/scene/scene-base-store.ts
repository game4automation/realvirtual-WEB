// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * scene-base-store — the bytes of a base-switch marker, stored ONCE, and the
 * small draft record that names them (plan-2492 Phase 2 step 2).
 *
 * ## Why
 *
 * After "integrate reference" the effective base of a document is the bytes of
 * the last marker in its op log (`scene-base-switch.ts`). The draft autosave
 * used to bake those bytes with the ops after the marker and write the whole
 * body every time: 97 MB and 1.3 s per run on the measured hall. Now the marker
 * bytes are written once into the body store, and the draft slot holds a
 * **delta record**: a reference to that base entry plus the ops after it. No
 * bake runs in the autosave.
 *
 * ## The key space
 *
 * `draft/~base/<encoded draft key>/<encoded marker op id>` — see
 * `baseSlotPrefix` in `rv-scene-glb-io.ts`. Under `draft/`, so every reader
 * that keeps drafts out of the project folder, the migration and the document
 * list keeps these out too; the bytes are content-addressed like every body.
 *
 * ## The record
 *
 * The record carries an ordinary {@link RvDocumentDraft} (the existing op-draft
 * form) whose `bytesCache` stamp names the BASE ENTRY: slot, revision (the
 * sha256 of its bytes) and floor 0, because the entry holds none of the
 * record's ops. {@link decideDocumentRecovery} then answers "may these bytes
 * serve as the replay base" with the one rule it already has. Around it sit the
 * marker's op id and how many leading ops are at or below the undo floor.
 *
 * ## Recovery
 *
 * Opening a document whose draft slot holds a record: read the base entry,
 * check its pointer against the stamp AND hash the bytes that were read, then
 * load those bytes with the record's ops folded on top (the measured way of a
 * marker undo). The marker itself is not in the restored log: its bytes are the
 * root the log starts on. A missing or altered base entry is never guessed
 * around: the record is set aside like a stale draft, a problem is reported and
 * the document opens from its file.
 *
 * ## Clean-up
 *
 *  - dropping a draft slot drops its base entries (`dropSceneGlbBody`): save,
 *    discard, delete, replace;
 *  - a marker that is in neither the log nor the redo branch loses its entry
 *    (`SceneBaseSwitch.reconcile`);
 *  - entries nothing names (a crash between two steps) are removed on the next
 *    open of the document ({@link sweepOrphanBases}): kept are only the entry
 *    the live draft record names and those named by set-aside records. The same
 *    exception holds for every drop above: a draft that was set aside stays
 *    restorable.
 *
 * Loaded on first use; nothing here is on the start path.
 */

import type { RvOp } from '../../ops/rv-unified-ops';
import { rootFrame, toDocumentDraft, unknownOpKinds, type RvDocumentDraft } from '../../ops/rv-document-drafts';
import { decideDocumentRecovery } from '../../ops/rv-document-recovery';
import { sha256 } from '../../engine/rv-sha256';
import { clearProblem, reportProblem } from '../problems-store';
import { isBaseSwitchOp, opsAfterBaseSwitch } from './rv-scene-edits';
import { recordIntegrationBase } from '../../engine/rv-integration-base-origin';

type GlbIo = typeof import('./rv-scene-glb-io');
/** The body IO as the store needs it. A test double may lack the newer parts. */
export type BaseStoreIo = Pick<GlbIo, 'readSceneGlbBody' | 'writeSceneGlbBody' | 'dropSceneGlbBody'> & Partial<GlbIo>;

export const DRAFT_DELTA_FORMAT = 'rv-draft-delta';
export const DRAFT_DELTA_VERSION = 1;
/**
 * A delta record above this size is no longer "small": the autosave bakes the
 * body instead. The same number as `DRAFT_RECORD_MAX_BYTES` in the body IO (not
 * imported: that module is loaded lazily and replaced by partial doubles in
 * tests); a test pins the two together.
 */
export const DRAFT_DELTA_MAX_BYTES = 4 * 1024 * 1024;

/** Problem codes of this module — for the Problems panel and for tests. */
export const PROBLEM_AUTOSAVE_FULL_DOCUMENT = 'autosave-full-document';
export const PROBLEM_DRAFT_BASE_MISSING = 'draft-base-missing';
export const PROBLEM_INTEGRATE_UNDO_UNAVAILABLE = 'integrate-undo-unavailable';

/** The base entry a draft record stands on. */
export interface DraftBaseRef {
  slot: string;
  /** sha256 of the entry's bytes — its revision in the body store. */
  sha256: string;
  /** Op id of the marker whose bytes these are. */
  markerOpId: string;
}

/** What a draft slot holds instead of a baked body once a marker owns the base. */
export interface DraftDeltaRecord {
  format: typeof DRAFT_DELTA_FORMAT;
  version: typeof DRAFT_DELTA_VERSION;
  base: DraftBaseRef;
  /** How many leading ops of `draft.ops` are at or below the undo floor (already saved). */
  baseline: number;
  /** The ops after the base, in the existing op-draft form; `bytesCache` names the base entry. */
  draft: RvDocumentDraft;
}

/** One stored base entry, as the session that wrote it knows it. */
export interface StoredBase { slot: string; sha256: string; size: number }

function reportWarning(id: string, code: string, title: string, detail: string): void {
  try {
    reportProblem({ id, code, severity: 'warning', title, detail });
  } catch { /* a problem that cannot be shown must not break the work it is about */ }
}

/** Report that the base of a draft could not be stored: the autosave bakes the whole document. */
function reportFullDocumentAutosave(draftSlot: string, name: string, reason: string): void {
  reportWarning(
    `${PROBLEM_AUTOSAVE_FULL_DOCUMENT}:${draftSlot}`, PROBLEM_AUTOSAVE_FULL_DOCUMENT,
    'Autosave writes the whole document',
    `The state after integrating could not be stored once for "${name}" (${reason}). `
      + 'Unsaved changes are still kept, but every autosave writes the complete document, which is slow on large scenes. Save the document to end this.',
  );
}

/** Report a refused undo of an integration (the base before it is not held any more). */
export function reportUndoUnavailable(markerOpId: string, reason: string): void {
  reportWarning(
    `${PROBLEM_INTEGRATE_UNDO_UNAVAILABLE}:${markerOpId}`, PROBLEM_INTEGRATE_UNDO_UNAVAILABLE,
    'This integration cannot be undone',
    `Undo was refused: ${reason} Save the document, or discard the unsaved changes to go back to the file.`,
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function hex(buffer: ArrayBuffer): string {
  let out = '';
  for (const b of new Uint8Array(buffer)) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Does `io` offer everything a base entry needs? (A partial test double does not.) */
function usable(io: BaseStoreIo): io is BaseStoreIo & Pick<GlbIo, 'baseSlotFor' | 'baseSlotPrefix' | 'listBaseSlots' | 'sceneGlbBodyPointer' | 'sceneGlbBodyStored'> {
  return !!(io.baseSlotFor && io.baseSlotPrefix && io.listBaseSlots && io.sceneGlbBodyPointer && io.sceneGlbBodyStored);
}

// ─── The record ─────────────────────────────────────────────────────────

/** Is this a GLB container (`glTF` magic)? Everything else in a draft slot is a record. */
export function isGlbBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46;
}

export function encodeDraftDelta(record: DraftDeltaRecord): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(record));
}

/** The record in `bytes`, or null when they are not a well-formed one. */
export function decodeDraftDelta(bytes: Uint8Array): DraftDeltaRecord | null {
  if (isGlbBytes(bytes) || bytes.byteLength > DRAFT_DELTA_MAX_BYTES) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<DraftDeltaRecord> | null;
    if (!parsed || parsed.format !== DRAFT_DELTA_FORMAT || parsed.version !== DRAFT_DELTA_VERSION) return null;
    const base = parsed.base;
    if (!base || typeof base.slot !== 'string' || typeof base.sha256 !== 'string' || typeof base.markerOpId !== 'string') return null;
    if (!parsed.draft || !Array.isArray(parsed.draft.ops)) return null;
    return { ...(parsed as DraftDeltaRecord), baseline: Math.max(0, Math.min(Number(parsed.baseline) || 0, parsed.draft.ops.length)) };
  } catch {
    return null;
  }
}

// ─── Base entries of one session ────────────────────────────────────────

/** What a {@link SceneBaseStore} needs from its owner. */
export interface SceneBaseStoreHost {
  io(): Promise<BaseStoreIo>;
  /** The draft slot of the open workspace, or null (none, or transient). */
  draftSlot(): string | null;
  name(): string;
  /** An entry was stored or a store attempt failed. */
  onSettled(): void;
}

/**
 * The base entries the open document's markers have in the body store. A
 * registry of what THIS session stored, checked against the pointer whenever it
 * matters; the store itself can change underneath (a save drops the entries,
 * another tab's open may sweep them).
 */
export class SceneBaseStore {
  /** Marker op id → its stored entry. */
  readonly entries = new Map<string, StoredBase>();
  /** Markers whose bytes could not be stored: the autosave bakes while one is the base. */
  readonly failed = new Set<string>();
  /** The draft slot the entries belong to. */
  key: string | null = null;
  /** How many base bodies this session wrote (diagnostics, tests). */
  writes = 0;
  private io: BaseStoreIo | null = null;
  private readonly pending = new Map<string, Promise<StoredBase | null>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: SceneBaseStoreHost) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Is a stored entry known for `markerOpId` (and, once the IO is loaded, still pointed at)? */
  has(markerOpId: string): boolean {
    const entry = this.entries.get(markerOpId);
    if (!entry) return false;
    const pointer = this.io?.sceneGlbBodyPointer?.(entry.slot);
    if (this.io?.sceneGlbBodyPointer && pointer?.sha !== entry.sha256) {
      this.entries.delete(markerOpId);
      return false;
    }
    return true;
  }

  sizeOf(markerOpId: string): number { return this.entries.get(markerOpId)?.size ?? 0; }

  /**
   * Store the bytes of `markerOpId` once. Resolves with the entry, or null when
   * the store cannot hold it (no OPFS, quota, a partial IO) — reported once as a
   * problem; the integration itself never fails on it.
   */
  persist(markerOpId: string, bytes: ArrayBuffer): Promise<StoredBase | null> {
    if (this.has(markerOpId)) return Promise.resolve(this.entries.get(markerOpId)!);
    if (this.failed.has(markerOpId)) return Promise.resolve(null);
    const running = this.pending.get(markerOpId);
    if (running) return running;
    const key = this.host.draftSlot();
    // `onSettled` runs INSIDE the queued step: what it queues in turn (drops of
    // entries the new one pushed out) is then part of what `settled()` waits for.
    const run = this.enqueue(async () => {
      try {
        return await this.write(key, markerOpId, bytes);
      } finally {
        this.pending.delete(markerOpId);
        this.host.onSettled();
      }
    });
    this.pending.set(markerOpId, run);
    return run;
  }

  private async write(key: string | null, markerOpId: string, bytes: ArrayBuffer): Promise<StoredBase | null> {
    try {
      if (!key) throw new Error('this document writes no drafts');
      const io = this.io ??= await this.host.io();
      if (!usable(io)) throw new Error('the body store of this session cannot keep base entries');
      const slot = io.baseSlotFor(key, markerOpId);
      const body = { sceneId: slot, name: this.host.name(), glb: new Uint8Array(bytes) };
      // The expectation (documents-projects 6): the entry must not exist yet. One
      // left behind under this very marker id by an earlier attempt is replaced.
      let written: Awaited<ReturnType<GlbIo['writeSceneGlbBody']>>;
      try {
        written = await io.writeSceneGlbBody({ ...body, expectedRevision: null });
      } catch (e) {
        if (io.sceneGlbBodyPointer(slot) === null) throw e;
        await io.dropSceneGlbBody(slot);
        written = await io.writeSceneGlbBody({ ...body, expectedRevision: null });
      }
      this.writes++;
      if (!(await io.sceneGlbBodyStored(slot))) {
        await io.dropSceneGlbBody(slot).catch(() => {});
        throw new Error('the browser did not keep the bytes (no persistent file storage here)');
      }
      const entry: StoredBase = { slot, sha256: written.revision, size: bytes.byteLength };
      if (this.key === key) this.entries.set(markerOpId, entry);
      clearProblem(`${PROBLEM_AUTOSAVE_FULL_DOCUMENT}:${key}`);
      return entry;
    } catch (e) {
      this.failed.add(markerOpId);
      const reason = e instanceof Error ? e.message : String(e);
      console.warn(`[scene-base-store] the base of ${markerOpId} could not be stored: ${reason}`);
      reportFullDocumentAutosave(key ?? '', this.host.name(), reason);
      return null;
    }
  }

  /** The stored bytes of `markerOpId`, hash-checked; null when gone or altered. */
  async read(markerOpId: string): Promise<ArrayBuffer | null> {
    const pending = this.pending.get(markerOpId);
    if (pending) await pending.catch(() => null);
    const entry = this.entries.get(markerOpId);
    if (!entry) return null;
    const io = this.io ??= await this.host.io();
    const bytes = await readBaseEntry(io, entry.slot, entry.sha256);
    if (!bytes) this.entries.delete(markerOpId);
    return bytes ? recordIntegrationBase(bytes) : null;
  }

  /** Remove the entry of `markerOpId` from the store (it is not reachable any more). */
  drop(markerOpId: string): void {
    this.failed.delete(markerOpId);
    const entry = this.entries.get(markerOpId);
    const waiting = this.pending.get(markerOpId);
    this.entries.delete(markerOpId);
    if (!entry && !waiting) return;
    void this.enqueue(async () => {
      const stored = entry ?? await waiting?.catch(() => null);
      this.entries.delete(markerOpId);
      if (stored) await (this.io ??= await this.host.io()).dropSceneGlbBody(stored.slot).catch(() => {});
    });
  }

  /**
   * Another document is open: forget this session's registry. The entries stay
   * in the store — the draft of the document that was left still names its base.
   */
  rebind(key: string | null): void {
    this.key = key;
    this.entries.clear();
    this.failed.clear();
  }

  /** Resolves once every queued write and drop has run, including those queued meanwhile. */
  async settled(): Promise<void> {
    let seen: Promise<unknown>;
    do {
      seen = this.queue;
      await seen;
    } while (seen !== this.queue);
  }
}

/** Read the base entry `slot` and prove it is the body `sha` names. */
async function readBaseEntry(io: BaseStoreIo, slot: string, sha: string): Promise<ArrayBuffer | null> {
  const body = await io.readSceneGlbBody(slot).catch(() => null);
  if (!body || body.revision.toLowerCase() !== sha.toLowerCase()) return null;
  const bytes = toArrayBuffer(body.glb);
  // A hash proves integrity, not that the entry is an integration marker. In
  // particular a resumed ROOT must not gain the marker's session proof.
  return hex(await sha256(bytes)) === sha.toLowerCase() ? bytes : null;
}

// ─── Writing the draft as a delta ───────────────────────────────────────

export interface DraftDeltaWrite {
  io: BaseStoreIo;
  slot: string;
  name: string;
  projectId: string | null;
  /** The document's op log, read when the record is built. */
  ops(): readonly RvOp[];
  baselineFloor(): number;
  /** The base entry of the last marker of the log, stored on demand; null = not storable. */
  markerBase(markerOpId: string): Promise<StoredBase | null>;
  /** The base entry the log's root stands on (a resumed delta draft), if any. */
  rootBase: DraftBaseRef | null;
  /** The bytes of {@link rootBase}, when they are in memory. */
  rootBytes(): ArrayBuffer | null;
  expectedRevision: string | null | undefined;
  createdAt?: string;
  baseSha?: string;
}

/**
 * Write the draft of a document whose base is a stored marker body.
 *
 * @returns the new revision of the draft slot; `null` when the log moved while
 *          the base was being stored (the change schedules its own autosave);
 *          `undefined` when no stored base applies — the caller bakes as before.
 */
export async function writeDraftDelta(write: DraftDeltaWrite): Promise<{ revision: string; base: DraftBaseRef } | null | undefined> {
  const { io } = write;
  if (!usable(io)) return undefined;
  const lastMarker = (): string | null => {
    const ops = write.ops();
    for (let i = ops.length - 1; i >= 0; i--) if (isBaseSwitchOp(ops[i])) return ops[i].id;
    return null;
  };
  const markerOpId = lastMarker();
  let base: DraftBaseRef | null;
  if (markerOpId) {
    const entry = await write.markerBase(markerOpId);
    if (lastMarker() !== markerOpId) return null;
    base = entry ? { slot: entry.slot, sha256: entry.sha256, markerOpId } : null;
  } else {
    base = write.rootBase;
    // A save dropped the entry together with the draft: stored once more, like a marker's.
    if (base && base.slot.startsWith(io.baseSlotPrefix(write.slot)) && io.sceneGlbBodyPointer(base.slot) === null) {
      base = await restoreRootBase(io, base, write);
    }
  }
  // Only an entry of THIS draft, and only while the store still points at these bytes.
  if (!base || !base.slot.startsWith(io.baseSlotPrefix(write.slot))) return undefined;
  if (io.sceneGlbBodyPointer(base.slot)?.sha !== base.sha256) return undefined;

  const all = write.ops();
  const ops = [...opsAfterBaseSwitch(all)];
  const record: DraftDeltaRecord = {
    format: DRAFT_DELTA_FORMAT,
    version: DRAFT_DELTA_VERSION,
    base,
    baseline: Math.max(0, write.baselineFloor() - (all.length - ops.length)),
    draft: toDocumentDraft({
      frame: rootFrame(write.projectId, write.slot),
      shell: { id: write.slot, name: write.name, base: { kind: 'sceneGlbSlot', slot: base.slot, label: write.name }, createdAt: Date.now() },
      ops,
      bytesCache: { slot: base.slot, revision: base.sha256, floor: 0 },
    }),
  };
  const bytes = encodeDraftDelta(record);
  if (bytes.byteLength > DRAFT_DELTA_MAX_BYTES) return undefined;
  const written = await io.writeSceneGlbBody({
    sceneId: write.slot,
    name: write.name,
    glb: bytes,
    expectedRevision: write.expectedRevision,
    ...(write.createdAt ? { createdAt: write.createdAt } : {}),
    ...(write.baseSha ? { baseSha: write.baseSha } : {}),
  });
  return { revision: written.revision, base };
}

/** Store the root's bytes under their entry again; null (reported) when that is not possible. */
async function restoreRootBase(
  io: BaseStoreIo & Pick<GlbIo, 'sceneGlbBodyStored'>,
  base: DraftBaseRef,
  write: DraftDeltaWrite,
): Promise<DraftBaseRef | null> {
  const bytes = write.rootBytes();
  if (!bytes) return null;
  try {
    const written = await io.writeSceneGlbBody({ sceneId: base.slot, name: write.name, glb: new Uint8Array(bytes), expectedRevision: null });
    if (written.revision !== base.sha256 || !(await io.sceneGlbBodyStored(base.slot))) {
      await io.dropSceneGlbBody(base.slot).catch(() => {});
      throw new Error('the browser did not keep the bytes');
    }
    clearProblem(`${PROBLEM_AUTOSAVE_FULL_DOCUMENT}:${write.slot}`);
    return base;
  } catch (e) {
    reportFullDocumentAutosave(write.slot, write.name, e instanceof Error ? e.message : String(e));
    return null;
  }
}

// ─── Reading it back ────────────────────────────────────────────────────

export interface ResumedDraftDelta {
  /** The base entry's bytes — what the viewer loads and the next bake starts on. */
  bytes: ArrayBuffer;
  base: DraftBaseRef;
  /** The ops to fold on load and to install as the log. */
  ops: RvOp[];
  /** How many leading `ops` are baseline (at or below the undo floor). */
  baseline: number;
}

/**
 * Resolve the draft record in `body` to its base bytes and ops.
 *
 * `null` = the record cannot be used (unreadable, base entry missing, pointer
 * moved, hash mismatch). It has then been set aside under the stale-draft
 * prefix and reported; the caller opens the file. Nothing is guessed.
 */
export async function resumeDraftDelta(args: {
  io: BaseStoreIo;
  slot: string;
  /** The key the set-aside entry is filed under (the document id, else the draft key). */
  setAsideKey: string;
  name: string;
  body: { glb: Uint8Array; revision: string };
}): Promise<ResumedDraftDelta | null> {
  const { io, slot, body } = args;
  const record = decodeDraftDelta(body.glb);
  let why = 'the draft record is unreadable';
  // plan-2624 (H3): edit kinds of a newer version are never applied in part; the
  // whole record is set aside below, and the base entry it names stays with it.
  const unknown = record ? unknownOpKinds(record.draft.ops) : [];
  if (unknown.length > 0) why = `the unsaved changes hold edit kinds this version does not know (${unknown.join(', ')})`;
  else if (record) {
    const pointer = io.sceneGlbBodyPointer?.(record.base.slot) ?? null;
    const verdict = decideDocumentRecovery({
      frame: record.draft,
      bytes: pointer ? { slot: record.base.slot, revision: pointer.sha } : null,
      projection: 'scene',
    });
    const stamp = record.draft.bytesCache;
    const named = !!pointer && stamp?.slot === record.base.slot && stamp.revision === record.base.sha256
      && pointer.sha === record.base.sha256;
    if (!pointer) why = 'the stored state after integrating is missing';
    else if (verdict.cache !== 'valid' || !named) why = 'the stored state after integrating is not the one the draft names';
    else {
      const bytes = await readBaseEntry(io, record.base.slot, record.base.sha256);
      if (bytes) {
        const ops = verdict.truth === 'ops' ? verdict.tail : [];
        const dropped = record.draft.ops.length - ops.length;
        clearProblem(`${PROBLEM_DRAFT_BASE_MISSING}:${slot}`);
        if (dropped > 0) console.warn(`[scene-base-store] ${dropped} unsaved change(s) of "${args.name}" belong to the other projection and were left out.`);
        return { bytes, base: record.base, ops, baseline: Math.max(0, Math.min(record.baseline, ops.length)) };
      }
      why = 'the stored state after integrating is damaged (its content hash does not match)';
    }
  }
  let kept = false;
  try {
    const moved = io.moveSceneGlbBody && io.setAsideSlotFor
      ? io.moveSceneGlbBody(slot, io.setAsideSlotFor(args.setAsideKey, body.revision), body.revision, { movedAt: new Date().toISOString() })
      : 'conflict';
    kept = moved === 'moved' || moved === 'same';
  } catch { kept = false; }
  console.warn(`[scene-base-store] the draft of "${args.name}" was not restored: ${why}.`);
  reportWarning(
    `${PROBLEM_DRAFT_BASE_MISSING}:${slot}`, PROBLEM_DRAFT_BASE_MISSING,
    'Unsaved changes could not be restored',
    `"${args.name}" was opened from its file: ${why}. `
      + (kept ? 'The unsaved changes were set aside and not deleted.' : 'The unsaved changes could not be set aside and stay in the draft slot.'),
  );
  return null;
}

/**
 * Remove the base entries of `draftSlot` that nothing names any more: kept are
 * `keep` (the entry the open draft stands on) and those a set-aside draft
 * names (`dropBaseSlotsExcept`). Everything else is the leftover of a session
 * that ended between two steps.
 *
 * @returns the slots that were removed.
 */
export async function sweepOrphanBases(io: BaseStoreIo, draftSlot: string, keep: string | null): Promise<string[]> {
  if (!io.dropBaseSlotsExcept) return [];
  const removed = await io.dropBaseSlotsExcept(draftSlot, keep);
  if (removed.length > 0) console.info(`[scene-base-store] removed ${removed.length} base entr${removed.length === 1 ? 'y' : 'ies'} of ${draftSlot} that nothing names.`);
  return removed;
}
