// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-folder-ops — the CONNECT implementations behind the startup seams (plan-2394 Phase 4, M9).
 *
 * The startup modules (`rv-project-storage.ts`, `folder-backend.ts`, `project-store.ts`, the raw
 * writers) keep only a thin dispatch: "does this handle carry the CONNECT capability? then ask it".
 * Everything CONNECT-specific, including manifest backups, document writes, code-consent identity
 * and raw-writer refusals,
 * lives here and reaches the startup code through the capability of a handle. A CONNECT handle only
 * exists after this module was loaded on demand, so no startup path imports it (tier-boundary 7).
 */

import { revisionOfBytes, SceneRevisionConflictError } from '../rv-scene-record';
import { fingerprintOf, withoutLegacyArrays } from '../rv-project-documents';
import { manifestContentEquals } from '../rv-manifest-content';
import { attachManifestMemo } from '../rv-project-manifest-memo';
import { connectHashMemoSource } from '../rv-project-hash-memo';
import { isValidProjectV1, PROJECT_MANIFEST_BAK_FILE, PROJECT_MANIFEST_FILE, type RvProject } from '../rv-project-types';
import {
  ConnectFolderError,
  ExpectationRequiredError,
} from './connect-folder-errors';
import type { ConnectWriteExpectation, ProjectSourceKey } from './connect-folder-types';

/** What the ops need from the session of one linked folder. Paths are root-relative. */
export interface ConnectOpsSession {
  readonly folderId: string;
  readonly canonicalPathKey: string;
  write(path: string, body: Blob, expectation: ConnectWriteExpectation | undefined, signal?: AbortSignal): Promise<{ revision: string }>;
  remove(path: string, expectation: ConnectWriteExpectation | undefined): Promise<void>;
  readBlob(path: string): Promise<Blob>;
  tree(): Promise<{ complete: boolean }>;
  stat?(path: string): Promise<{ kind: string; size: number; lastModified: number } | null>;
  invalidate?(): void;
}

function join(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** The raw-writer refusal (E15), named `ConnectRawWriteRefusedError`. */
export function connectRawWriteRefusal(feature: string): Error & { feature: string } {
  return Object.assign(
    new Error(`${feature} is not available for a project opened through CONNECT. Nothing was changed. `
      + 'Open the folder in the browser (Projects > Add) to use it.'),
    { name: 'ConnectRawWriteRefusedError', feature },
  );
}

/** The CONNECT operations of one linked folder, as the capability carries them. */
export function createConnectFolderOps(session: ConnectOpsSession) {
  // Local content for mutators, advanced by own writes only (documents-projects 9).
  let project: RvProject | null = null;
  let onWritten: ((project: RvProject) => void) | undefined;
  let manifestQueue: Promise<unknown> = Promise.resolve();
  let save = { bytesCommitted: false };
  let saveDepth = 0;
  // The error stays intact for instanceof/code checks. Reporting can still acknowledge committed
  // bytes after the owning scope's finally has finished, without adding properties to the error.
  const failureBytes = new WeakMap<object, boolean>();
  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const next = manifestQueue.then(run);
    manifestQueue = next.catch(() => undefined);
    return next;
  };

  const saveFailure = (error: unknown): string | null => {
    const recorded = error !== null && typeof error === 'object' && failureBytes.get(error) === true;
    if (!save.bytesCommitted && !recorded) return null;
    const reason = error instanceof Error ? error.message : String(error);
    return reason.startsWith('Saved files, project list not updated: ') ? reason : `Saved files, project list not updated: ${reason}`;
  };
  const reportFailure = (error: unknown): Error | unknown => {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'AbortError') return error;
    if (error !== null && typeof error === 'object') failureBytes.set(error, save.bytesCommitted);
    return error;
  };
  const documentOperation = async <T>(run: () => Promise<T>): Promise<T> => {
    const standalone = saveDepth === 0;
    try { return await run(); }
    finally { if (standalone && saveDepth === 0) save = { bytesCommitted: false }; }
  };

  // Deliberate overwrite, like a browser folder. The old bytes are read only for backup.
  const commitManifest = async (dir: string, next: RvProject): Promise<string> => {
    const previous = await session.readBlob(join(dir, PROJECT_MANIFEST_FILE)).then(b => b.text()).catch(() => null);
    let original = project;
    if (!original && previous !== null) {
      try {
        const parsed = JSON.parse(previous);
        if (isValidProjectV1(parsed)) original = parsed as RvProject;
      } catch { /* a torn primary is not an attachment base */ }
    }
    // E26 keeps local manifest content as the base; independent sessions retain
    // their existing overwrite semantics. Incidental reads only supply backup bytes.
    if (original && manifestContentEquals(original, next)) {
      if (!project) project = structuredClone(original);
      return fingerprintOf(JSON.stringify(withoutLegacyArrays(original), null, 2));
    }
    // The next tree read must describe the current files, including external edits
    // that happened inside the ordinary listing cache's TTL.
    session.invalidate?.();
    next = await attachManifestMemo(original, next,
      connectHashMemoSource(session.canonicalPathKey, session.folderId, dir), async path => {
        const stat = await session.stat?.(join(dir, path));
        return stat?.kind === 'file' ? { path, size: stat.size, mtime: stat.lastModified } : null;
      });
    if (original && manifestContentEquals(original, next)) {
      if (!project) project = structuredClone(original);
      return fingerprintOf(JSON.stringify(withoutLegacyArrays(original), null, 2));
    }
    const text = JSON.stringify(withoutLegacyArrays(next), null, 2);
    // Do not replace a recovery backup with a torn primary.
    let backup = previous;
    if (backup !== null) {
      try { if (!isValidProjectV1(JSON.parse(backup))) backup = null; } catch { backup = null; }
    }
    let revision: string;
    try {
      ({ revision } = await session.write(join(dir, PROJECT_MANIFEST_FILE), new Blob([text], { type: 'application/json' }),
        { kind: 'any' }));
    } catch (error) {
      throw reportFailure(error);
    }
    project = JSON.parse(text) as RvProject;
    onWritten?.(structuredClone(project));
    if (backup !== null) {
      try {
        await session.write(join(dir, PROJECT_MANIFEST_BAK_FILE), new Blob([backup], { type: 'application/json' }), { kind: 'any' });
      } catch { /* the primary write is what matters */ }
    }
    if (saveDepth === 0) save = { bytesCommitted: false };
    return revision;
  };

  return {
    sourceKey: `connect:${session.folderId}` as ProjectSourceKey,

    /** Only opening/reloading replaces local content; incidental reads do not rebase it. */
    rememberManifest(next: RvProject, reload = false): void {
      if (project === null || reload) project = structuredClone(next);
    },

    /** Keep the active store consistent with every own writer, including transfers. */
    onManifestWritten(listener: (project: RvProject) => void): void {
      onWritten = listener;
    },

    saveFailure,
    beginSave(): void { if (saveDepth++ === 0) save = { bytesCommitted: false }; },
    /** A writer flush may nest inside a scene/editor save; only its owner ends that save. */
    finishSave(): void { if (saveDepth > 0 && --saveDepth === 0) save = { bytesCommitted: false }; },

    /** Serialise own writes; independent sessions simply overwrite (E26). */
    async writeManifest(dir: string, next: RvProject): Promise<string> {
      return enqueue(() => commitManifest(dir, next));
    },

    /** Apply once to local content, serialised with every other own manifest write. */
    async updateManifest(dir: string, apply: (current: RvProject | null) => RvProject | Promise<RvProject>) {
      return enqueue(async () => {
        if (project === null) {
          // Initialize a direct writer once. This never replaces an already
          // remembered local base with another session's incidental read.
          try {
            const parsed = JSON.parse(await (await session.readBlob(join(dir, PROJECT_MANIFEST_FILE))).text());
            if (isValidProjectV1(parsed)) project = parsed as RvProject;
          } catch { /* an explicit create may still supply the first manifest */ }
        }
        const previousRevision = project === null ? null : await fingerprintOf(JSON.stringify(withoutLegacyArrays(project), null, 2));
        const next = await apply(structuredClone(project));
        if (project !== null && previousRevision !== null && manifestContentEquals(project, next)) {
          return { project: structuredClone(project), revision: previousRevision, previousRevision };
        }
        const revision = await commitManifest(dir, next);
        return { project: structuredClone(project!), revision, previousRevision };
      });
    },

    /**
     * Writes overwrite unless the caller requires a new target. The server creates missing parents.
     */
    async writeDocument(relPath: string, bytes: Uint8Array, expected: string, signal?: AbortSignal): Promise<{ revision: string }> {
      return documentOperation(async () => {
        if (signal?.aborted) throw Object.assign(new Error('The write was aborted before its commit'), { name: 'AbortError', committed: false });
        if (expected === undefined) throw new ExpectationRequiredError();
        try {
          await session.write(relPath, new Blob([bytes as unknown as BlobPart], { type: 'model/gltf-binary' }),
            { kind: expected === 'create' ? 'create' : 'any' }, signal);
          save.bytesCommitted = true;
        } catch (error) {
          if (expected === 'create' && error instanceof ConnectFolderError && error.code === 'PRECONDITION_FAILED') {
            // Same already-exists result as FolderBackend's create precondition.
            throw reportFailure(new SceneRevisionConflictError(relPath, null, error.currentRevision ?? null));
          }
          throw reportFailure(error);
        }
        return { revision: await revisionOfBytes(bytes) };
      });
    },

    /**
     * Deliberate deletion, like a browser folder. The handle receives an explicit overwrite.
     */
    async deleteDocument(relPath: string): Promise<void> {
      return documentOperation(async () => {
        try {
          await session.remove(relPath, { kind: 'any' });
          save.bytesCommitted = true;
        } catch (error) {
          throw reportFailure(error);
        }
      });
    },

    /**
     * plan-2394 E12: project-code consent of a CONNECT folder is bound to the project id AND the
     * canonical folder path (as CONNECT's hash), so another folder carrying the same project id, or
     * the same project opened as a browser folder, inherits nothing. "Always allow local agents"
     * never covers project code.
     */
    consentProjectId(projectId: string): string {
      return `${projectId}@connect-path:${session.canonicalPathKey || `link:${session.folderId}`}`;
    },

    refusal: connectRawWriteRefusal,

    /**
     * plan-2394 M6: a project is only opened from a COMPLETE tree. A capped or cut-off listing
     * would make documents silently missing and a later save derive the manifest from a partial
     * scan, so the open refuses with the named `TREE_INCOMPLETE` instead.
     */
    async assertCompleteTree(): Promise<void> {
      if (!(await session.tree()).complete) throw new ConnectFolderError('TREE_INCOMPLETE', 0);
    },

    /**
     * Why this folder must not be opened, or null (plan-2394 E9, M6). A CONNECT link without a
     * readable project.json is not made a project here (creating one is the browser's verb, Projects
     * > New / Add), and a project is only opened from a complete tree.
     */
    async refusalToOpen(manifestFound: boolean): Promise<string | null> {
      if (!manifestFound) return 'No readable project.json in this CONNECT project folder.';
      try {
        await this.assertCompleteTree();
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },

    /**
     * The restore target of the next boot (plan-2394 M4): the link id travels with it, so the
     * project is reopened through CONNECT's list after the boot. The shim handle is never put into
     * IndexedDB (it cannot be, and it is not a browser grant) and no `rv-project/linked` row is
     * written: the CONNECT list is that row's source.
     */
    lastProjectTarget(projectId: string): string {
      return JSON.stringify({ backend: 'folder', projectId, connectFolderId: session.folderId });
    },

    /**
     * The folder writer's deletion with its result: null when done, else the problem the writer
     * reports (the row then stays).
     */
    async writerDelete(relPath: string): Promise<string | null> {
      try {
        await this.deleteDocument(relPath);
        return null;
      } catch (e) {
        // The batch may still commit its manifest; only its outer catch reports a partial save.
        return `"${relPath}" was not deleted: ${e instanceof Error ? e.message || e.name : String(e)}`;
      }
    },
  };
}

export type ConnectFolderOps = ReturnType<typeof createConnectFolderOps>;
