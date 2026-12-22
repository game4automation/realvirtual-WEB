// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-executors — Apply SCENE-lineage ops to the live RVViewer scene.
 *
 * For every kind in `RvScenePrimitiveOp` (the origin-filtered view of the ONE
 * op union — `core/ops/rv-unified-ops.ts`), this module provides:
 *   - applyForward(op):  mutate the live scene to reflect the op
 *   - applyInverse(op):  reverse the op using its `prev` payload
 *
 * Composite ops fan out to their primitives (forward in order, inverse in
 * reverse). Socket reference failures and base-switch failures propagate so
 * their transactions can roll back. Other stale ops log a warning. This is what
 * lets a saved scene whose base GLB later changed (some node went missing)
 * still load: stale ops are skipped, the rest replay cleanly.
 *
 * The executors are async: `addPlacement` may need to load a GLB. The
 * SceneStore op queue is single-flight, so two ops never run concurrently.
 */


import { refreshSignalScope } from '../../engine/rv-signal-scope-registrations';
import type { Object3D } from 'three';
import { placementOpGuard } from '../placement-write-loader';
import { isUnsafeObjectKey, ownValue } from '../../engine/rv-safe-keys';
import type { RVViewer } from '../../rv-viewer';
import type { LayoutPlannerPlugin } from '../../../plugins/layout-planner';
import type {
  AddPlacementOp,
  RemovePlacementOp,
  TransformPlacementOp,
  AddNodeOp,
  RemoveNodeOp,
  AddConnectionOp,
  RemoveConnectionOp,
  SetConnectionTypeOp,
  RemoveConnectionTypeOp,
} from './rv-scene-edits';
import type {
  RvBaseSwitchOp,
  RvSceneOp,
  RvScenePrimitiveOp,
  RvTransformNodeOp,
} from '../../ops/rv-unified-ops';
import type { BaseSwitchExecutor } from './rv-scene-base-switch-op';
import { referenceRewriteRangesOf } from '../../ops/rv-unified-ops';
import { getConnectionSystem } from '../../engine/rv-connection-registry';
import { connectionForRuntime } from '../../engine/rv-connection-address';
import { applySchema, getRegisteredFactories, notifyPoseDiscontinuity, paramApplyOf, resolveComponentRefs } from '../../engine/rv-component-registry';
import type { NodeRegistry } from '../../engine/rv-node-registry';
import { applyLocalPose, refreshWorldMatricesDeep } from '../../engine/rv-node-transform';
import { removeAuthoredSubtree } from '../../engine/rv-scene-loader';
import { mintFromIdMap } from '../../engine/rv-subtree-instantiate';
import { identityIdOf } from '../../engine/rv-decode-identity';
import type { SignalMapping } from '../../../plugins/layout-planner/rv-layout-store';
import { syncNodeSignalBindingPersistence } from '../../../plugins/signal-bind/signal-binding-persistence';
import { syncPlacementMappings } from '../../../plugins/signal-bind/placement-mapping-projection';
import {
  beginSignalSyncWave, endSignalSyncWave, syncSignalSubtree,
} from '../../engine/rv-signal-editor-sync';
import { checkOpExecutionGuard } from '../../ops/rv-op-execution-guard';

export interface ExecutorContext {
  viewer: RVViewer;
  /** plan-2492: who applies a base-switch marker; absent = the op is refused. */
  baseSwitch?: BaseSwitchExecutor | null;
}

/**
 * plan-2492 / plan-2624: a base switch (`integrateReference`, `editorReturn`)
 * REJECTS on failure — see {@link BaseSwitchExecutor}.
 */
function applyBaseSwitch(op: RvBaseSwitchOp, direction: 'forward' | 'inverse', ctx: ExecutorContext): Promise<void> {
  if (!ctx.baseSwitch) {
    return Promise.reject(new Error(`[scene-edits] ${op.kind} needs the planner session of the document.`));
  }
  return ctx.baseSwitch.applyBaseSwitch(op, direction);
}

/**
 * plan-2484: the field executors load on demand, but the first field edit must not wait for
 * the chunk: the op queue records the undo step only after the apply resolved, so a late
 * chunk delayed the undo step and the successor write behind a path-network block placement.
 * Requested once with this module (already lazy itself), so it is in the module map early.
 */
const fieldExecutors = import('./rv-scene-field-executors');

// ─── Public entry points ────────────────────────────────────────────────

/**
 * plan-589: every signal (re-)registration an op causes — a composite's
 * children included — is ONE catalog wave, i.e. one `onCatalogChanged`. Mirrors
 * `AssetExecutorContext.applyForward`; the wave nests, so the recursive
 * composite calls below fold into the outermost one.
 */
/**
 * plan-2599 K5: told about each primitive immediately before it executes, in
 * execution order (the document captures the primitive's owner there). Passed
 * only for a NEW entry, never by undo, redo, replay or rollback.
 */
export type BeforeScenePrimitive = (op: RvScenePrimitiveOp) => void;

export async function applyForward(op: RvSceneOp, ctx: ExecutorContext, beforePrimitive?: BeforeScenePrimitive): Promise<void> {
  if (op.kind === 'integrateReference' || op.kind === 'editorReturn') {
    beforePrimitive?.(op);
    return applyBaseSwitch(op, 'forward', ctx);
  }
  beginSignalSyncWave(ctx.viewer.signalStore);
  try {
    await applyForwardInWave(op, ctx, false, beforePrimitive);
  } finally {
    endSignalSyncWave(ctx.viewer.signalStore);
  }
}

async function applyForwardInWave(op: RvSceneOp, ctx: ExecutorContext, storedReferences = false,
  beforePrimitive?: BeforeScenePrimitive): Promise<void> {
  // Before the placement guard: the guard may itself apply the primitive.
  if (op.kind !== 'composite') beforePrimitive?.(op);
  if (op.kind === 'setField' || op.kind === 'unsetField') {
    const guard = placementOpGuard(ctx.viewer, op, false);
    if (guard && await guard) return;
  }
  if (op.kind === 'composite') {
    // The cast is the composite's one soft spot, and it is deliberate:
    // `RvCompositeOp.ops` is not origin-restricted (see the constructor helpers
    // in `rv-unified-ops.ts`). A stray asset-lineage child lands in the
    // primitive switch's `default`, which is a documented no-op, not a crash.
    const applied: RvSceneOp[] = [];
    try {
      const ranges = referenceRewriteRangesOf(op);
      for (const [index, child] of op.ops.entries()) {
        await applyForwardInWave(child as RvScenePrimitiveOp, ctx,
          storedReferences || ranges.some(([from, to]) => index >= from && index < to), beforePrimitive);
        applied.push(child as RvSceneOp);
      }
    } catch (error) {
      for (const child of applied.reverse()) await applyInverseInWave(child, ctx);
      throw error;
    }
    return;
  }
  try {
    if (op.kind === 'setField' && storedReferences) await (await fieldExecutors).setFieldForward(op, ctx, true);
    else await applyPrimitiveForward(op, ctx);
  } catch (e) {
    checkOpExecutionGuard(op);
    if (op.kind === 'setField' && (op.socketReference || ctx.viewer.placements?.socketSwapInProgress
      && op.componentType !== 'AssetReference' && op.componentType !== 'AssetOverrides')) throw e;
    console.warn(`[scene-edits] forward apply failed for ${op.kind} (op ${op.id}):`, e);
  }
}

export async function applyInverse(op: RvSceneOp, ctx: ExecutorContext): Promise<void> {
  if (op.kind === 'integrateReference' || op.kind === 'editorReturn') return applyBaseSwitch(op, 'inverse', ctx);
  beginSignalSyncWave(ctx.viewer.signalStore);
  try {
    await applyInverseInWave(op, ctx);
  } finally {
    endSignalSyncWave(ctx.viewer.signalStore);
  }
}

async function applyInverseInWave(op: RvSceneOp, ctx: ExecutorContext): Promise<void> {
  if (op.kind === 'setField' || op.kind === 'unsetField') {
    const guard = placementOpGuard(ctx.viewer, op, true);
    if (guard && await guard) return;
  }
  if (op.kind === 'composite') {
    for (let i = op.ops.length - 1; i >= 0; i--) {
      await applyInverseInWave(op.ops[i] as RvScenePrimitiveOp, ctx);
    }
    return;
  }
  try {
    await applyPrimitiveInverse(op, ctx);
  } catch (e) {
    // A cancelled placement undo must not advance history in the next document.
    if (op.kind === 'removePlacement' && e instanceof DOMException && e.name === 'AbortError') throw e;
    if (op.kind === 'setField' && (op.socketReference || ctx.viewer.placements?.socketSwapInProgress
      && op.componentType !== 'AssetReference' && op.componentType !== 'AssetOverrides')) throw e;
    console.warn(`[scene-edits] inverse apply failed for ${op.kind} (op ${op.id}):`, e);
  }
}

/** plan-2516: also the strict apply of an atomic edit (`rv-transform-commit-apply.ts`). */
export async function applyPrimitiveForward(op: RvScenePrimitiveOp, ctx: ExecutorContext): Promise<void> {
  switch (op.kind) {
    case 'setField':           return (await fieldExecutors).setFieldForward(op, ctx);
    case 'unsetField':         return (await fieldExecutors).unsetFieldForward(op, ctx);
    case 'addPlacement':       return addPlacementForward(op, ctx);
    case 'removePlacement':    return removePlacementForward(op, ctx);
    case 'transformPlacement': return transformPlacementForward(op, ctx);
    case 'transformNode':      return transformNodeForward(op, ctx);
    case 'setCamera':          return (await fieldExecutors).setCameraForward(op, ctx);
    case 'setSceneSetting':    return (await fieldExecutors).setSceneSettingLive(op, op.value, ctx);
    case 'setRootComponentField': return (await fieldExecutors).setRootComponentFieldLive(op, op.value, ctx);
    // A marker inside a composite: the scene store refuses it before it gets here.
    case 'integrateReference': throw new Error('integrateReference is a top-level op.');
    case 'editorReturn':       throw new Error('editorReturn is a top-level op.');
    case 'setCode':            return (await fieldExecutors).setCodeForward(op, ctx);
    case 'addNode':            return addNodeForward(op, ctx);
    case 'removeNode':         return removeNodeForward(op, ctx);
    case 'addConnection':      return addConnectionForward(op, ctx);
    case 'removeConnection':   return removeConnectionForward(op);
    case 'setConnectionType':  return setConnectionTypeForward(op);
    case 'removeConnectionType': return removeConnectionTypeForward(op);
  }
}

async function applyPrimitiveInverse(op: RvScenePrimitiveOp, ctx: ExecutorContext): Promise<void> {
  switch (op.kind) {
    case 'setField':           return (await fieldExecutors).setFieldInverse(op, ctx);
    case 'unsetField':         return (await fieldExecutors).unsetFieldInverse(op, ctx);
    case 'addPlacement':       return addPlacementInverse(op, ctx);
    case 'removePlacement':    return removePlacementInverse(op, ctx);
    case 'transformPlacement': return transformPlacementInverse(op, ctx);
    case 'transformNode':      return transformNodeInverse(op, ctx);
    case 'setCamera':          return (await fieldExecutors).setCameraInverse(op, ctx);
    case 'setSceneSetting':    return (await fieldExecutors).setSceneSettingLive(op, op.prev, ctx);
    case 'setRootComponentField': return (await fieldExecutors).setRootComponentFieldLive(op, op.prev, ctx);
    case 'integrateReference': throw new Error('integrateReference is a top-level op.');
    case 'editorReturn':       throw new Error('editorReturn is a top-level op.');
    case 'setCode':            return (await fieldExecutors).setCodeInverse(op, ctx);
    case 'addNode':            return addNodeInverse(op, ctx);
    case 'removeNode':         return removeNodeInverse(op, ctx);
    case 'addConnection':      return addConnectionInverse(op);
    case 'removeConnection':   return removeConnectionInverse(op, ctx);
    case 'setConnectionType':  return setConnectionTypeInverse(op);
    case 'removeConnectionType': return removeConnectionTypeInverse(op);
  }
}

// ─── Typed connections (plan-259) ────────────────────────────────────────
// Live application goes straight to the session connection registry; the
// persistence side is handled by materialise() folding the same ops.

function addConnectionForward(op: AddConnectionOp, ctx: ExecutorContext): void {
  getConnectionSystem().addConnection(connectionForRuntime(op.connection, ctx.viewer.registry));
}

function addConnectionInverse(op: AddConnectionOp): void {
  getConnectionSystem().removeConnection(op.connection.id);
}

function removeConnectionForward(op: RemoveConnectionOp): void {
  getConnectionSystem().removeConnection(op.connectionId);
}

function removeConnectionInverse(op: RemoveConnectionOp, ctx: ExecutorContext): void {
  getConnectionSystem().addConnection(connectionForRuntime(op.connection, ctx.viewer.registry));
}

function setConnectionTypeForward(op: SetConnectionTypeOp): void {
  getConnectionSystem().setConnectionType(op.connectionType);
}

function setConnectionTypeInverse(op: SetConnectionTypeOp): void {
  if (op.prev === undefined) getConnectionSystem().removeConnectionType(op.connectionType.type);
  else getConnectionSystem().setConnectionType(op.prev);
}

function removeConnectionTypeForward(op: RemoveConnectionTypeOp): void {
  getConnectionSystem().removeConnectionType(op.connectionType.type);
}

function removeConnectionTypeInverse(op: RemoveConnectionTypeOp): void {
  getConnectionSystem().setConnectionType(op.connectionType);
}

// ─── addNode / removeNode ───────────────────────────────────────────────

/**
 * plan-769 Phase 2 (F11): the id of the node an `addNode` creates / a `removeNode`
 * re-creates on undo — `op.idMap.node`, minted on the first apply and written back
 * onto the op (the store records it after the apply), so undo/redo, a reloaded op
 * log and a remote peer give the node the SAME id. Runtime only (F17).
 */
function opNodeId(op: AddNodeOp | RemoveNodeOp): string {
  if (!op.idMap || typeof op.idMap !== 'object') op.idMap = {};
  return mintFromIdMap(op.idMap, 'node');
}

function addNodeForward(op: AddNodeOp, ctx: ExecutorContext): void {
  ctx.viewer.createComponentNode(op.spec, opNodeId(op));
  syncSignalsAt(ctx, op.nodePath);
  ctx.viewer.rebuildIKPaths?.();
  ctx.viewer.markRenderDirty?.();
}

function addNodeInverse(op: AddNodeOp, ctx: ExecutorContext): void {
  removeNodeAndReleaseSignals(ctx, op.nodePath);
  ctx.viewer.rebuildIKPaths?.();
  ctx.viewer.markRenderDirty?.();
}

function removeNodeForward(op: RemoveNodeOp, ctx: ExecutorContext): void {
  // Remember the identity the node had, so undo re-creates THAT node (refs by
  // address to it resolve again) — unless the op already carries it.
  if (!op.idMap?.node) {
    const live = ctx.viewer.registry?.getNode(op.nodePath) ?? null;
    const id = live ? identityIdOf(live) : null;
    if (id) op.idMap = { ...(op.idMap ?? {}), node: id };
  }
  if (op.authored === true) removeAuthoredNodeAndReleaseSignals(ctx, op.nodePath);
  else removeNodeAndReleaseSignals(ctx, op.nodePath);
  ctx.viewer.rebuildIKPaths?.();
  ctx.viewer.markRenderDirty?.();
}

function removeNodeInverse(op: RemoveNodeOp, ctx: ExecutorContext): void {
  ctx.viewer.createComponentNode(op.spec, opNodeId(op));
  if (op.authored === true) {
    // plan-628 8.7: the restored node is the AUTHORED node again, not an
    // op-created one — a later delete must be persisted as an authored removal.
    const node = ctx.viewer.registry?.getNode(op.nodePath);
    if (node) delete node.userData.__rvAdded;
  }
  syncSignalsAt(ctx, op.nodePath);
  ctx.viewer.rebuildIKPaths?.();
  ctx.viewer.markRenderDirty?.();
}

// ─── Signal sync for the scene lineage (plan-589) ───────────────────────
//
// The ASSET lineage syncs inside `AssetExecutorContext`; the SCENE lineage
// mutates placement CONTENT and went past the SignalStore entirely (measured in
// `signal-placement-ist.node.test.ts`). These two helpers close that gap. A
// failure never rejects the op — the scene mutation has already landed.

/** Re-sync the signals of the subtree at `nodePath` (no-op when it is gone). */
export function syncSignalsAt(ctx: ExecutorContext, nodePath: string): void {
  const node = ctx.viewer.registry?.getNode(nodePath);
  if (!node) return;
  try {
    syncSignalSubtree(ctx.viewer, node);
  } catch (e) {
    console.warn(`[scene-edits] signal sync failed for ${nodePath}:`, e);
  }
}

/**
 * Remove a component node AND release its signals. The node object must be
 * captured BEFORE the removal: afterwards the registry no longer knows the
 * path, and the sync derives "not live" from exactly that — it still needs the
 * object to find the snapshot (identity = node, not path).
 */
function removeNodeAndReleaseSignals(ctx: ExecutorContext, nodePath: string): void {
  const node = ctx.viewer.registry?.getNode(nodePath) ?? null;
  ctx.viewer.removeComponentNode(nodePath);
  if (!node) return;
  try {
    syncSignalSubtree(ctx.viewer, node);
  } catch (e) {
    console.warn(`[scene-edits] signal release failed for ${nodePath}:`, e);
  }
}

/**
 * plan-628 8.7: the authored twin of {@link removeNodeAndReleaseSignals}. The
 * eligibility rule lives in the core (`isAuthoredRemovalEligible`); an
 * ineligible target stays untouched — the protection of every other authored
 * node is unchanged.
 */
function removeAuthoredNodeAndReleaseSignals(ctx: ExecutorContext, nodePath: string): void {
  const registry = ctx.viewer.registry;
  const node = registry?.getNode(nodePath) ?? null;
  if (!registry || !node) return;
  if (!removeAuthoredSubtree(registry, nodePath)) {
    console.warn(`[scene-edits] authored removeNode refused for ${nodePath}: not an eligible path-network node`);
    return;
  }
  try {
    syncSignalSubtree(ctx.viewer, node);
  } catch (e) {
    console.warn(`[scene-edits] signal release failed for ${nodePath}:`, e);
  }
}

// ─── transformNode ──────────────────────────────────────────────────────
//
// `transform.scale` is read by NEITHER function, and that is the whole scene
// lineage in one sentence: the base GLB owns scale, and a Unity-exported mirror
// node (`IKTarget` ships `(-1,1,1)`) must survive every move and every undo.
// `applyLocalPose` writes position and quaternion only.
//
// Routing keeps scale-bearing transforms away from here in the first place
// (`resolveOpTarget` decides by payload, not by mode), so this is a second line
// of defence rather than the only one.

function transformNodeForward(op: RvTransformNodeOp, ctx: ExecutorContext): void {
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  if (!node) return; // tolerate — base GLB may have changed
  applyLocalPose(node, op.transform.position, op.transform.quaternion);
  // Baked placement content is matrix-frozen: recompose the whole subtree, as the gizmo does.
  refreshWorldMatricesDeep(node);
  // plan-2325: a transform op (and its undo / redo) is a jump, not a motion.
  notifyPoseDiscontinuity(node);
  ctx.viewer.markRenderDirty?.();
}

function transformNodeInverse(op: RvTransformNodeOp, ctx: ExecutorContext): void {
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  if (!node) return;
  applyLocalPose(node, op.prev.position, op.prev.quaternion);
  refreshWorldMatricesDeep(node);
  notifyPoseDiscontinuity(node);
  ctx.viewer.markRenderDirty?.();
}

// ─── setField / unsetField ──────────────────────────────────────────────

export function syncSignalLinksRuntime(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
  fieldName: string,
  value: unknown,
): void {
  if (componentType === 'PlacementMeta' && fieldName === 'signalMappings') {
    syncPlacementMappings(viewer, nodePath, value);
    return;
  }
  if (componentType !== 'SignalLinks' || fieldName !== 'Mappings') return;
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return;
  const mappings = Array.isArray(value) ? value as SignalMapping[] : [];
  syncNodeSignalBindingPersistence(node, mappings);
  if (mappings.length > 0) {
    viewer.signalBindingManager?.applyMappings(nodePath, node, mappings);
  } else {
    viewer.signalBindingManager?.unbindAll(nodePath);
  }
}

/** Exported for the asset editor's executors (same clone-on-write semantics). */
export function writeUserDataField(
  viewer: RVViewer, nodePath: string, componentType: string, fieldName: string, value: unknown,
): void {
  const node = viewer.registry?.getNode(nodePath);
  if (!node || isUnsafeObjectKey(componentType) || isUnsafeObjectKey(fieldName)) return;
  const ud = node.userData as Record<string, unknown>;
  let rv = ud['realvirtual'] as Record<string, Record<string, unknown>> | undefined;
  if (!rv) { rv = {}; ud['realvirtual'] = rv; }
  // Replace the component object with a shallow clone (new identity) so the
  // property inspector — which memoises its field rows on the `data` object
  // reference — re-renders with the new value. Covers undo/redo and any
  // op-driven edit that doesn't go through the inspector's optimistic path.
  rv[componentType] = { ...(ownValue(rv, componentType) as Record<string, unknown> | undefined), [fieldName]: value };
  notifyDataComponentField(viewer, nodePath, componentType, fieldName);
  viewer._scheduleSchemaValueAudit?.(componentType);
}

/** Exported for the asset editor's executors (same clone-on-write semantics). */
export function deleteUserDataField(
  viewer: RVViewer, nodePath: string, componentType: string, fieldName: string,
): void {
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return;
  const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
  const compOv = rv?.[componentType];
  if (!compOv) return;
  // Clone-on-write (new identity) so the inspector's reference-memoised field
  // rows re-render after a reset/unset. See writeUserDataField.
  const next = { ...compOv };
  delete next[fieldName];
  if (Object.keys(next).length === 0) delete rv![componentType];
  else rv![componentType] = next;
  notifyDataComponentField(viewer, nodePath, componentType, fieldName);
  viewer._scheduleSchemaValueAudit?.(componentType);
}

// Data-only components have no live instance to emit from applyLiveEdit. Notify
// their owner on document writes in both history directions as well, including
// des-extras types whose continuous behavior reads the same authored fields.
function notifyDataComponentField(viewer: RVViewer, nodePath: string, componentType: string, fieldName: string): void {
  if (paramApplyOf(componentType) !== null && !viewer.registry?.getByPath?.(componentType, nodePath)) {
    viewer.emit?.('component-field-changed', { nodePath, componentType, fieldName });
  }
}

/**
 * Push the updated `userData.realvirtual` values back into the live component
 * instance via the registered schema (so e.g. RVDrive.TargetSpeed reflects
 * the new value at runtime — not just inside userData).
 * Exported for the asset editor's executors.
 */
export function reapplySchemaForComponent(
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
  /**
   * plan-610: the authoring scope for reference resolution — a node; the
   * registry walks to its enclosing registered scope root, exactly like the
   * loader (`initSubtree` → `registerScopeNames`). Omitted = the unscoped
   * resolution every other caller has always had.
   */
  opts?: { scope?: Object3D | null },
): void {
  const reg = viewer.registry;
  if (!reg) return;
  // This same seam handles authored fields in both history directions, including
  // scene/placement overrides that do not pass through the asset executor.
  if (/^(RobotIK|Drive|Kinematic)(?:_\d+)?$/.test(componentType)) reg.invalidateRobotKinematics();
  // plan-502 F13: LogicSteps are built by the logic engine, not the component
  // registry — hand an edited step's fields to the running step instead.
  if (componentType.startsWith('LogicStep_')) {
    const stepNode = reg.getNode(nodePath);
    const stepRv = stepNode?.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    viewer.logicEngine?.reapplyStepFields(nodePath, componentType, stepRv?.[componentType] ?? {});
    return;
  }
  // DES gap #10: the DES runner seeds its config from the extras at bind. An authored edit
  // (and its undo/redo) of a type it binds reaches the bound run here, not only after a
  // re-place (contract-inspector-editors rule 6); the run's next reset re-runs setup.
  if (paramApplyOf(componentType) === 'des-extras') viewer.simulationKernel?.desControl?.()?.reconfigureFromExtras?.();
  const instance = reg.getComponentsAt(nodePath)?.find(([type]) => type === componentType)?.[1];
  const node = reg.getNode(nodePath);
  if (!node) return;
  const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
  const data = rv?.[componentType] ?? {};
  // Find the schema. Most components register via `getRegisteredFactories`;
  // a few (Drive, drive behaviors) have their schema on the class itself.
  const factory = getRegisteredFactories().get(componentType);
  // Fallback: instance carries a static `schema` field (Drive / drive behaviors).
  const ctor = instance ? (instance as object).constructor as { schema?: import('../../engine/rv-component-registry').ComponentSchema } : undefined;
  const schema = factory?.schema ?? ctor?.schema;
  if (instance && schema) {
    applySchema(instance as unknown as Record<string, unknown>, schema, data);
    resolveRefs(instance, reg, opts?.scope);
    reapplyConfig(instance);
    // Path edits and their inverses must refresh the filtered runtime order together.
    if (componentType === 'IKPath') {
      (instance as import('../../engine/rv-ik-path').RVIKPath).rebuildTargets(reg);
    }
    viewer.emit?.('component-config-reapplied', { nodePath, componentType });
  }
}

/**
 * `applySchema` writes a `componentRef` field back as the RAW `ComponentReference`
 * record from the extras — the same two-phase state the loader's STEP 1 leaves
 * behind. Without STEP 2 the instance would then hold `{type,path,componentType}`
 * where the component expects a resolved instance or an address string, and an
 * edited reference (DrivenBy, TargetLink, a signal slot) would silently stop
 * working until the next reload (plan-411 §2.1). Same call, same order as
 * rv-scene-loader's `constructComponentOnNode`.
 */
function resolveRefs(instance: unknown, registry: NodeRegistry, scope?: Object3D | null): void {
  try {
    resolveComponentRefs(instance as Record<string, unknown>, registry, scope ?? undefined);
  } catch (e) {
    console.warn('[scene-exec] component ref resolution failed after reapplySchema:', e);
  }
}

/**
 * Re-derive runtime state from the freshly-applied config fields. applySchema
 * only writes raw values onto the instance; components with a config→runtime
 * split (e.g. RVDrive's Direction → axis / isRotary, TargetSpeed → targetSpeed)
 * need this to take effect at runtime instead of only after a reload. Mirrors
 * the scene loader's overlay reconciliation, which calls reapplyConfig() too.
 */
function reapplyConfig(instance: unknown): void {
  const c = instance as { reapplyConfig?: () => void };
  if (typeof c.reapplyConfig === 'function') c.reapplyConfig();
  refreshSignalScope(); // plan-2406 3C: an edited / undone / redone input reference joins the Signal-scope live control (no-op otherwise)
}

// ─── addPlacement / removePlacement / transformPlacement ────────────────

async function addPlacementForward(op: AddPlacementOp, ctx: ExecutorContext): Promise<void> {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  if (!planner) throw new Error('LayoutPlannerPlugin not registered');
  await planner.placeFromRecord(op.placement);
}

function addPlacementInverse(op: AddPlacementOp, ctx: ExecutorContext): void {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  planner?.removePlacementById(op.placement.id);
}

function removePlacementForward(op: RemovePlacementOp, ctx: ExecutorContext): void {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  planner?.removePlacementById(op.placementId);
}

async function removePlacementInverse(op: RemovePlacementOp, ctx: ExecutorContext): Promise<void> {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  if (!planner) throw new Error('LayoutPlannerPlugin not registered');
  const hasRestoreIdentity = op.parentAddress !== undefined || op.siblingIndex !== undefined || op.liveAssetReference !== undefined;
  await planner.placeFromRecord(op.placement, op.liveAssetOverrides, hasRestoreIdentity ? {
    parentAddress: op.parentAddress, siblingIndex: op.siblingIndex, liveAssetReference: op.liveAssetReference,
  } : undefined);
}

function transformPlacementForward(op: TransformPlacementOp, ctx: ExecutorContext): void {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  planner?.applyTransformById(op.placementId, op.position, op.rotation, op.scale);
}

function transformPlacementInverse(op: TransformPlacementOp, ctx: ExecutorContext): void {
  const planner = ctx.viewer.getPlugin<LayoutPlannerPlugin>('layout-planner');
  planner?.applyTransformById(op.placementId, op.prev.position, op.prev.rotation, op.prev.scale);
}

