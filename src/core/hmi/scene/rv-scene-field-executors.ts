// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Field edits load on demand; reference context and undo stay in the op queue. */
import { WEB_COMPONENT_TYPE, WEB_COMPONENT_CODE_FIELD } from './rv-scene-edits';
import type { SetRootComponentFieldOp } from './rv-root-component-edits';
import { checkOpExecutionGuard } from '../../ops/rv-op-execution-guard';
import { notifySimStepChanged } from '../../engine/rv-sim-step';
import { saveStartPos, clearStartPos } from '../camera-startpos-store';
import { viewerModelKey } from '../../engine/rv-model-key';
import type { Object3D } from 'three';
import type { RVViewer } from '../../rv-viewer';
import type { RVViewerPlugin } from '../../rv-plugin';
import type { SetFieldOp, UnsetFieldOp, SetCodeOp, SetSceneSettingOp, SetCameraOp } from './rv-scene-edits';
import { fieldReferenceContext, setFieldReferenceContext } from '../../engine/rv-reference-context';
import { captureFieldEditShape, restoreFieldEditShape } from '../../ops/rv-field-edit-shape';
import { fieldOverrideTargetOf, readOverride, writeOverride, type OverrideFieldState } from '../../ops/rv-reference-guard';
import { addressedReferenceValue, reportReferenceNotAddressed, storingContextFor } from '../../engine/rv-reference-live-writer';
import { getAssetOverrides, overrideBaseOf, recordOverrideBase, writeSceneSettingField } from '../../engine/rv-asset-reference';
import { PARAMETRIC_COMPONENT_TYPE, emitParametricValuesChanged } from '../../engine/rv-parametric-component';
import { reportReferenceTargetUnsaved } from '../problems-store';
import { isSocketSwapPreparing } from '../../engine/rv-placement-instancer';
import { isAssetSocket } from '../../engine/rv-asset-socket';
import { clearProblem, reportProblem } from '../problems-store';
import { writeUserDataField, deleteUserDataField, reapplySchemaForComponent, syncSignalLinksRuntime, syncSignalsAt, type ExecutorContext } from './rv-scene-executors';

interface FieldUndo {
  context: import('../../engine/rv-reference-context').ReferenceResolutionContext | undefined;
  override?: OverrideFieldState;
}
const fieldContextUndo = new WeakMap<RVViewer, Map<string, FieldUndo>>();

function captureFieldContext(op: SetFieldOp | UnsetFieldOp, viewer: RVViewer, node: Object3D): void {
  captureFieldEditShape(viewer, op);
  let history = fieldContextUndo.get(viewer);
  if (!history) { history = new Map(); fieldContextUndo.set(viewer, history); }
  const target = fieldOverrideTargetOf(node, op.componentType, viewer.currentModelRoot);
  const fields = target ? readOverride(target.referenceNode, target.address)?.[op.componentType] : undefined;
  history.set(op.id, {
    context: fieldReferenceContext(node, op.componentType, op.fieldName),
    // The effective inherited value is not a previous override. Undo of the
    // first edit removes the record; later edits restore its previous value.
    override: target ? fields && Object.hasOwn(fields, op.fieldName)
      ? { has: true, value: fields[op.fieldName] } : { has: false } : undefined,
  });
}

function restoreFieldContext(op: SetFieldOp | UnsetFieldOp, ctx: ExecutorContext): void {
  restoreFieldEditShape(ctx.viewer, op);
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  const history = fieldContextUndo.get(ctx.viewer);
  const before = history?.get(op.id);
  if (!node || !before) return;
  setFieldReferenceContext(node, op.componentType, op.fieldName, before.context);
  const target = fieldOverrideTargetOf(node, op.componentType, ctx.viewer.currentModelRoot);
  if (target && before.override) writeOverride(target.referenceNode, target.address,
    op.componentType, op.fieldName, before.override.has ? before.override.value : undefined);
}

export async function setFieldForward(op: SetFieldOp, ctx: ExecutorContext, storedReferences = false): Promise<void> {
  await atomicSocketField(op, ctx, false, async () => {
    if (op.socketReference && op.componentType === 'AssetReference') await writeSocketReference(op, ctx, false);
    else await setFieldForwardInner(op, ctx, storedReferences);
  });
}

async function setFieldForwardInner(op: SetFieldOp, ctx: ExecutorContext, storedReferences: boolean): Promise<void> {
  checkOpExecutionGuard(op);
  // plan-769 Phase 3b: a ComponentReference the writer can pin is stored as its
  // ADDRESS — and written back onto the op (recorded after the apply, the Phase-2
  // idMap pattern), so the draft and the overlay the planner save bakes carry it too.
  const registry = ctx.viewer.registry;
  const owner = registry?.getNode(op.nodePath) ?? null;
  const target = owner ? fieldOverrideTargetOf(owner, op.componentType, ctx.viewer.currentModelRoot) : null;
  const context = registry && owner ? storingContextFor(registry, owner, ctx.viewer.currentModelRoot) : undefined;
  let addressed: unknown = op.value;
  // A referenceRewrite range already contains stored values. Its writer addressed
  // new picks; retained legacy/malformed slots must survive forward and redo verbatim.
  if (registry && owner && !storedReferences) {
    const notAddressed: string[] = [];
    addressed = addressedReferenceValue(registry, owner, op.componentType, op.fieldName, op.value, {
      storingContext: context,
      // F21: a reference into another document's not-yet-saved id is visible now.
      onUnsavedTarget: (t) => reportReferenceTargetUnsaved({
        referrerPath: op.nodePath, address: t.address,
        targetPath: registry.getPathForNode(t.target) ?? t.target.name,
        documentName: t.documentRoot?.name ?? 'the referenced document',
      }),
      onNotAddressed: (r) => { notAddressed.push(r.address); },
      inputRoot: ctx.viewer.currentModelRoot,
    });
    // plan-2484: a reference of placed content that names no node addressable in the
    // storing document is never stored as a raw path (contract-node-identity rules 1, 4):
    // refused before anything is captured or written, so the op is not recorded.
    if (notAddressed.length > 0) {
      throw new Error(reportReferenceNotAddressed({ nodePath: op.nodePath, componentType: op.componentType, fieldName: op.fieldName, written: notAddressed }));
    }
  }
  if (owner) {
    captureFieldContext(op, ctx.viewer, owner);
    if (target) recordOverrideBase(owner, op.componentType, op.fieldName, {
      has: op.prev !== undefined, value: op.prev, context: fieldReferenceContext(owner, op.componentType, op.fieldName),
    });
  }
  if (addressed !== op.value) (op as { value: unknown }).value = addressed;
  // Mirror the storing document's override in the live tree as the asset
  // executor does. Persistence still projects this same field op on save.
  if (target) writeOverride(target.referenceNode, target.address, op.componentType, op.fieldName, op.value);
  writeUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.value);
  if (owner) setFieldReferenceContext(owner, op.componentType, op.fieldName, context);
  reapplySchemaForComponent(ctx.viewer, op.nodePath, op.componentType);
  syncSignalLinksRuntime(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.value);
  syncSignalsAt(ctx, op.nodePath);
  notifyParametricValues(ctx.viewer, op);
  notifyDesOfDriveEdit(ctx.viewer, op.componentType);
  await reconcilePlacementOverrides(ctx.viewer, op, !!op.socketReference);
  ctx.viewer.markRenderDirty?.();
}

export async function setFieldInverse(op: SetFieldOp, ctx: ExecutorContext): Promise<void> {
  await atomicSocketField(op, ctx, true, async () => {
    if (op.socketReference && op.componentType === 'AssetReference') await writeSocketReference(op, ctx, true);
    else await setFieldInverseInner(op, ctx);
  });
}

async function setFieldInverseInner(op: SetFieldOp, ctx: ExecutorContext): Promise<void> {
  // Inverse of setField: restore prev. If prev was undefined the field was
  // never set on the original GLB — delete the override entirely.
  if (op.prev === undefined) {
    deleteUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName);
  } else {
    writeUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.prev);
  }
  restoreFieldContext(op, ctx);
  reapplySchemaForComponent(ctx.viewer, op.nodePath, op.componentType);
  syncSignalLinksRuntime(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.prev);
  syncSignalsAt(ctx, op.nodePath);
  notifyParametricValues(ctx.viewer, op);
  notifyDesOfDriveEdit(ctx.viewer, op.componentType);
  await reconcilePlacementOverrides(ctx.viewer, op);
  ctx.viewer.markRenderDirty?.();
}

export async function unsetFieldForward(op: UnsetFieldOp, ctx: ExecutorContext): Promise<void> {
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  if (node) captureFieldContext(op, ctx.viewer, node);
  const target = node ? fieldOverrideTargetOf(node, op.componentType, ctx.viewer.currentModelRoot) : null;
  if (target) writeOverride(target.referenceNode, target.address, op.componentType, op.fieldName, undefined);
  const base = node ? overrideBaseOf(node, op.componentType, op.fieldName) : null;
  if (base?.has) writeUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName, base.value);
  else deleteUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName);
  if (node) setFieldReferenceContext(node, op.componentType, op.fieldName, base?.context);
  reapplySchemaForComponent(ctx.viewer, op.nodePath, op.componentType);
  syncSignalLinksRuntime(ctx.viewer, op.nodePath, op.componentType, op.fieldName, undefined);
  syncSignalsAt(ctx, op.nodePath);
  notifyParametricValues(ctx.viewer, op);
  notifyDesOfDriveEdit(ctx.viewer, op.componentType);
  await reconcilePlacementOverrides(ctx.viewer, op);
  ctx.viewer.markRenderDirty?.();
}

export async function unsetFieldInverse(op: UnsetFieldOp, ctx: ExecutorContext): Promise<void> {
  // Inverse of unset: restore the prev value.
  writeUserDataField(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.prev);
  restoreFieldContext(op, ctx);
  reapplySchemaForComponent(ctx.viewer, op.nodePath, op.componentType);
  syncSignalLinksRuntime(ctx.viewer, op.nodePath, op.componentType, op.fieldName, op.prev);
  syncSignalsAt(ctx, op.nodePath);
  notifyParametricValues(ctx.viewer, op);
  notifyDesOfDriveEdit(ctx.viewer, op.componentType);
  await reconcilePlacementOverrides(ctx.viewer, op);
  ctx.viewer.markRenderDirty?.();
}

/** A placement-level override edit is reconciled by core, with or without a planner. */
async function reconcilePlacementOverrides(viewer: RVViewer, op: { nodePath: string; componentType: string }, strict = false): Promise<void> {
  if (op.componentType !== 'AssetOverrides' && op.componentType !== 'AssetReference') return;
  const node = viewer.registry?.getNode(op.nodePath);
  if (!node) return;
  if (isSocketSwapPreparing(viewer.placements)) return;
  if (op.componentType === 'AssetOverrides') await viewer.placements.reconcile(node, { strict });
  if (op.componentType === 'AssetReference' && isAssetSocket(node)
    && viewer.registry?.getAddressForNode(node)?.startsWith('#')) await viewer.placements.reconcileSocket(node, { strict });
  // Override reconciliation updates JSON on surviving consumers. Reapply their
  // ordinary component config in both history directions as well as on replace.
  const occurrence = viewer.registry?.contentOccurrenceOf(node);
  if (occurrence === null || occurrence === undefined) return;
  for (const [address, patch] of Object.entries(getAssetOverrides(node)?.byAddress ?? {})) {
    const read = viewer.registry!.resolveRefInOccurrence(occurrence, { address });
    if (read.status !== 'resolved') continue;
    const path = viewer.registry!.getPathForNode(read.node);
    if (path === null) continue;
    for (const [component, fields] of Object.entries(patch)) {
      if (component === 'AssetReference' || component === 'AssetOverrides') continue;
      reapplySchemaForComponent(viewer, path, component);
      for (const field of Object.keys(fields)) syncSignalLinksRuntime(viewer, path, component, field, read.node.userData?.realvirtual?.[component]?.[field]);
    }
  }
}

async function writeSocketReference(op: SetFieldOp, ctx: ExecutorContext, inverse: boolean): Promise<void> {
  checkOpExecutionGuard(op);
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  if (!node || !isAssetSocket(node) || !ctx.viewer.registry?.getAddressForNode(node)?.startsWith('#')
    || op.componentType !== 'AssetReference' || op.fieldName !== 'assetId') {
    throw new Error('An atomic socket reference requires an indexed AssetSocket');
  }
  const value = inverse ? op.socketReference!.prev : op.socketReference!.value;
  if (value === undefined) delete node.userData.realvirtual.AssetReference;
  else node.userData.realvirtual.AssetReference = structuredClone(value);
  await reconcilePlacementOverrides(ctx.viewer, op, !inverse);
  ctx.viewer.emit?.('component-field-changed', { nodePath: op.nodePath, componentType: 'AssetReference', fieldName: 'assetId' });
  ctx.viewer.markRenderDirty?.();
}

/** An unrecorded failing op must compensate its live changes before throwing. */
async function atomicSocketField(op: SetFieldOp, ctx: ExecutorContext, inverse: boolean, apply: () => Promise<void>): Promise<void> {
  const node = ctx.viewer.registry?.getNode(op.nodePath);
  const socketEdit = !!op.socketReference;
  const swapField = ctx.viewer.placements?.socketSwapInProgress
    && op.componentType !== 'AssetReference' && op.componentType !== 'AssetOverrides';
  if (!node || (!socketEdit && !swapField)) return apply();
  // Inverse writes the saved value even when its content is unavailable. The
  // ordinary loader shows its missing-reference placeholder; never restore B.
  if (inverse) return apply();
  const previous = node.userData.realvirtual?.[op.componentType];
  const snapshot = previous === undefined ? undefined : structuredClone(previous);
  try { await apply(); if (socketEdit) clearProblem(`socket-replace-load-failed:${op.nodePath}`); }
  catch (error) {
    if (ctx.viewer.registry?.getNode(op.nodePath) !== node) throw error;
    if (snapshot === undefined) delete node.userData.realvirtual[op.componentType];
    else node.userData.realvirtual[op.componentType] = snapshot;
    restoreFieldContext(op, ctx);
    // The failed op was never recorded. Compensate its component as well as its
    // JSON before the document rolls back the previously recorded ops.
    try {
      reapplySchemaForComponent(ctx.viewer, op.nodePath, op.componentType);
      syncSignalLinksRuntime(ctx.viewer, op.nodePath, op.componentType, op.fieldName, snapshot?.[op.fieldName]);
    } catch { /* The original failure still aborts the complete swap. */ }
    await reconcilePlacementOverrides(ctx.viewer, op);
    if (socketEdit) reportProblem({ id: `socket-replace-load-failed:${op.nodePath}`, code: 'socket-replace-load-failed', severity: 'error',
      title: 'Socket replacement failed', detail: String(error), nodePath: op.nodePath });
    throw error;
  }
}

/**
 * plan-650 Phase 5: a write to `ParametricComponent.Values` (do, undo or redo)
 * re-materialises the placement that holds the family — the listener lives in
 * the lazily loaded placement module and is absent until it ran once.
 */
function notifyParametricValues(viewer: RVViewer, op: { nodePath: string; componentType: string; fieldName: string }): void {
  if (op.componentType !== PARAMETRIC_COMPONENT_TYPE || op.fieldName !== 'Values') return;
  emitParametricValuesChanged(viewer, op.nodePath);
}

/**
 * LOP #460: a bound DES run caches the belt speed of its conveyors (the transit timer
 * reads the Transport Drive's TargetSpeed at setup). After an authored Drive edit -
 * applied to the drive instance by the re-apply above - the run re-configures, so a
 * part that enters afterwards travels at the new speed; a part already in transit
 * keeps its scheduled arrival (contract-inspector-editors rule 6).
 */
function notifyDesOfDriveEdit(viewer: RVViewer, componentType: string): void {
  if (/^Drive(?:_\d+)?$/.test(componentType)) viewer.simulationKernel?.desControl?.()?.reconfigureFromExtras?.();
}


// ─── setCode (WebComponent script source, plan-210) ─────────────────────
//
// Writes the script source into `userData.realvirtual.WebComponent.Code` on
// the live node — the same overlay shape `materialise()` produces, so a
// reload replays identically. Component (re)instantiation from the changed
// code (hot-reload) is plan-210 phase 2 and deliberately NOT wired here;
// `reapplySchemaForComponent` is a graceful no-op until a `WebComponent`
// factory registers.

export function setCodeForward(op: SetCodeOp, ctx: ExecutorContext): void {
  writeUserDataField(ctx.viewer, op.nodePath, WEB_COMPONENT_TYPE, WEB_COMPONENT_CODE_FIELD, op.code);
  reapplySchemaForComponent(ctx.viewer, op.nodePath, WEB_COMPONENT_TYPE);
}

export function setCodeInverse(op: SetCodeOp, ctx: ExecutorContext): void {
  // Restore prev; when prev was undefined the node had no script before —
  // delete the override entirely (mirrors setField's inverse semantics).
  if (op.prev === undefined) {
    deleteUserDataField(ctx.viewer, op.nodePath, WEB_COMPONENT_TYPE, WEB_COMPONENT_CODE_FIELD);
  } else {
    writeUserDataField(ctx.viewer, op.nodePath, WEB_COMPONENT_TYPE, WEB_COMPONENT_CODE_FIELD, op.prev);
  }
  reapplySchemaForComponent(ctx.viewer, op.nodePath, WEB_COMPONENT_TYPE);
}


/** Scene-extras fields and their live component, forward and inverse. */
export async function setRootComponentFieldLive(op: SetRootComponentFieldOp, value: unknown, ctx: ExecutorContext): Promise<void> {
  checkOpExecutionGuard(op);
  const root = ctx.viewer.currentModelRoot, registry = ctx.viewer.registry;
  const { signalStore, transportManager } = ctx.viewer;
  if (!root || !registry) return;
  const { applyRootComponentPatchLive } = await import('../../engine/rv-root-component-live');
  checkOpExecutionGuard(op);
  applyRootComponentPatchLive(root, registry, { [op.component]: { [op.field]: value },
    ...(op.componentWasAbsent ? { removeEmpty: { [op.component]: true } } : {}) },
    { registry, root, scene: ctx.viewer.scene, signalStore, transportManager });
  ctx.viewer.markRenderDirty?.();
}

/**
 * plan-2330 Phase 3a: a scene setting on the MAIN model root (forward: `value`,
 * inverse: `prev`). Grid/snap update immediately through the optional planner;
 * the loop picks the step up at reset; physics changes on load (inspector-editors 6).
 */
export function setSceneSettingLive(op: SetSceneSettingOp, value: SetSceneSettingOp['value'], ctx: ExecutorContext): void {
  const root = ctx.viewer.currentModelRoot;
  if (!root) return;
  writeSceneSettingField(root, op.field, value);
  ctx.viewer.emit?.('component-field-changed', {
    nodePath: ctx.viewer.registry?.getPathForNode(root) ?? '', componentType: 'SceneSettings', fieldName: op.field,
  });
  if (op.field === 'fixedTimeStepHz') notifySimStepChanged();
  // Absent means no opinion, including undo of the first authored grid value.
  if (op.field === 'gridSizeMm' && typeof value === 'number') {
    ctx.viewer.getPlugin<RVViewerPlugin & { setGridSize(mm: number): void }>('layout-planner')?.setGridSize(value);
  }
}


// ─── setCamera ──────────────────────────────────────────────────────────

export function setCameraForward(op: SetCameraOp, ctx: ExecutorContext): void {
  const key = viewerModelKey(ctx.viewer);
  if (!key) return;
  if (op.preset) saveStartPos(key, op.preset);
  else clearStartPos(key);
  // Kick the camera plugin to re-tween if it wants. The CAMERA_START_CHANGED
  // event fires from the saveStartPos / clearStartPos helpers automatically.
}

export function setCameraInverse(op: SetCameraOp, ctx: ExecutorContext): void {
  const key = viewerModelKey(ctx.viewer);
  if (!key) return;
  if (op.prev) saveStartPos(key, op.prev);
  else clearStartPos(key);
}
