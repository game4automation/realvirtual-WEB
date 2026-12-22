// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-transfer — the exclusive, symmetric session a cross-source copy
 * or move runs inside (plan-413 §2.7, SOL R1-2 / R2-2).
 *
 * ## Why a session exists at all
 *
 * The obvious shape — "hand the verb a passive backend handle for the other
 * side" — cannot work, and the review found out why before the code did:
 * `writeDocument` and `deleteDocument` both go through `assertWritable`,
 * which demands `writable` **and** `isActive`
 * ([project-backend.ts:245](./backends/project-backend.ts)). A backend that
 * nobody activated throws on every write. And a *move* needs write rights on
 * **both** sides, because the source is where the delete happens.
 *
 * So a transfer opens a session: each side is either the store's already-active
 * backend (delegated, never touched) or a short-lived backend this session
 * activates itself and **guarantees** to deactivate again, flush included, in a
 * `finally`. {@link withTransferSession} is the only shape that can promise
 * that, which is why it — not {@link openTransferSession} — is what the verbs
 * and the dashboard use.
 *
 * ## Activating a second backend is safe here, and it is worth saying why
 *
 * §2.2.1b forbids two *writers* because the scene mutation bus is global and
 * unscoped: a second `RVProjectFolderWriter` would mirror the open project's
 * every save into the other folder. A `FolderBackend` constructed **without a
 * writer host** never creates that writer — `activate()` sets the gate and
 * returns ("active but non-writing"). Its blob surface writes straight to disk,
 * which is exactly and only what a document transfer needs. So the session is
 * not a loophole in the one-writer rule; it never asks for a writer.
 *
 * The active `ProjectStore` never changes. A transfer is not a project switch,
 * and making it one would mean the dashboard's list, the scene store and every
 * open editor moved sideways under a user who asked to copy one file.
 *
 * ## Exactly one at a time
 *
 * Two concurrent transfers could activate the same folder twice and interleave
 * two manifest read-modify-writes. {@link withTransferSession} serialises them
 * on a promise chain; {@link openTransferSession} — the primitive the plan
 * names — refuses rather than queues, because a caller that forgets to close
 * would otherwise deadlock the next one instead of failing visibly.
 */

import {
  updateManifestCas,
} from './rv-project-storage';
import { readDocuments } from './rv-project-documents';
import { getProjectStore } from './project-store';
import type { ProjectBackend, ResolvedBackendBlob } from './backends/project-backend';
import type { RvDocumentEntry, RvProject } from './rv-project-types';
import { connectFolderOf } from '../engine/rv-local-filesystem';

// ─── Endpoints ──────────────────────────────────────────────────────────

/** One end of a transfer, before the session has made it usable. */
export interface DocumentTransferEndpoint {
  /** Shown in messages. The project's name, not its id. */
  label: string;
  backend: ProjectBackend;
  /**
   * The folder holding `project.json`, when this endpoint has one.
   *
   * Absent for a browser (OPFS) project, whose manifest is not a file this
   * layer can compare-and-swap. Such a side accepts bytes and reports that the
   * manifest half did not happen — the classification scan is what repairs it.
   */
  dir?: FileSystemDirectoryHandle | null;
  /**
   * True when `backend` is the store's ACTIVE backend.
   *
   * Such a side is delegated to as-is: the session neither activates nor
   * deactivates it, because deactivating the open project at the end of a copy
   * would silence its writer for the rest of the sitting.
   */
  isActiveProject?: boolean;
}

// ─── Sides ──────────────────────────────────────────────────────────────

/**
 * What a verb may do to one side of a transfer.
 *
 * Deliberately narrower than `ProjectBackend`: bytes in, bytes out, bytes gone,
 * and one manifest edit. A verb that could reach `activate`
 * through this handle would be able to do the things the session exists to keep
 * exclusive.
 */
export interface DocumentTransferSide {
  readonly label: string;
  readonly backendId: string;
  readonly writable: boolean;
  readDocumentUrl(relPath: string): Promise<ResolvedBackendBlob | null>;
  writeDocument(
    relPath: string,
    bytes: Uint8Array,
    opts: { expectedRevision: string },
  ): Promise<{ revision: string }>;
  deleteDocument(relPath: string): Promise<void>;
  /** The manifest's `documents[]`, or `[]` when this side has no manifest. */
  listDocuments(): Promise<RvDocumentEntry[]>;
  /**
   * Read-modify-write this side's `documents[]` under compare-and-swap.
   *
   * A side without a manifest **file** (a browser project) writes its stored
   * manifest instead (`updateStoredManifestEntry`). Returns `false` only when
   * the side cannot record a row at all; that is not a failure for an ADDED row
   * (the next scan puts it back), so saying so beats pretending the write happened.
   */
  updateManifestEntry(
    apply: (documents: RvDocumentEntry[]) => RvDocumentEntry[],
  ): Promise<boolean>;
  /** plan-780 A3: this side's project id + `libraries[]`; null/absent = transferred as before. */
  readProjectInfo?(): Promise<{ projectId: string; libraryIds: string[] } | null>;
  /** Describe a partial save while preserving the original error. */
  saveFailure?(error: unknown): string | null;
}

export interface DocumentTransferSession {
  readonly source: DocumentTransferSide | null;
  readonly target: DocumentTransferSide | null;
  /** Idempotent. Flushes and deactivates every side this session activated. */
  close(): Promise<void>;
}

export interface DocumentTransferRequest {
  source?: DocumentTransferEndpoint;
  target?: DocumentTransferEndpoint;
}

// ─── Side construction ──────────────────────────────────────────────────

function sideOf(endpoint: DocumentTransferEndpoint): DocumentTransferSide {
  const { backend, dir, label } = endpoint;
  const saveOps = connectFolderOf(dir ?? (backend as { directory?: unknown }).directory)?.ops;
  return {
    label,
    backendId: backend.id,
    get writable() { return backend.writable; },
    saveFailure: error => saveOps?.saveFailure(error) ?? null,
    readDocumentUrl: (relPath) => backend.readDocumentUrl(relPath),
    writeDocument: (relPath, bytes, opts) => backend.writeDocument(relPath, bytes, opts),
    deleteDocument: relPath => backend.deleteDocument(relPath),
    listDocuments: async () => {
      const manifest = await backend.readManifest().catch(() => null);
      return readDocuments(manifest) ?? [];
    },
    readProjectInfo: async () => {
      const manifest = await backend.readManifest().catch(() => null);
      if (!manifest?.id) return null;
      const libraryIds = (manifest.libraries ?? [])
        .map((r) => (r && typeof r === 'object' ? (r as { projectId?: unknown }).projectId : null))
        .filter((id): id is string => typeof id === 'string' && id !== '');
      return { projectId: manifest.id, libraryIds };
    },
    updateManifestEntry: async (apply) => {
      if (!dir) return updateStoredManifestEntry(endpoint, apply);
      const written = await updateManifestCas(dir, (current) => {
        if (!current) {
          throw new Error(`"${label}" has no manifest to update.`);
        }
        // `readDocuments` rather than `current.documents`: a manifest that has
        // not been migrated has no `documents[]` at all, and appending to
        // `undefined` is how a copy would silently land nowhere.
        return { ...current, documents: apply(readDocuments(current) ?? []) };
      });
      // plan-725 §2.7. A copy across sources rewrites `documents[]` through this
      // own CAS wrapper, not through the store's — and it has to stay that way:
      // `dir` here is whichever SIDE of the transfer is being written, which is
      // not in general the project the store has open, so the store's commit
      // hook is the wrong instrument. What it does borrow from that hook is its
      // rule (plan-462 B2): announce only a manifest that actually changed,
      // compared by revision, which is the hash of the serialised content.
      // Fire-and-forget by construction: `notifyProjectChanged` never throws
      // and never awaits.
      if (written.revision !== written.previousRevision) {
        getProjectStore().notifyProjectChanged();
      }
      return true;
    },
  };
}

/**
 * The manifest half for a side WITHOUT a `project.json` file — a browser (OPFS)
 * project, whose rows live in its stored manifest (plan-716 Phase 6).
 *
 * Before this, such a side answered `false` and relied on "the next scan puts
 * the row back". That holds for a row that is MISSING, never for one that must
 * GO: a move out of the browser project left the source row pointing at bytes
 * already in `.trash/`, a dead card sharing its id with the moved document
 * (documents-projects rules 2 and 4).
 *
 * - The store's open project: through `applyManifestDelta`, so the in-memory
 *   rows follow the write (durable first, queued with every other delta).
 * - Any other backend that writes its own manifest: read-modify-write.
 * - Neither: `false`, as before — the side cannot record the row.
 */
async function updateStoredManifestEntry(
  endpoint: DocumentTransferEndpoint,
  apply: (documents: RvDocumentEntry[]) => RvDocumentEntry[],
): Promise<boolean> {
  const { backend, label } = endpoint;
  const withDocuments = (current: RvProject): RvProject =>
    ({ ...current, documents: apply(readDocuments(current) ?? []) });
  const store = getProjectStore();
  if (endpoint.isActiveProject && store.getBackend() === backend) {
    return (await store.applyManifestDelta(withDocuments)) !== null;
  }
  const writing = backend as ProjectBackend & { writeManifest?: (m: RvProject) => Promise<void> };
  if (typeof writing.writeManifest !== 'function') return false;
  const current = await backend.readManifest();
  if (!current) throw new Error(`"${label}" has no manifest to update.`);
  await writing.writeManifest(withDocuments(current));
  return true;
}

// ─── Session ────────────────────────────────────────────────────────────

let openSession: DocumentTransferSession | null = null;
let queue: Promise<unknown> = Promise.resolve();

/**
 * Open a transfer session. **The caller owns `close()`** — prefer
 * {@link withTransferSession}, which owns it for you.
 *
 * Throws when another session is open. Refusing rather than queueing is the
 * deliberate half: a queue would turn a caller that forgot to close into a hang
 * with no symptom, and a hang is the one failure nobody reports usefully.
 */
export async function openTransferSession(
  req: DocumentTransferRequest,
): Promise<DocumentTransferSession> {
  if (openSession) {
    throw new Error('Another copy or move is still running — wait for it to finish.');
  }

  const activated: ProjectBackend[] = [];
  const saves: Array<NonNullable<ReturnType<typeof connectFolderOf>>['ops']> = [];
  const activate = async (endpoint: DocumentTransferEndpoint | undefined) => {
    if (!endpoint) return null;
    if (!endpoint.isActiveProject && !endpoint.backend.isActive) {
      await endpoint.backend.activate();
      activated.push(endpoint.backend);
    }
    const ops = connectFolderOf(endpoint.dir ?? (endpoint.backend as { directory?: unknown }).directory)?.ops;
    if (ops && !saves.includes(ops)) { ops.beginSave(); saves.push(ops); }
    return sideOf(endpoint);
  };

  let source: DocumentTransferSide | null = null;
  let target: DocumentTransferSide | null = null;
  try {
    source = await activate(req.source);
    target = await activate(req.target);
  } catch (e) {
    // Half-open is not a state anything should have to reason about: undo the
    // activations we did manage before rethrowing.
    try {
      for (const backend of activated.reverse()) await backend.deactivate().catch(() => {});
    } finally { for (const ops of saves.reverse()) ops.finishSave(); }
    throw e;
  }

  let closed = false;
  const session: DocumentTransferSession = {
    source,
    target,
    close: async () => {
      if (closed) return;
      closed = true;
      openSession = null;
      try {
        for (const backend of activated.reverse()) {
          // Flush before deactivate AND rely on deactivate's own flush: the two
          // are not redundant across backends — the browser backend has no writer
          // to flush and the folder one flushes inside `deactivate`, so doing
          // both is what makes "the bytes are on disk when close() resolves" true
          // for either of them.
          await backend.flush().catch(() => {});
          await backend.deactivate().catch(() => {});
        }
      } finally { for (const ops of saves.reverse()) ops.finishSave(); }
    },
  };
  openSession = session;
  return session;
}

/**
 * Run `fn` inside a session and close it no matter how `fn` ends.
 *
 * Serialised: a second call waits for the first to finish rather than being
 * refused, because a UI that fires two verbs in quick succession should perform
 * both, not lose one to a race it cannot see.
 */
export async function withTransferSession<T>(
  req: DocumentTransferRequest,
  fn: (session: DocumentTransferSession) => Promise<T>,
): Promise<T> {
  const run = queue.then(async () => {
    const session = await openTransferSession(req);
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  });
  // The chain must survive a rejection, or one failed transfer would block
  // every later one forever.
  queue = run.then(() => undefined, () => undefined);
  return run;
}

/** Test seam — forgets a session a crashed test left behind. */
export function resetTransferSessionForTests(): void {
  openSession = null;
  queue = Promise.resolve();
}
