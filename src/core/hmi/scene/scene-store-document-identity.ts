// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { documentBase, sceneDocumentBase } from '../../editor/active-asset-store';
import type { AssetBase } from '../../editor/rv-asset-document';
import { getProjectStore } from '../../project/project-store';
import type { DocumentClassification } from '../../project/rv-document-classification';
import { isBytesSourceUrl } from '../../project/rv-project-asset-source';
import { getDraftScope } from './rv-scene-storage';
import type { RvScene, SceneBase } from './rv-scene-types';

export interface WorkspaceShell {
  id: string;            // 'draft' for unsaved drafts; final id after save
  name: string;
  base: SceneBase;
  createdAt: string;
  parentId?: string;
  /**
   * This workspace holds somebody else's content and must leave no trace
   * (plan-386 §2.5, F7/F19).
   *
   * It is **workspace state, not a one-shot switch**, and it lives on the
   * shell rather than on the store for one reason: every path that replaces
   * the shell replaces the flag with it. `freshShell()` and
   * `workspaceShellOf()` both default it to `false`, so the rule is a
   * whitelist — a new open path is non-transient unless it says otherwise.
   * The opposite arrangement (a store field cleared by each open) is what
   * R6 describes: one forgotten reset and the user edits for an hour with the
   * autosave silently off.
   */
  transient: boolean;
  description?: string;
  /**
   * Classification cache of the workspace scene (plan-413 §2.9).
   *
   * Carried on the shell rather than re-read on every save for the same reason
   * the base and the description are: every path that replaces the workspace
   * replaces this with it, so a save can never write back a classification that
   * belonged to the scene before last. Truth remains the GLB — this only keeps
   * the index row in step, so a project-less dashboard can filter without
   * parsing every body.
   */
  classification?: DocumentClassification;
  /**
   * Manifest path of the project document this workspace saves back into
   * (GLBs only — scene = asset). Set by the first `SceneStore._saveIntoDocument`;
   * while present, saves replace the document's own file and no scene id or
   * catalogue row exists for this workspace.
   */
  documentPath?: string;
  /**
   * Manifest ROW id of that document (plan-716 §2.5, F5).
   *
   * The path says where the bytes are; this says which document they ARE, and
   * the two are not interchangeable: a rename moves the path and keeps the id,
   * which is precisely why every identity surface added in Phase 3 — the draft
   * slot, the cross-mode handle, the `?doc=` parameter — keys off this and not
   * off {@link documentPath}.
   */
  documentId?: string;
  /**
   * Id of the PROJECT whose manifest owns {@link documentId} (stability test
   * 2026-12-09, B1). A document id is only unique within its project — two
   * projects can carry the same id — so "is this document already open?" must
   * compare project AND document (Thomas, 2026-12-09). Written wherever
   * `documentId` is written, from the project the row was read from, and never
   * re-labelled: a switch whose unload was refused keeps the OLD project here.
   */
  documentProjectId?: string | null;
}

export function freshShell(base: SceneBase, name: string): WorkspaceShell {
  return {
    id: 'draft',
    name,
    base,
    createdAt: new Date().toISOString(),
    transient: false,
  };
}

export function workspaceShellOf(scene: RvScene): WorkspaceShell {
  return {
    id: scene.id,
    name: scene.name,
    base: scene.base,
    createdAt: scene.createdAt,
    parentId: scene.parentId,
    // Whitelist, not blacklist: content is persistent unless an open path
    // explicitly says it is somebody else's (plan-386 §2.5).
    transient: false,
    description: scene.description,
    ...(scene.classification ? { classification: scene.classification } : {}),
  };
}

/**
 * The identity of the document this store has open, or null.
 *
 * The same statement `_loadIntoWorkspace` writes into the cross-mode handle,
 * asked of the store directly — because the BIND may not read that handle: a
 * global "who is showing what" pointer is a lookup, and the doctrine
 * (rv-document-stack.ts:11-19, plan-710 R1) is that a living document is
 * HANDED OVER, never looked up. The editor compares identities, and then asks
 * this store for the instance.
 *
 * Narrow on purpose, exactly as over there: a scene identity is the SAVED
 * scene, so a fork (which keeps the source's base while being a different,
 * unsaved document) answers null rather than the original's id — the false
 * positive `sameDocumentBase` exists to avoid (plan-711 risk 8).
 *
 * An UNSAVED workspace on a builtin model answers too (the plan-711 /fix):
 * its stable URL is the very identity `_loadIntoWorkspace` publishes as
 * "what is on screen", so both sides of the editor's comparison come from
 * the same load and the fork false-positive cannot arise. Without this
 * branch a mode switch on the demo scene reopened the base FILE from bytes,
 * and everything the scene had placed on top was simply not there.
 */
export function documentIdentityOf(
  ws: Pick<WorkspaceShell, 'base' | 'transient' | 'documentId' | 'documentPath' | 'documentProjectId' | 'name'> | null,
  saved: Pick<RvScene, 'id' | 'name'> | null,
): AssetBase | null {
  const base = ws?.base;
  if (!base || ws?.transient) return null;
  // plan-716 §2.5 / R1-I5 — the Phase-3 transition, stated in one line: the
  // CONSTRUCTOR and its signature are untouched, and the value handed to it is
  // the documentId. Phase 4 collapses the kind itself; until then a document
  // and a saved scene answer in the same shape, which is what keeps
  // `sameDocumentBase` — and therefore the plan-711 bind — working across the
  // change. The dashboard writes the identical shape for its scene cards
  // (`sceneDocumentBase(row.id, …)`), so the two can only agree.
  const documentId = ws?.documentId;
  if (documentId) {
    // The row's path travels IN the identity: a document is a file, and the
    // editor that binds this identity must see where it lives — that is what
    // lets its breadcrumb name the real location instead of "Scenes", and
    // what keeps a re-open after the bind addressed by path. `sameDocumentBase`
    // compares the project and row ids, so carrying the path changes no pairing.
    return documentBase(
      documentId,
      ws?.name || documentId,
      ws?.documentPath ?? '',
      ws?.documentProjectId,
    );
  }
  if (saved && base.kind === 'scene-glb' && base.sceneId === saved.id) {
    return sceneDocumentBase(saved.id, ws?.name || saved.name, ws?.documentProjectId);
  }
  if (base.kind === 'builtin' && !isBytesSourceUrl(base.url)) {
    return { kind: 'builtinModel', url: base.url, name: ws?.name || base.label };
  }
  return null;
}

/**
 * The project whose manifest owns the document {@link documentIdentity}
 * names, or null when no document is loaded (stability test 2026-12-09, B1).
 *
 * A document id is unique within ITS project only, so an "already open"
 * answer has to compare both: the same id in another project is another
 * document (Thomas, 2026-12-09: "always extend the comparison by the project").
 */
export function documentProjectIdOf(
  ws: Pick<WorkspaceShell, 'documentId' | 'transient' | 'documentProjectId'> | null,
): string | null {
  if (!ws?.documentId || ws.transient) return null;
  return ws.documentProjectId ?? null;
}

/** Read at the call site so project captures stay before the same awaits. */
export function currentProjectId(): string | null {
  return getProjectStore().getProject()?.id ?? null;
}

/** An explicit null owner stays null; only an omitted owner uses the load's project. */
export function documentProjectIdAtLoad(projectId: string | null | undefined, projectIdAtLoad: string | null): string | null {
  return projectId !== undefined ? projectId : projectIdAtLoad;
}

/** Compute the `?scene=<value>` form for a given workspace base. */
export function urlValueForBase(base: SceneBase): string | null {
  if (base.kind === 'empty') return 'empty';
  // A base whose URL is a source of bytes has no address a reload could be
  // pointed at. Dropping `?scene=` says so; the previous behaviour wrote
  // `builtin:<uuid-of-a-dead-blob-url>`, which resolved to nothing on reload —
  // the same outcome, spelled as data. Naming the FILE instead would be worse
  // than either: `builtin:Belt.glb` is exactly what main.ts's boot matcher
  // compares against the bundled models, so a project asset could reopen as an
  // unrelated model of the same name.
  if (base.kind === 'builtin' && isBytesSourceUrl(base.url)) return null;
  // A saved GLB scene is routed by its own id, which is what `?scene=<id>`
  // already means — the boot path resolves it through `openScene`.
  if (base.kind === 'scene-glb') return base.sceneId;
  // For built-ins, prefer the filename — short, stable, matches main.ts boot
  // matcher which checks `entries.find(e => e.filename === wanted || ...)`.
  const filename = base.url.split('?')[0].split('/').pop() ?? base.url;
  return 'builtin:' + filename;
}

/**
 * The per-base draft scope, read at the call site like {@link currentProjectId}: a notice names the scope its write ran in.
 * Read-only on purpose: plan-716 F1 keeps the writing half of rv-scene-storage out of SceneStore, so the scope
 * comes through this module instead of a fourth import in scene-store.ts (plan-2803).
 */
export function currentDraftScope(): string | null {
  return getDraftScope();
}
