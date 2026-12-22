// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Byte reload and marker-draft persistence, loaded by their actions (plan-2492).
 * The op log remains the truth (node-identity 12); reload uses the one scene
 * recipe (bake-picking 1, 2), and drafts keep their write expectation
 * (documents-projects 6, 7). No normal scene open imports this module.
 */
import type { RVViewer } from '../../rv-viewer';
import type { RvOp } from '../../ops/rv-unified-ops';
import type { RvScene } from './rv-scene-types';
import { baseLabelOf, RV_SCENE_SCHEMA_VERSION } from './rv-scene-types';
import type { SceneEditsSettings } from './rv-scene-edits';
import { getProjectStore } from '../../project/project-store';
import { markLocalInputBytes } from '../../engine/rv-script-trust';
import { copyIntegrationInput, isIntegrationBase } from '../../engine/rv-integration-base-origin';
import type { SceneBaseSwitch } from './scene-base-switch';
import type { DraftBaseRef } from './scene-base-store';
import type { SceneStore } from './scene-store';

const sceneGlbIo = () => import('./rv-scene-glb-io');
type Workspace = Pick<RvScene, 'id' | 'name' | 'base' | 'createdAt' | 'parentId' | 'description'> & { transient: boolean; documentId?: string };

interface ReprojectionHost {
  workspace(): Workspace | null;
  ensureBaseBytes(): Promise<ArrayBuffer | null>;
  settings(): SceneEditsSettings;
  setLoading(value: boolean): void;
  installBodyUrl(glb: Uint8Array): string;
  adoptFromLoadedGlb(opts: { persistCamera: boolean; ops?: readonly RvOp[] }): void;
}

/** Store-internal adapter; the caller keeps its workspace guard after the lazy import. */
export function reprojectSceneStoreFromBaseBytes(
  viewer: RVViewer, store: SceneStore, over?: { bytes: ArrayBuffer; ops: readonly RvOp[] },
  plannerOps: readonly RvOp[] = [],
): Promise<void> {
  return reprojectFromBaseBytes(viewer, {
    workspace: () => store['_workspace'],
    ensureBaseBytes: () => store['_ensureBaseBytes'](),
    settings: () => store['_settings'],
    setLoading: (value) => { store['_loading'] = value; store['_busy'] = value; store['_notify'](); },
    installBodyUrl: (glb) => store['_installBodyUrl'](glb),
    adoptFromLoadedGlb: (opts) => store['_adoptFromLoadedGlb'](opts),
  }, over, plannerOps);
}

/**
 * Show the open workspace again from its CURRENT base bytes — without
 * touching the op log (plan-711 §2.2, the way back).
 *
 * Deliberately NOT `openScene()`. Every open path runs `_installOps`, which
 * REPLACES the document's history with the stored scene's — and on the return
 * from a bound editor session that history is the one thing that must
 * survive, because it is where the user's unsaved work (both projections'
 * worth) lives. So this is the load half of an open with the history half
 * left out, which is precisely what a recompose asks its host for.
 *
 * The bytes are whatever {@link adoptProjectedBaseBytes} last installed, i.e.
 * the authored tree the editor exported. They already contain BOTH halves —
 * the scene overlay came in through the bake on the way over, the editor's
 * structure was authored on top — which is why the caller replays nothing
 * onto this tree. An untouched editor leaves the base unchanged, so any
 * pre-existing planner operations after that base still need to be shown.
 */
export async function reprojectFromBaseBytes(
  viewer: RVViewer, host: ReprojectionHost, over?: { bytes: ArrayBuffer; ops: readonly RvOp[] },
  plannerOps: readonly RvOp[] = [],
): Promise<void> {
  const workspace = host.workspace();
  if (!workspace) return;
  // plan-2492: a base switch names the bytes and the ops folded onto them itself.
  const bytes = over?.bytes ?? await host.ensureBaseBytes();
  // A newer open replaced the workspace while the bytes were being fetched:
  // that open's load owns the viewer now, and reloading the captured
  // workspace over it would put a stale document on screen (the same race
  // the endProjectionHandover guard closes on the adopt side).
  if (host.workspace() !== workspace) return;
  if (!bytes) throw new Error('The scene could not be shown again — its bytes are unavailable.');
  host.setLoading(true);
  try {
    // Exact buffer proof: arbitrary override bytes and blob URLs confer no trust.
    // The copy carries the origin the base bytes already hold (copyIntegrationInput),
    // so an ordinary reprojection of a document opened from a local read (folder,
    // CONNECT folder) keeps that proof instead of being re-classified from the
    // fresh blob URL below as foreign-or-unknown.
    // Undo to the original file carries its existing read-boundary provenance.
    const data = copyIntegrationInput(bytes);
    if (over && !workspace.transient && workspace.documentId && isIntegrationBase(bytes)) markLocalInputBytes(data);
    const url = host.installBodyUrl(new Uint8Array(bytes));
    await viewer.loadScene({
      id: workspace.id,
      name: workspace.name,
      base: { kind: 'builtin', url, label: baseLabelOf(workspace.base) },
      createdAt: workspace.createdAt,
      modifiedAt: new Date().toISOString(),
      schemaVersion: RV_SCENE_SCHEMA_VERSION,
      parentId: workspace.parentId,
      description: workspace.description,
      // Empty for an authored return, exactly as `_resolveLoad` hands a body-backed
      // scene over: the bytes already are the ops. An unchanged base still needs
      // its planner suffix. The document's own log is untouched and stays the truth.
      edits: { ops: [...(over?.ops ?? plannerOps)], settings: { ...host.settings() } },
      // plan-2492: a base switch keeps the identity the document was opened with
      // (the url above is a blob: — bytes, not identity; see `_resolveLoad`).
    }, undefined, {
      preserveDocumentOpen: true,
      ...(over && workspace.base.kind === 'builtin' ? { identityUrl: workspace.base.url } : {}),
      data,
    });
    // The same adoption a body-backed load performs — the placements in these
    // bytes are reference nodes the planner has to be told about, or the user
    // comes back to a layout they cannot select.
    host.adoptFromLoadedGlb({ persistCamera: false, ops: over?.ops });
  } finally {
    host.setLoading(false);
  }
}

interface DraftDeltaHost {
  workspace: Workspace;
  ops(): readonly RvOp[];
  baselineFloor(): number;
  baseSwitch: SceneBaseSwitch | null;
  deltaRoot(): DraftBaseRef | null;
  baseBytes(): { key: string; bytes: ArrayBuffer } | null;
  baseSha(slot: string): string | undefined;
  clearBytesCache(slot: string): void;
}

/** Preserve the workspace and switch captured by the store before its lazy import. */
export function writeSceneStoreDraftDelta(
  store: SceneStore, workspace: Workspace, baseSwitch: SceneBaseSwitch | null,
  slot: string, expectedRevision: string | null,
): Promise<string | null | undefined> {
  return writeSceneDraftDelta({
    workspace, ops: () => store['_ops'], baselineFloor: () => store['_doc'].baselineFloor,
    baseSwitch, deltaRoot: () => store['_deltaRoot'], baseBytes: () => store['_baseBytes'],
    baseSha: (key) => store['_draftBaseShaFor'](key),
    clearBytesCache: (key) => { if (store['_bytesCache']?.slot === key) store['_bytesCache'] = null; },
  }, slot, expectedRevision);
}

/**
 * plan-2492: with a stored marker base the draft is a small RECORD (base
 * reference + the ops after it), not a baked body — `scene-base-store.ts`.
 * `undefined` = no stored base applies, the caller bakes; `null` = nothing written.
 */
export async function writeSceneDraftDelta(
  host: DraftDeltaHost, slot: string, expectedRevision: string | null,
): Promise<string | null | undefined> {
  const ws = host.workspace;
  const sw = host.baseSwitch;
  // plan-546: the stamp is the revision of the file the session was opened on, whatever
  // form the draft is written in. A document knows it by its slot; a plain-URL built-in
  // by what the store remembered when it read the file (never a fetch - plan-2624 D24).
  const baseSha = host.baseSha(slot) ?? (slot.startsWith('draft/builtin:')
    ? await (await import('./rv-url-draft-freshness')).urlDraftBaseSha(ws, ws.base, slot)
    : undefined);
  const written = await (await import('./scene-base-store')).writeDraftDelta({
    io: await sceneGlbIo(), slot, name: ws.name, projectId: getProjectStore().getProject()?.id ?? null,
    ops: () => host.ops(), baselineFloor: () => host.baselineFloor(),
    markerBase: async (id) => { const bytes = await sw?.bytesOf(id); return sw && bytes ? sw.bases.persist(id, bytes) : null; },
    rootBase: host.deltaRoot(), rootBytes: () => {
      const base = host.baseBytes(), root = host.deltaRoot();
      return base?.key === `slot:${root?.slot}:${root?.sha256}` ? base.bytes : null;
    },
    expectedRevision, createdAt: ws.createdAt, baseSha,
  });
  if (!written) return written;
  host.clearBytesCache(slot);
  return written.revision;
}
