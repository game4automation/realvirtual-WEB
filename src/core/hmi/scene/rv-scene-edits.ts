// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-edits — the SCENE-lineage op payloads and their folding helpers.
 *
 * Edits to a Scene are stored as an ordered array of {@link RvOp} records — the
 * ONE op vocabulary (`core/ops/rv-unified-ops.ts`). Each op is immutable,
 * carries its own inverse (`prev`), and can be replayed deterministically on top
 * of the base GLB to materialise the live state (component overrides + planner
 * placements + camera preset).
 *
 * ── What plan-710 removed from this file ────────────────────────────────────
 *
 * Until plan-710 this module also declared a SECOND op union — `EditOp` /
 * `PrimitiveEditOp` / `CompositeOp` — plus its own `canCoalesce` / `mergeOps` /
 * `describeOp`, each a hand-maintained twin of the unified function next to it.
 * Every apply crossed the two vocabularies through an up-/downcast. The names
 * are gone and the twins with them; what stays here is what is genuinely
 * scene-specific: the per-kind PAYLOAD interfaces (which the union imports),
 * `materialise()` and `inverseOp()`.
 *
 * This module is **pure** — no Three.js, no DOM, no localStorage, no plugin
 * references.
 *
 * The actual application of ops to the live scene lives in
 * `rv-scene-executors.ts`; the queue / transaction machinery lives in
 * `core/ops/rv-document.ts`.
 */

import type { AssetOverrides, AssetReference } from '../../engine/rv-asset-reference';
import type { RVExtrasOverlay } from '../../engine/rv-extras-overlay-store';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import { ROOT_OCCURRENCE } from '../../engine/rv-node-id';
import { isRootComponentType, type RootComponentType } from '../../engine/rv-root-component-types';
import { isSceneSettingsPatchField, type SceneSettingsStartSharing } from '../../engine/rv-scene-settings-fields';
import { isUnsafeObjectKey, ownValue } from '../../engine/rv-safe-keys';
import type {} from '../placement-write-guards';
import type { PlacedComponent } from '../../../plugins/layout-planner/rv-layout-store';
import type { ModelCameraStart } from '../camera-startpos-types';
import type { RvConnection, ConnectionType } from '../../engine/rv-connection-registry';
import type { NodeIdMap } from '../../engine/rv-subtree-instantiate';
import type {
  RvOp,
  RvOpHeader,
  RvPrimitiveOp,
  RvSceneOp,
  RvScenePrimitiveOp,
} from '../../ops/rv-unified-ops';

// ─── Edit operations ────────────────────────────────────────────────────

/**
 * Common header fields on every scene-lineage op payload.
 *
 * Structurally the unified `RvOpHeader`; kept local so this module stays a leaf
 * of the union rather than a cycle through it.
 */
export interface SceneOpHeader {
  /** Stable id (`op_<base36-time>_<rand6>`) used for stack identity and coalescing. */
  id: string;
  /** Wall-clock timestamp at the moment the op was created. Display-only. */
  ts: number;
  /** Op-shape version. Bump + add a migrator when a kind's payload changes. */
  schemaV: 1;
  /** Optional: node path that should be selected after forward / before inverse. */
  selectionAfter?: string | null;
  selectionBefore?: string | null;
}

/** Set a single field on `userData.realvirtual[componentType][fieldName]`. */
export interface SetFieldOp extends SceneOpHeader {
  kind: 'setField';
  nodePath: string;
  componentType: string;
  fieldName: string;
  value: unknown;
  /** Original value (deep-cloned for objects/arrays). Used by inverse. */
  prev: unknown;
  /**
   * Atomic socket reference edit, including qualifiers; on AssetOverrides this
   * marks the socket-changing byAddress write (value/prev remain the whole bag).
   * Undefined value means absent, including the inverse of filling an empty socket.
   * Downgrade limit: schemaV 1 readers predating plan-2410 ignore this optional
   * modifier and cannot safely replay these ops (qualifiers/atomicity are lost).
   * Save/bake to GLB before opening in such a reader; do not downgrade the op log.
   */
  socketReference?: { value?: Record<string, unknown>; prev?: Record<string, unknown> };
  /** plan-2599: owner placement id — see {@link placementOwnerOf}. Never a target. */
  placementId?: string;
}

/** Remove a field — restores the GLB-default value via inverse `prev`. */
export interface UnsetFieldOp extends SceneOpHeader {
  kind: 'unsetField';
  nodePath: string;
  componentType: string;
  fieldName: string;
  /** Pre-removal value, restored on undo. */
  prev: unknown;
  /** plan-2599: owner placement id — see {@link placementOwnerOf}. Never a target. */
  placementId?: string;
}

/** One scene-extras field. Undefined means absent; null remains a stored value.
 * JSON may omit an undefined value/prev; reading the missing key restores that meaning.
 */
export interface SetRootComponentFieldOp extends RvOpHeader {
  kind: 'setRootComponentField';
  component: RootComponentType;
  field: string;
  value: unknown;
  prev: unknown;
  /** Preserve component absence on undo/replay; older ops leave empty blocks intact. */
  componentWasAbsent?: boolean;
}

export type RootComponentPatch = Partial<Record<RootComponentType, Record<string, unknown>>> & {
  removeEmpty?: Partial<Record<RootComponentType, boolean>>;
};

/** Only declared components on the actual document root use the scene-extras op.
 * All other edits retain the existing node/placement op and its refusal.
 * Keep routing synchronous, before the op enters the document queue.
 */
export function routeRootComponentField<T extends RvOp>(op: T, registry: NodeRegistry | null | undefined): T | SetRootComponentFieldOp {
  if ((op.kind !== 'setField' && op.kind !== 'unsetField') || !isRootComponentType(op.componentType) || !registry) return op;
  if (op.componentType === 'SceneSettings' && !isSceneSettingsPatchField(op.fieldName)) return op;
  const node = registry.getNode(op.nodePath);
  if (!node || node !== registry.rootOfOccurrence(ROOT_OCCURRENCE)) return op;
  return {
    id: op.id, ts: op.ts, schemaV: op.schemaV,
    selectionBefore: op.selectionBefore, selectionAfter: op.selectionAfter,
    kind: 'setRootComponentField', component: op.componentType, field: op.fieldName,
    value: op.kind === 'setField' ? deepCloneJSON(op.value) : undefined,
    prev: deepCloneJSON(op.prev),
    ...(op.componentType === 'SceneSettings'
      ? { componentWasAbsent: !Object.hasOwn(node.userData.realvirtual ?? {}, op.componentType) } : {}),
  };
}

// ─── Placement owner (plan-2599) ─────────────────────────────────────────
//
// An op that edits a node inside a live planner placement carries the id of
// that placement (`placementId`, the identity `removePlacement` carries), so
// `materialise` can drop its edits when the placement is removed. An identity,
// not a path (node-identity 1): it never names a target and is never resolved
// again after the document captured it (`RvDocument`, K5/K6).

/** Kinds whose `placementId` names their TARGET placement, never an owner. */
function targetsPlacement(op: RvPrimitiveOp): boolean {
  return op.kind === 'addPlacement' || op.kind === 'removePlacement' || op.kind === 'transformPlacement';
}

/** The owner stamp of a recorded op, as recorded — never resolved. */
export function placementOwnerOf(op: RvPrimitiveOp): string | undefined {
  if (targetsPlacement(op)) return undefined;
  const id = (op as { placementId?: unknown }).placementId;
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * The owner of a NEW op, read from the live tree ONCE: the nearest ancestor of
 * its target (self included) that is a planner record root (`_layoutId`).
 * A node the op creates is looked up by its parent. Nested reference roots carry
 * no `_layoutId`, so their content belongs to the enclosing planner record.
 */
export function resolvePlacementOwner(op: RvPrimitiveOp, registry: NodeRegistry | null | undefined): string | undefined {
  // No exact lookup (a partial registry double) = no owner; never a guessing stage instead.
  if (!registry || typeof registry.getNodeExact !== 'function' || targetsPlacement(op)) return undefined;
  const o = op as { nodePath?: unknown; rootPath?: unknown; sourcePath?: unknown; nodePaths?: unknown };
  let path = op.kind === 'addNode' ? op.spec?.parentPath
    : o.nodePath ?? o.rootPath ?? o.sourcePath ?? (Array.isArray(o.nodePaths) ? o.nodePaths[0] : undefined);
  if (typeof path !== 'string') return undefined;
  if (op.kind === 'createNode' || op.kind === 'cloneNode' || op.kind === 'importCad') path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  type Walk = { parent: Walk | null; userData?: Record<string, unknown> } | null;
  // An identity classification: exact lookups only (node-identity 4) — no
  // sanitising, suffix or name stage that could answer for another placement.
  let start = registry.getNodeExact(path) as Walk;
  // A target the tree does not hold yet (content of a placement whose geometry is
  // still loading, e.g. placed in the same composite): its nearest existing
  // ancestor along the op's own path — the placement root once that exists.
  for (let p = path; !start && p.includes('/');) {
    p = p.slice(0, p.lastIndexOf('/'));
    start = registry.getNodeExact(p) as Walk;
  }
  for (let n = start; n; n = n.parent) {
    const id = n.userData?._layoutId;
    if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

/** First prev reconstructs the basis even when loaded bytes already contain the edit. */
export function rootComponentsBeforeOps(ops: readonly RvOp[]): RootComponentPatch {
  const before: RootComponentPatch = {};
  collectRootComponents(ops, before, true);
  return before;
}

/** Last write wins, recursively in command/transaction order. */
export function rootComponentsFromOps(ops: readonly RvOp[]): RootComponentPatch {
  const patch: RootComponentPatch = {};
  collectRootComponents(ops, patch, false);
  return patch;
}

function collectRootComponents(ops: readonly RvOp[], patch: RootComponentPatch, basis: boolean): void {
  for (const op of ops) {
    if (op.kind === 'composite') { collectRootComponents(op.ops, patch, basis); continue; }
    if (op.kind !== 'setRootComponentField') continue;
    assertRootComponentField(op.component, op.field);
    if (op.componentWasAbsent) (patch.removeEmpty ??= {})[op.component] = true;
    const fields = patch[op.component] ??= {};
    if (!basis || !Object.prototype.hasOwnProperty.call(fields, op.field)) {
      fields[op.field] = deepCloneJSON(basis ? op.prev : op.value);
    }
  }
}

export function assertRootComponentField(component: string, field: string): void {
  if (!isRootComponentType(component)) throw new Error(`Component "${component}" cannot store fields in scene extras.`);
  if (component === 'SceneSettings' && !isSceneSettingsPatchField(field)) throw new Error(`SceneSettings field "${field}" requires its existing setting command.`);
  if (isUnsafeObjectKey(field)) throw new Error(`Unsafe component field "${field}".`);
}

/** Shared boundary for the live root, replay and bake. Clone blocks for inspector readers. */
export function writeRootComponentPatch(rv: Record<string, unknown>, patch: RootComponentPatch): void {
  for (const [component, fields] of Object.entries(patch)) {
    if (component === 'removeEmpty') continue;
    for (const [field, value] of Object.entries(fields)) {
      assertRootComponentField(component, field);
      const previous = ownValue(rv, component);
      const next = { ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}) } as Record<string, unknown>;
      if (value === undefined) delete next[field];
      else next[field] = deepCloneJSON(value);
      rv[component] = next;
    }
    const block = ownValue(rv, component);
    if (patch.removeEmpty?.[component as RootComponentType] && block && typeof block === 'object'
      && Object.keys(block).length === 0) delete rv[component];
  }
}

/** Add a planner placement (catalog-spawned object). */
export interface AddPlacementOp extends SceneOpHeader {
  kind: 'addPlacement';
  /** Full placement record. `placement.id` is the stable handle for the
   *  placement throughout subsequent transform / remove ops. */
  placement: PlacedComponent;
}

/** Remove a planner placement by id. Carries the full snapshot for undo. */
export interface RemovePlacementOp extends SceneOpHeader {
  kind: 'removePlacement';
  placementId: string;
  placement: PlacedComponent;
  /** Own live block at deletion; null records its absence, omitted keeps legacy fallback. */
  liveAssetOverrides?: AssetOverrides | null;
  /** Document-relative NodeId address; null = default parent.
   * Absent with other restore fields = unaddressable parent; all fields absent = legacy undo. */
  parentAddress?: string | null;
  /** Index immediately before this root was removed (composite undo is LIFO). */
  siblingIndex?: number;
  /** Independent live reference snapshot; null = the root carried no reference. */
  liveAssetReference?: AssetReference | null;
  /**
   * The placement root's runtime path at removal (6.10.1). Since plan-2599 the
   * secondary fold only: `materialise` drops a removed placement's edits by their
   * owner stamp ({@link placementOwnerOf}), before any path fold; this path still
   * drops UNSTAMPED edits at/under it (logs recorded before the stamp, e.g. a
   * 6.10.1 draft continued now). Optional: older logs and inverse-built ops carry none.
   */
  nodePath?: string;
}

/** Move / rotate / scale a placement. */
export interface TransformPlacementOp extends SceneOpHeader {
  kind: 'transformPlacement';
  placementId: string;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  prev: {
    position: [number, number, number];
    rotation: [number, number, number];
    scale: [number, number, number];
  };
}

// Moving / rotating an EXISTING scene node (e.g. a dragged IK path waypoint) is
// the unified `transformNode` op WITHOUT `scale` — see `RvNodeTransform` in
// `core/ops/rv-unified-ops.ts`. The absent scale is the scene lineage itself:
// GLB nodes may carry mirror scale that must survive, so the scene executor
// writes position and quaternion only and `[1,1,1]` is never substituted. For
// op-created nodes the transform folds into the addNode spec at materialise
// time — this op only reaches the loader for base-GLB nodes.
//
// Before plan-710 the same op existed a second time under the name
// `setNodeTransform`, with `position`/`quaternion` flat on the record. Logs in
// that shape are still readable: `normalizePersistedSceneOp` renames them where
// a persisted log enters the session.

// ─── WebComponent script code (plan-210 JS-in-GLB authoring) ─────────────
//
// The per-node script lives in the scene state as a `WebComponent` component
// override (`overlay.nodes[path].WebComponent.Code`) — the same shape §7 of
// plan-210 defines for `rv_extras`, so the future GLB export (plan-187)
// serialises it without translation. Only `Code` gets a dedicated op kind
// (keystroke coalescing + code-aware history labels); the remaining
// `WebComponent` fields (Active / ApiVersion / Language / DesSafe / TypeId)
// are edited through the existing generic `setField` op.
//
// Persistence: setCode ops ride the existing draft autosave / save pipeline
// (`rv-scene-storage.ts`) unchanged. Quota note: script sources are a few KB
// per node — well within the localStorage budget, and coalescing keeps a
// typing run to ONE op (with one code string) in the history, so no special
// storage mechanism is needed. writeScene/writeDraft already swallow quota
// errors and surface them to the caller.

/** Component-type key of the script component inside `userData.realvirtual`. */
export const WEB_COMPONENT_TYPE = 'WebComponent';
/** Field name of the script source on the WebComponent. */
export const WEB_COMPONENT_CODE_FIELD = 'Code';

/** Set the WebComponent script code on a node. Coalesces per keystroke run. */
export interface SetCodeOp extends SceneOpHeader {
  kind: 'setCode';
  nodePath: string;
  /** New script source. */
  code: string;
  /** Previous source; undefined when the node had no `WebComponent.Code` yet. */
  prev: string | undefined;
  /** plan-2599: owner placement id — see {@link placementOwnerOf}. Never a target. */
  placementId?: string;
}

// ─── Typed connections (plan-259) ─────────────────────────────────────────
//
// Connection edges + user-defined type signatures are top-level rv-ODT data
// (`Connections` block). In the editor they live in the op log via dedicated
// op kinds (modelled on `setCode`): materialise() folds them into flat arrays
// that the ConnectionSystemPlugin applies onto the session registry after the
// base GLB (with its authored connections) has loaded.

/** Add one connection edge. Inverse: removeConnection. */
export interface AddConnectionOp extends SceneOpHeader {
  kind: 'addConnection';
  connection: RvConnection;
}

/** Remove one connection edge (full snapshot carried for undo). */
export interface RemoveConnectionOp extends SceneOpHeader {
  kind: 'removeConnection';
  connectionId: string;
  connection: RvConnection;
}

/** Add or replace a user-defined connection type signature. */
export interface SetConnectionTypeOp extends SceneOpHeader {
  kind: 'setConnectionType';
  connectionType: ConnectionType;
  /** Previous signature of the same type name (undefined = newly created). */
  prev: ConnectionType | undefined;
}

/** Remove a user-defined connection type signature (edges of the type stay). */
export interface RemoveConnectionTypeOp extends SceneOpHeader {
  kind: 'removeConnectionType';
  /** Full snapshot for undo. */
  connectionType: ConnectionType;
}

/** Set or clear the per-scene camera start preset. */
export interface SetCameraOp extends SceneOpHeader {
  kind: 'setCamera';
  preset: ModelCameraStart | null;
  prev: ModelCameraStart | null;
}

// ─── Scene settings (plan-2330 Phase 3a) ─────────────────────────────────
//
// `SceneSettings` lives on the scene ROOT (`scenes[0].extras`), which is not a
// glTF node, so a `setField` cannot address it (the bake resolves node paths to
// node indices). A scene setting that is a DOCUMENT edit with undo therefore has
// its own op kind, modelled on `setCamera`: `materialise()` folds it into
// `MaterialisedEdits.sceneSettings`, the bake writes it into the `SceneSettings`
// block, the executor writes the live root: step rate applies at reset, physics at
// load. Only the fields listed in {@link SceneSettingOpField} are edited this way.

/** The `SceneSettings` fields edited through {@link SetSceneSettingOp}. */
export type SceneSettingOpField = keyof SceneSettingValues;
type SceneSettingValues = {
  fixedTimeStepHz: number; physicsEnabled: boolean; gridSizeMm: number;
  // History also replays invalid stored predecessors. Commands validate new inputs.
  collisionPairs: unknown; collisionStartToleranceMm: unknown; collisionStartToleranceDeg: unknown;
};

/** Field-discriminated values; `null` removes the field ("no opinion"). */
export type SetSceneSettingOp = { [F in SceneSettingOpField]: SceneOpHeader & {
  kind: 'setSceneSetting';
  field: F;
  value: SceneSettingValues[F] | null;
  /** The value before the edit (`null` = absent). Used by inverse. */
  prev: SceneSettingValues[F] | null;
} }[SceneSettingOpField];

/** The scene-setting fields an op log touched: present key = touched, `null` = removed. */
export type SceneSettingsPatch = { [F in SceneSettingOpField]?: SceneSettingValues[F] | null };

/** Every {@link SceneSettingOpField}, for code that walks them. */
export const SCENE_SETTING_OP_FIELDS: readonly SceneSettingOpField[] = Object.freeze([
  'fixedTimeStepHz', 'physicsEnabled', 'gridSizeMm',
  'collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg',
]);

/**
 * plan-2330 (review B1, node-identity 12) — what each op-driven scene setting was
 * BEFORE `ops`: the `prev` of the first `setSceneSetting` op that touches it (`null` =
 * absent). A key is present only for a field the log touches.
 *
 * The scene store keeps the file's own value of these fields as the base the op log
 * is folded onto at save. Bytes it loads may already CONTAIN the log's results (the
 * editor handback re-projects from its export); reading the base from those would
 * turn an op result into the base, and an undo of the op would then be saved as the
 * very value it took back. The op log is the only truth for the edit, so the base of
 * a field the log touches comes from the log.
 */
export function sceneSettingsBeforeOps(ops: ReadonlyArray<RvOp>): SceneSettingsPatch {
  const before: SceneSettingsPatch = {};
  for (const op of flattenOps(ops)) {
    if (op.kind !== 'setSceneSetting' || op.field in before) continue;
    Object.assign(before, { [op.field]: op.prev });
  }
  return before;
}

// ─── Integrate reference: the base-switch marker (plan-2492) ─────────────
//
// The op and what it means are in `rv-scene-base-switch-op.ts` (types only).

export type {
  IntegrateReferenceTarget, IntegrateReferenceOp, IntegratedReferenceEdit, EditorReturnOp, BaseSwitchOp,
} from './rv-scene-base-switch-op';
import type { IntegratedReferenceEdit } from './rv-scene-base-switch-op';

// Compatibility exports for existing scene callers and tests.
export {
  isBaseSwitchOp, opsAfterBaseSwitch, componentsInBase, sceneComponentRemovalRefusal,
  SceneBaseComponentError, type SceneBaseComponentKeys,
} from './scene-component-guard';

/** Describes a node to create at runtime (op-log `addNode`). Factory-based
 *  components only (e.g. IKTarget) — Drive/signals are not constructed here. */
export interface NodeSpec {
  parentPath: string;
  name: string;
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale: [number, number, number];
  /** userData.realvirtual content: { ComponentType: { field: value, … } }. */
  components: Record<string, Record<string, unknown>>;
}

/** Create a new node (e.g. an inserted IK path waypoint) under an existing parent. */
export interface AddNodeOp extends SceneOpHeader {
  kind: 'addNode';
  /** Resulting full path of the new node (parentPath + '/' + name). */
  nodePath: string;
  spec: NodeSpec;
  /**
   * plan-769 Phase 2 (F11): the node's id under key `node` — minted on the FIRST
   * apply and written back here, so undo/redo, a reload of the op log and a remote
   * peer give the node the same id. Runtime only (never persisted into a GLB, F17).
   */
  idMap?: NodeIdMap;
  /** plan-2599: owner placement id (from `spec.parentPath`) — see {@link placementOwnerOf}. */
  placementId?: string;
}

/** Remove a node created by an `addNode` op (inverse / delete of an added node).
 *  Carries the full spec so undo can re-create it. Removal only affects nodes
 *  marked as op-created — original GLB nodes are unaffected — unless the op is
 *  `authored` (plan-628 8.7). */
export interface RemoveNodeOp extends SceneOpHeader {
  kind: 'removeNode';
  nodePath: string;
  spec: NodeSpec;
  /**
   * plan-628 8.7 (E36): the target is an AUTHORED node (from the file, no
   * `__rvAdded`) that is removed persistently. Folds into the `removedNodes`
   * category, is replayed on load and dropped from the GLB on save. The executor
   * honours it ONLY when the live subtree passes `isAuthoredRemovalEligible`
   * (`rv-scene-loader.ts`); for every other node it stays the old no-op.
   */
  authored?: true;
  /** plan-769 Phase 2: the removed node's id (key `node`) — undo re-creates it with it. */
  idMap?: NodeIdMap;
  /** plan-2599: owner placement id — see {@link placementOwnerOf}. Never a target. */
  placementId?: string;
}

// The composite (transaction) op and the union over these payloads live in
// `core/ops/rv-unified-ops.ts` — `RvCompositeOp`, `RvSceneOp` /
// `RvScenePrimitiveOp`. There is exactly one union, derived from the origin
// table, so a payload declared here reaches the scene executor by construction.

// ─── Container types ────────────────────────────────────────────────────

/** Loaded basis; authored settings are folded over it through the op history. */
export interface SceneEditsSettings extends SceneSettingsStartSharing {
  /** Absent means the loaded file has no catalogue opinion, just like the grid. */
  catalogUrls?: string[];
  gridSizeMm?: number;
  /**
   * plan-2330: the file's `SceneSettings.fixedTimeStepHz` (Hz) as loaded; absent =
   * the file has no opinion. Edits go through `setSceneSetting` ops, folded over
   * this value at save (`MaterialisedEdits.sceneSettings`).
   */
  fixedTimeStepHz?: number;
  physicsEnabled?: boolean;
  collisionPairs?: 'Marked' | 'Automatic';
  collisionStartToleranceMm?: number;
  collisionStartToleranceDeg?: number;
}

/** What `RvScene.edits` becomes (added in PR C; PR A only ships the type). */
export interface SceneEdits {
  ops: RvOp[];
  settings: SceneEditsSettings;
}

/** A node to create after the base GLB loads (op-log `addNode`). */
export interface AddedNode {
  nodePath: string;
  spec: NodeSpec;
  /** plan-769 Phase 2: the node's runtime id (`idMap.node` of its `addNode` op). */
  idMap?: NodeIdMap;
}

/** A persisted local transform for a base-GLB node (op-log `transformNode`).
 *  Op-created nodes never appear here — their transform folds into the spec. */
export interface NodeTransformEntry {
  nodePath: string;
  position: [number, number, number];
  quaternion: [number, number, number, number];
}

/** The shape `materialise()` produces — fed into `loadGLB` and `applyPlacements`. */
export interface MaterialisedEdits {
  overlay: RVExtrasOverlay;
  placements: PlacedComponent[];
  cameraStart: ModelCameraStart | null;
  /** Only a final setCamera(null) clears the preset inherited from the base GLB. */
  cameraCleared?: boolean;
  addedNodes: AddedNode[];
  nodeTransforms: NodeTransformEntry[];
  /** Edit-op connection edges (plan-259) — applied ADDITIVELY on top of the
   *  GLB-authored `Connections` block by the ConnectionSystemPlugin. */
  connections: RvConnection[];
  /** Edit-op user-defined connection type signatures (plan-259). */
  connectionTypes: ConnectionType[];
  /**
   * plan-628 8.7: paths of AUTHORED nodes removed persistently (`removeNode`
   * with `authored: true`), in removal order. Applied after the base GLB loaded
   * and BEFORE `addedNodes` (an added node may reuse a removed name); the bake
   * drops them from the file. Optional so pre-8.7 literals stay valid;
   * `materialise()` always sets it.
   */
  removedNodes?: string[];
  /**
   * plan-769 Phase 7 (D23): moves of placements the BASE file already holds —
   * a `transformPlacement` whose placement has no `addPlacement` in the log
   * (it came in with the saved file and was adopted on open). Keyed by the
   * placement id, which is the reference node's `NodeId`; last write wins. The
   * bake patches only the TRS of that node; the load replay moves it before the
   * planner adopts it. Optional so older literals stay valid; `materialise()`
   * always sets it.
   */
  baselinePlacementTransforms?: Map<string, PlacementTransform>;
  /**
   * plan-769 Phase 7 (D23): ids of base-file placements a `removePlacement`
   * took out (no `addPlacement` in the log). The bake drops the node with that
   * `NodeId`; an id the file no longer holds is already in the target state.
   * An `addPlacement` with the same id puts it back. Optional like
   * {@link baselinePlacementTransforms}; `materialise()` always sets it.
   */
  removedPlacementIds?: string[];
  /**
   * plan-2330 Phase 3a: scene settings the log changed (`setSceneSetting`, last
   * write wins). A key that is present was touched (`null` = remove the field); a
   * missing key leaves the file's value alone. Optional so older literals stay
   * valid; `materialise()` always sets it.
   */
  sceneSettings?: SceneSettingsPatch;
  /**
   * plan-2492: placements that become own content in this bake (see
   * {@link IntegratedReferenceEdit}). Optional so older literals stay valid;
   * `materialise()` always sets it.
   */
  integratedReferences?: IntegratedReferenceEdit[];
  /** Declared component fields in scene extras; undefined field values remove a key. */
  rootComponents?: RootComponentPatch;
  /** plan-2580: fields whose last op is `unsetField`; the bake removes them from a stored override of placed content. Only when non-empty. */
  unsetFields?: UnsetFieldEntry[];
}

/** One field an `unsetField` removed last. */
export interface UnsetFieldEntry { nodePath: string; componentType: string; fieldName: string }

/** A placement's transform as the planner records it (rotation in degrees, XYZ order). */
export interface PlacementTransform {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

// ─── Constants + identity (shared with the asset editor's op log) ────────
//
// Extracted to `src/core/ops/rv-op-utils.ts` and re-exported here unchanged
// so existing imports keep working. The asset editor imports them from
// rv-op-utils directly (it must not depend on scene types).

export { MAX_OP_HISTORY, COALESCE_WINDOW_MS, freshOpId, deepCloneJSON } from '../../ops/rv-op-utils';
import { freshOpId, deepCloneJSON } from '../../ops/rv-op-utils';

// ─── Materialise (replay ops onto an empty workspace) ───────────────────

/**
 * Fold an op array into the materialised edit state — the shape the existing
 * loader pipeline already consumes (overlay → loadGLB, placements → planner,
 * camera → camera-startpos plugin).
 *
 * Pure function: no mutations, no async, no side effects. The result is
 * fully derived from `ops` (and only `ops`); replaying the same array
 * produces a structurally-equal output every time — the determinism property
 * the plan relies on for save/load round-trips.
 *
 * Composite ops are flattened recursively in apply order. Removal ops cancel
 * their corresponding adds. Transform ops update the live position/rotation/scale.
 *
 * plan-2599 (K3): an op stamped with a placement whose LAST add/remove in the
 * log is a remove is skipped BEFORE the path fold — a later placement that
 * reuses the name keeps its own fields at the same path. Undo takes the remove
 * out of the log, so the edits count again; redo removes them again.
 */
export function materialise(ops: ReadonlyArray<RvOp>): MaterialisedEdits {
  const overlay: RVExtrasOverlay = emptyOverlay();
  const placements = new Map<string, PlacedComponent>();
  const addedNodes = new Map<string, AddedNode>();
  const nodeTransforms = new Map<string, NodeTransformEntry>();
  const connections = new Map<string, RvConnection>();
  const connectionTypes = new Map<string, ConnectionType>();
  const removedNodes: string[] = [];
  const baselinePlacementTransforms = new Map<string, PlacementTransform>();
  const removedPlacementIds = new Set<string>();
  const atomicSocketReferences = new Set<string>();
  // plan-2646: derived only for this fold; an explicitly added component may
  // remain empty after its last field is unset. Never persist this provenance.
  const addedComponents = new Set<string>();
  let cameraStart: ModelCameraStart | null | undefined;
  const sceneSettings: SceneSettingsPatch = {};
  const integratedReferences: IntegratedReferenceEdit[] = [];
  const unsetFields = new Map<string, UnsetFieldEntry>();
  const flat = flattenOps(ops);
  // plan-2599: per placement id, is its last add/remove in the log a remove?
  const last = new Map<string, boolean>();
  for (const op of flat) {
    if (op.kind === 'addPlacement') last.set(op.placement.id, false);
    else if (op.kind === 'removePlacement') last.set(op.placementId, true);
  }
  // plan-2599: the overlay fields / node transforms a STAMPED op wrote last. The
  // legacy path fold of a removal leaves them alone; their identity decided above.
  const stampedFields = new Set<string>();
  const stampedTransforms = new Set<string>();

  for (const op of flat) {
    const owner = placementOwnerOf(op);
    if (owner && last.get(owner)) continue;
    if (op.kind === 'addNode' || op.kind === 'removeNode') atomicSocketReferences.delete(op.nodePath);
    if (op.kind === 'setField' || op.kind === 'unsetField') {
      const key = `${op.nodePath}\u0000${op.componentType}\u0000${op.fieldName}`;
      unsetFields.delete(key);
      if (op.kind === 'unsetField') unsetFields.set(key, { nodePath: op.nodePath, componentType: op.componentType, fieldName: op.fieldName });
      // A later write of the whole override record of a placement supersedes earlier unsets inside it.
      else if (op.componentType === 'AssetOverrides') {
        for (const [k, u] of unsetFields) if (u.nodePath === op.nodePath || u.nodePath.startsWith(`${op.nodePath}/`)) unsetFields.delete(k);
      }
    }
    if (op.kind === 'setField' && op.componentType === 'AssetReference' && op.socketReference) {
      atomicSocketReferences.add(op.nodePath);
    }
    if (op.kind === 'integrateReference') {
      for (const ref of op.references) {
        integratedReferences.push({
          placementId: ref.address.replace(/^#/, ''), state: 'integrate',
          payloadSha256: ref.payloadSha256, sourceSha256: ref.sourceSha256,
          recursive: op.recursive, integratedAt: op.integratedAt,
        });
      }
      continue;
    }
    // plan-2624: the return from the editor leaves no edit. Its bytes ARE the
    // state; a bake starts from them and never sees the marker itself.
    if (op.kind === 'editorReturn') continue;
    if (op.kind === 'setCamera') {
      cameraStart = op.preset ? { ...op.preset } : null;
      continue;
    }
    if (op.kind === 'setSceneSetting') {
      Object.assign(sceneSettings, { [op.field]: op.value });
      continue;
    }
    if (op.kind === 'removeNode') {
      clearRemovedNodeComponentTracking(op, addedNodes, addedComponents, stampedFields);
    }
    if (op.kind === 'removeNode' && op.authored === true && !addedNodes.has(op.nodePath)) {
      foldAuthoredRemoval(op.nodePath, overlay, nodeTransforms, removedNodes);
      continue;
    }
    if (foldBaselinePlacementOp(op, placements, baselinePlacementTransforms, removedPlacementIds)) continue;
    // UNSTAMPED edits (logs recorded before plan-2599, e.g. a 6.10.1 draft continued
    // now) leave by the path recorded at removal; stamped ones never by a path.
    if (op.kind === 'removePlacement' && op.nodePath) {
      foldUnstampedRemoval(op.nodePath, overlay, nodeTransforms, stampedFields, stampedTransforms);
    }
    applyForwardPure(op, overlay, addedComponents, placements, addedNodes, nodeTransforms, connections, connectionTypes);
    markWriter(op, !!owner, stampedFields, stampedTransforms);
  }

  // Fold any field overrides that target an added node INTO its spec, and drop
  // them from the overlay (the node doesn't exist during loadGLB traversal, so
  // the overlay can't apply them — createRuntimeNode reads them from the spec).
  for (const added of addedNodes.values()) {
    const nodeOv = overlay.nodes[added.nodePath];
    if (!nodeOv) continue;
    for (const [comp, fields] of Object.entries(nodeOv)) {
      const target = (added.spec.components[comp] ??= {});
      // Ordinary added-node fields retain null (including nullable references)
      // and empty component markers. Only atomic socket references use null
      // tombstones to remove the previous reference and its qualifiers.
      if (comp !== 'AssetReference' || !atomicSocketReferences.has(added.nodePath)) {
        Object.assign(target, fields);
        continue;
      }
      for (const [field, value] of Object.entries(fields)) {
        if (value === null) delete target[field];
        else target[field] = value;
      }
      if (Object.keys(target).length === 0) delete added.spec.components[comp];
    }
    delete overlay.nodes[added.nodePath];
  }

  return {
    overlay,
    placements: [...placements.values()],
    cameraStart: cameraStart ?? null,
    cameraCleared: cameraStart === null,
    addedNodes: [...addedNodes.values()],
    nodeTransforms: [...nodeTransforms.values()],
    connections: [...connections.values()],
    connectionTypes: [...connectionTypes.values()],
    removedNodes,
    baselinePlacementTransforms,
    removedPlacementIds: [...removedPlacementIds],
    sceneSettings,
    integratedReferences,
    rootComponents: rootComponentsFromOps(ops),
    ...(unsetFields.size > 0 ? { unsetFields: [...unsetFields.values()] } : {}),
  };
}

/**
 * plan-769 Phase 7 (D23): a placement op that addresses a placement of the BASE
 * file — one the log never added. Returns true when it folded `op`.
 *
 * A placement adopted from the saved file has no `addPlacement` in the log, so
 * its move and its removal have nothing to update in `placements`; they are
 * kept by id instead and written onto the base node by the bake (and by the
 * load replay). An `addPlacement` takes its id out of both — an explicit re-add
 * (undo of the remove, a redo) restores the placement as recorded.
 */
function foldBaselinePlacementOp(
  op: RvPrimitiveOp,
  placements: ReadonlyMap<string, PlacedComponent>,
  baselineTransforms: Map<string, PlacementTransform>,
  removedIds: Set<string>,
): boolean {
  switch (op.kind) {
    case 'addPlacement':
      removedIds.delete(op.placement.id);
      baselineTransforms.delete(op.placement.id);
      return false; // the add itself folds in applyForwardPure
    case 'transformPlacement':
      if (placements.has(op.placementId)) return false;
      baselineTransforms.set(op.placementId, {
        position: [...op.position] as [number, number, number],
        rotation: [...op.rotation] as [number, number, number],
        scale: [...op.scale] as [number, number, number],
      });
      return true;
    case 'removePlacement':
      if (placements.has(op.placementId)) return false;
      removedIds.add(op.placementId);
      baselineTransforms.delete(op.placementId);
      return true;
    default:
      return false;
  }
}

/**
 * plan-628 8.7: an authored node leaves the scene for good. Edits that targeted
 * it or a node below it are dropped with it — otherwise a later `addNode` that
 * reuses the name would inherit the removed node's overrides through the
 * added-node fold above.
 */
function foldAuthoredRemoval(
  nodePath: string,
  overlay: RVExtrasOverlay,
  nodeTransforms: Map<string, NodeTransformEntry>,
  removedNodes: string[],
): void {
  const under = (p: string): boolean => p === nodePath || p.startsWith(`${nodePath}/`);
  for (const p of Object.keys(overlay.nodes)) if (under(p)) delete overlay.nodes[p];
  for (const p of [...nodeTransforms.keys()]) if (under(p)) nodeTransforms.delete(p);
  if (!removedNodes.includes(nodePath)) removedNodes.push(nodePath);
}

/** plan-2599: key of one overlay field for the stamped-writer bookkeeping of `materialise`. */
function fieldKey(nodePath: string, componentType: string, fieldName: string): string {
  return `${nodePath}\u0000${componentType}\u0000${fieldName}`;
}

/** Match node-removal cleanup, retaining independently added descendants. */
function clearRemovedNodeComponentTracking(
  op: RemoveNodeOp,
  addedNodes: ReadonlyMap<string, AddedNode>,
  addedComponents: Set<string>,
  stampedFields: Set<string>,
): void {
  const added = addedNodes.has(op.nodePath);
  const authored = op.authored === true && !added;
  for (const keys of [addedComponents, stampedFields]) {
    for (const key of keys) {
      const path = key.slice(0, key.indexOf('\u0000'));
      if (path === op.nodePath || (path.startsWith(`${op.nodePath}/`) && (authored || (added && !addedNodes.has(path))))) {
        keys.delete(key);
      }
    }
  }
}

function clearComponentWriters(nodePath: string, componentType: string, fields: Set<string>): void {
  const prefix = fieldKey(nodePath, componentType, '');
  for (const key of fields) if (key.startsWith(prefix)) fields.delete(key);
}

/**
 * plan-2599: remember whether the LAST writer of each overlay field / node
 * transform `op` wrote was stamped with an owner. A later unstamped write of the
 * same key makes it unstamped again (and so foldable by a legacy path).
 */
function markWriter(op: RvPrimitiveOp, stamped: boolean, fields: Set<string>, transforms: Set<string>): void {
  const mark = (set: Set<string>, key: string): void => { if (stamped) set.add(key); else set.delete(key); };
  switch (op.kind) {
    case 'addComponent':
      clearComponentWriters(op.nodePath, op.componentType, fields);
      for (const name of Object.keys(op.fields)) mark(fields, fieldKey(op.nodePath, op.componentType, name));
      return;
    case 'removeComponent':
      clearComponentWriters(op.nodePath, op.componentType, fields);
      return;
    case 'setField': {
      const names = op.socketReference && op.componentType === 'AssetReference'
        ? [...Object.keys(op.socketReference.prev ?? {}), ...Object.keys(op.socketReference.value ?? {})]
        : [op.fieldName];
      for (const name of names) mark(fields, fieldKey(op.nodePath, op.componentType, name));
      return;
    }
    case 'unsetField':
      fields.delete(fieldKey(op.nodePath, op.componentType, op.fieldName));
      return;
    case 'setCode':
      mark(fields, fieldKey(op.nodePath, WEB_COMPONENT_TYPE, WEB_COMPONENT_CODE_FIELD));
      return;
    case 'transformNode':
      mark(transforms, op.nodePath);
      return;
    default:
      return;
  }
}

/**
 * plan-2599: the legacy (6.10.1) fold of a session placement's removal by the
 * path it had then — restricted to UNSTAMPED contributions. A field or transform
 * whose last writer carries an owner stamp is decided by that identity alone
 * (K3): a placement re-added after the remove keeps its fields although the
 * remove recorded the same path.
 */
function foldUnstampedRemoval(
  nodePath: string,
  overlay: RVExtrasOverlay,
  nodeTransforms: Map<string, NodeTransformEntry>,
  stampedFields: ReadonlySet<string>,
  stampedTransforms: ReadonlySet<string>,
): void {
  const under = (p: string): boolean => p === nodePath || p.startsWith(`${nodePath}/`);
  for (const [p, nodeOv] of Object.entries(overlay.nodes)) {
    if (!under(p)) continue;
    for (const [comp, fields] of Object.entries(nodeOv)) {
      for (const name of Object.keys(fields)) if (!stampedFields.has(fieldKey(p, comp, name))) delete fields[name];
      if (Object.keys(fields).length === 0) delete nodeOv[comp];
    }
    if (Object.keys(nodeOv).length === 0) delete overlay.nodes[p];
  }
  for (const p of [...nodeTransforms.keys()]) if (under(p) && !stampedTransforms.has(p)) nodeTransforms.delete(p);
}

/**
 * The part of `edits` an AUTHORED TREE does not already carry.
 *
 * While the editor projection holds a document, every node-level edit lives in
 * the tree it is authoring: the scene half came in through the bake the tree was
 * loaded from, the editor's half was applied to it by the asset executor. A save
 * that starts from an export of that tree must therefore not bake the node-level
 * categories a second time — and could not address them anyway, because the only
 * registry in reach indexes the bytes the tree was LOADED from, not the export.
 * What is left is what a tree has no place for: camera, connections and
 * connection types, which live on the file rather than on a node.
 *
 * Placements are node-level too: a placement IS its reference node, and the
 * authored tree holds that node in the state the user last gave it.
 */
export function editsBeyondAuthoredTree(edits: MaterialisedEdits): MaterialisedEdits {
  return {
    overlay: emptyOverlay(),
    placements: [],
    cameraStart: edits.cameraStart,
    cameraCleared: edits.cameraCleared,
    addedNodes: [],
    nodeTransforms: [],
    connections: edits.connections,
    connectionTypes: edits.connectionTypes,
    removedNodes: [],
    baselinePlacementTransforms: new Map(),
    removedPlacementIds: [],
    // plan-2330: file-level like the camera — the authored tree has no place for it.
    sceneSettings: { ...(edits.sceneSettings ?? {}) },
    rootComponents: edits.rootComponents,
  };
}

function flattenOps(ops: ReadonlyArray<RvOp>): RvPrimitiveOp[] {
  const out: RvPrimitiveOp[] = [];
  for (const op of ops) {
    if (op.kind === 'composite') out.push(...op.ops);
    else out.push(op);
  }
  return out;
}

/**
 * Pure-data forward apply for a single primitive op against working buffers.
 *
 * Takes the WHOLE primitive union, not just the scene subset: a persisted log is
 * data, and a document that ever mixed lineages must fold rather than throw. The
 * `default` branch is that tolerance, stated once.
 */
function applyForwardPure(
  op: RvPrimitiveOp,
  overlay: RVExtrasOverlay,
  addedComponents: Set<string>,
  placements: Map<string, PlacedComponent>,
  addedNodes: Map<string, AddedNode>,
  nodeTransforms: Map<string, NodeTransformEntry>,
  connections: Map<string, RvConnection>,
  connectionTypes: Map<string, ConnectionType>,
): void {
  switch (op.kind) {
    case 'addConnection': {
      connections.set(op.connection.id, deepCloneJSON(op.connection));
      return;
    }
    case 'removeConnection': {
      connections.delete(op.connectionId);
      return;
    }
    case 'setConnectionType': {
      connectionTypes.set(op.connectionType.type, deepCloneJSON(op.connectionType));
      return;
    }
    case 'removeConnectionType': {
      connectionTypes.delete(op.connectionType.type);
      return;
    }
    case 'addNode': {
      addedNodes.set(op.nodePath, {
        nodePath: op.nodePath, spec: deepCloneJSON(op.spec),
        ...(op.idMap ? { idMap: { ...op.idMap } } : {}),
      });
      return;
    }
    case 'removeNode': {
      // plan-628 8.9a: an op-created node takes its field overrides along (e.g. the
      // `successors` write of a path link). Left in the overlay they address a node
      // that no longer exists — the bake refused the whole autosave with
      // NodeNotFoundError after a path block was deleted. Descendants that are still
      // added nodes keep theirs (their own removeNode drops them).
      if (addedNodes.has(op.nodePath)) {
        const prefix = `${op.nodePath}/`;
        for (const p of Object.keys(overlay.nodes)) {
          if (p === op.nodePath || (p.startsWith(prefix) && !addedNodes.has(p))) delete overlay.nodes[p];
        }
      }
      addedNodes.delete(op.nodePath);
      nodeTransforms.delete(op.nodePath);
      return;
    }
    case 'transformNode': {
      // Op-created node: fold the transform straight into its creation spec
      // (the node doesn't exist during loadGLB, so the loader-side transform
      // pass could never find it). Base-GLB node: last-write-wins entry.
      //
      // `scale` is read by neither branch, and that is the scene lineage, not an
      // oversight: `NodeTransformEntry` has no scale field because the base GLB
      // owns it. An asset-lineage transform that reached here would fold its
      // position and rotation and leave the mirror scale alone — the same
      // tolerance the executor applies.
      const added = addedNodes.get(op.nodePath);
      if (added) {
        added.spec.position = [...op.transform.position];
        added.spec.quaternion = [...op.transform.quaternion];
        return;
      }
      nodeTransforms.set(op.nodePath, {
        nodePath: op.nodePath,
        position: [...op.transform.position],
        quaternion: [...op.transform.quaternion],
      });
      return;
    }
    case 'addComponent': {
      ensureNode(overlay, op.nodePath);
      overlay.nodes[op.nodePath][op.componentType] = deepCloneJSON(op.fields);
      addedComponents.add(fieldKey(op.nodePath, op.componentType, ''));
      return;
    }
    case 'removeComponent': {
      if (!addedComponents.delete(fieldKey(op.nodePath, op.componentType, ''))) return;
      const nodeOv = overlay.nodes[op.nodePath];
      if (nodeOv) {
        delete nodeOv[op.componentType];
        if (Object.keys(nodeOv).length === 0) delete overlay.nodes[op.nodePath];
      }
      const added = addedNodes.get(op.nodePath);
      if (added) delete added.spec.components[op.componentType];
      return;
    }
    case 'setField': {
      ensureNode(overlay, op.nodePath);
      ensureComponent(overlay, op.nodePath, op.componentType);
      if (op.socketReference && op.componentType === 'AssetReference') {
        const fields = overlay.nodes[op.nodePath].AssetReference;
        for (const key of Object.keys(op.socketReference.prev ?? {})) fields[key] = null;
        Object.assign(fields, op.socketReference.value);
        return;
      }
      overlay.nodes[op.nodePath][op.componentType][op.fieldName] = op.value;
      return;
    }
    case 'unsetField': {
      const nodeOv = overlay.nodes[op.nodePath];
      const compOv = nodeOv?.[op.componentType];
      if (!compOv) return;
      delete compOv[op.fieldName];
      if (Object.keys(compOv).length === 0 && !addedComponents.has(fieldKey(op.nodePath, op.componentType, ''))) {
        delete nodeOv[op.componentType];
      }
      if (Object.keys(nodeOv).length === 0) delete overlay.nodes[op.nodePath];
      return;
    }
    case 'addPlacement': {
      placements.set(op.placement.id, deepCloneJSON(op.placement));
      return;
    }
    case 'removePlacement': {
      // Only placements this log added reach here (base-file ones fold in
      // foldBaselinePlacementOp; the bake drops their edits, D23). Its edits were
      // skipped by their owner stamp in `materialise` (plan-2599).
      placements.delete(op.placementId);
      return;
    }
    case 'transformPlacement': {
      const p = placements.get(op.placementId);
      if (!p) return; // a base-file placement — folded by foldBaselinePlacementOp
      placements.set(op.placementId, {
        ...p,
        position: [...op.position] as [number, number, number],
        rotation: [...op.rotation] as [number, number, number],
        scale: [...op.scale] as [number, number, number],
      });
      return;
    }
    case 'setCode': {
      ensureNode(overlay, op.nodePath);
      ensureComponent(overlay, op.nodePath, WEB_COMPONENT_TYPE);
      overlay.nodes[op.nodePath][WEB_COMPONENT_TYPE][WEB_COMPONENT_CODE_FIELD] = op.code;
      return;
    }
    default:
      // Asset-lineage kind in a scene log — nothing to fold, and refusing would
      // make a stale record unloadable rather than merely inert.
      return;
  }
}

function emptyOverlay(): RVExtrasOverlay {
  return { $schema: 'rv-extras-overlay/1.0', $source: 'edits', nodes: {} };
}

function ensureNode(overlay: RVExtrasOverlay, nodePath: string): void {
  if (!overlay.nodes[nodePath]) overlay.nodes[nodePath] = {};
}

function ensureComponent(overlay: RVExtrasOverlay, nodePath: string, componentType: string): void {
  if (!overlay.nodes[nodePath][componentType]) overlay.nodes[nodePath][componentType] = {};
}

// ─── Inverse helpers (used by executors and tests) ──────────────────────

/**
 * Compute the inverse op for a primitive forward op. The inverse is the
 * single op that, when applied forward, restores the state that existed
 * BEFORE the original op. Composite inverse = reverse the children and
 * invert each.
 *
 * Note: the executor doesn't necessarily call this — it applies the inverse
 * directly via the `prev` field of the original op. This helper is exposed
 * for tests and for any future code that wants an "inverse op" record.
 *
 * SCENE lineage only, and deliberately typed that way: the asset lineage never
 * had a counterpart (its executor inverts from `prev` directly), so widening the
 * signature to `RvOp` would promise an inverse this function cannot produce.
 */
export function inverseOp(op: RvSceneOp): RvSceneOp {
  switch (op.kind) {
    case 'setField': {
      if (op.socketReference) return { ...op, id: freshOpId(), value: op.prev, prev: op.value,
        socketReference: { value: op.socketReference.prev, prev: op.socketReference.value } };
      // Inverse: setField with prev value (or unsetField if prev was undefined)
      if (op.prev === undefined) {
        return {
          id: freshOpId(), ts: Date.now(), schemaV: 1,
          kind: 'unsetField',
          nodePath: op.nodePath, componentType: op.componentType, fieldName: op.fieldName,
          prev: op.value,
        };
      }
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField',
        nodePath: op.nodePath, componentType: op.componentType, fieldName: op.fieldName,
        value: op.prev, prev: op.value,
      };
    }
    case 'unsetField': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField',
        nodePath: op.nodePath, componentType: op.componentType, fieldName: op.fieldName,
        value: op.prev, prev: undefined,
      };
    }
    case 'addPlacement': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'removePlacement',
        placementId: op.placement.id, placement: op.placement,
      };
    }
    case 'removePlacement': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'addPlacement', placement: op.placement,
      };
    }
    case 'transformPlacement': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'transformPlacement',
        placementId: op.placementId,
        position: op.prev.position, rotation: op.prev.rotation, scale: op.prev.scale,
        prev: { position: op.position, rotation: op.rotation, scale: op.scale },
      };
    }
    case 'transformNode': {
      // Swap forward and prev WITHOUT normalising either side: whatever the
      // original carried for `scale` (present or absent) is what its inverse
      // must carry, or an undo would change the lineage of the op it reverses.
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'transformNode',
        nodePath: op.nodePath,
        transform: op.prev,
        prev: op.transform,
      };
    }
    case 'setCamera': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setCamera',
        preset: op.prev, prev: op.preset,
      };
    }
    case 'setRootComponentField': {
      return { ...op, id: freshOpId(), ts: Date.now(), value: op.prev, prev: op.value };
    }
    case 'setSceneSetting': {
      const head = { id: freshOpId(), ts: Date.now(), schemaV: 1 as const };
      // Keep the field and its swapped values correlated without a cast.
      if (op.field === 'physicsEnabled') {
        return { ...head, kind: 'setSceneSetting', field: op.field, value: op.prev, prev: op.value };
      }
      if (op.field === 'collisionPairs') {
        return { ...head, kind: 'setSceneSetting', field: op.field, value: op.prev, prev: op.value };
      }
      if (op.field === 'collisionStartToleranceMm' || op.field === 'collisionStartToleranceDeg') {
        return { ...head, kind: 'setSceneSetting', field: op.field, value: op.prev, prev: op.value };
      }
      return { ...head, kind: 'setSceneSetting', field: op.field, value: op.prev, prev: op.value };
    }
    case 'integrateReference':
      // A base switch has no inverse OP: undo takes the marker out of the log and
      // the previous base is the truth again. `restoreReference` (plan-2494) is a
      // different edit, not this undo.
      throw new Error('integrateReference has no inverse op — its undo removes the marker from the log.');
    case 'editorReturn':
      throw new Error('editorReturn has no inverse op — its undo removes the marker from the log.');
    case 'setCode': {
      // Inverse: restore the previous code — or, when the node had no
      // WebComponent.Code before, unset the field (mirrors setField's inverse).
      if (op.prev === undefined) {
        return {
          id: freshOpId(), ts: Date.now(), schemaV: 1,
          kind: 'unsetField',
          nodePath: op.nodePath,
          componentType: WEB_COMPONENT_TYPE, fieldName: WEB_COMPONENT_CODE_FIELD,
          prev: op.code,
        };
      }
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setCode',
        nodePath: op.nodePath, code: op.prev, prev: op.code,
      };
    }
    case 'addNode': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'removeNode', nodePath: op.nodePath, spec: op.spec,
        ...(op.idMap ? { idMap: { ...op.idMap } } : {}),
      };
    }
    case 'removeNode': {
      // An `authored` removal is undone by dropping the op from the log (the
      // document stack pops it); this record is the closest forward op.
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'addNode', nodePath: op.nodePath, spec: op.spec,
        ...(op.idMap ? { idMap: { ...op.idMap } } : {}),
      };
    }
    case 'addConnection': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'removeConnection',
        connectionId: op.connection.id, connection: op.connection,
      };
    }
    case 'removeConnection': {
      return { id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'addConnection', connection: op.connection };
    }
    case 'setConnectionType': {
      if (op.prev === undefined) {
        return {
          id: freshOpId(), ts: Date.now(), schemaV: 1,
          kind: 'removeConnectionType', connectionType: op.connectionType,
        };
      }
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setConnectionType', connectionType: op.prev, prev: op.connectionType,
      };
    }
    case 'removeConnectionType': {
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setConnectionType', connectionType: op.connectionType, prev: undefined,
      };
    }
    case 'composite': {
      const reversed: RvScenePrimitiveOp[] = [];
      for (let i = op.ops.length - 1; i >= 0; i--) {
        const inv = inverseOp(op.ops[i] as RvScenePrimitiveOp);
        if (inv.kind === 'composite') {
          // Defensive — composites don't nest. Flatten.
          reversed.push(...(inv.ops as RvScenePrimitiveOp[]));
        } else {
          reversed.push(inv);
        }
      }
      return {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'composite', label: `Undo: ${op.label}`, ops: reversed,
      };
    }
  }
}

// ─── Equality (for dirty + tests) ───────────────────────────────────────

/** Compare two op arrays by id sequence. Op records are immutable — id
 *  equality implies content equality. */
export function opsEqual(a: ReadonlyArray<RvOp>, b: ReadonlyArray<RvOp>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].id !== b[i].id) return false;
  return true;
}

