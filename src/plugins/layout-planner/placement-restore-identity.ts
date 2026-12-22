// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { MathUtils, type Object3D } from 'three';
import type { RVViewer } from '../../core/rv-viewer';
import type { BakedAsset } from '../../core/engine/rv-bake-chunk';
import type { PlacementInstancer, DeferredPlacementHooks, PlacementRef } from '../../core/engine/rv-placement-instancer';
import {
  getAssetReference, setAssetReference, setAssetOverrides,
  type AssetOverrides,
} from '../../core/engine/rv-asset-reference';
import { referenceEnabled } from '../../core/engine/rv-placement-enabled';
import { childOccurrence, setNodeId } from '../../core/engine/rv-node-id';
import { documentOccurrenceOfNode, relativeAddress } from '../../core/engine/rv-reference-writer';
import type { RemovePlacementOp } from '../../core/hmi/scene/rv-scene-edits';
import { getSceneStore } from '../../core/hmi/scene/scene-store-singleton';
import { clearProblem, clearProblemsOfCode, reportProblem } from '../../core/hmi/problems-store';
import { sameDocumentBase } from '../../core/editor/active-asset-store';
import type { LayoutStore, PlacedComponent, LibraryCatalogEntry } from './rv-layout-store';
import { originFields, type DocumentScope } from '../../core/library/library-origin';

/** The record's original reference derivation, shared with the legacy builders. */
export function refOfRecord(p: Pick<PlacedComponent, 'catalogId' | 'glbUrl' | 'providerId' | 'sourceId'>, url?: string): PlacementRef {
  return { catalogId: p.catalogId, glbUrl: p.glbUrl, ...(url !== undefined ? { url } : {}),
    ...originFields({ providerId: p.providerId, sourceId: p.sourceId }) };
}

export type PlacementRestoreOptions = Pick<RemovePlacementOp, 'parentAddress' | 'siblingIndex' | 'liveAssetReference'>;

/** Restore diagnostics belong to the model, including on plugin disposal. */
export function clearPlacementRestoreProblems(): void {
  clearProblemsOfCode('undo-placement-parent-unresolved');
  clearProblemsOfCode('undo-placement-parent-unaddressable');
}

/** Data that must be captured before removing any member of a multi-delete. */
export function capturePlacementIdentity(viewer: RVViewer, root: Object3D, defaultParent?: Object3D): PlacementRestoreOptions {
  const registry = viewer.registry, model = viewer.currentModelRoot, parent = root.parent;
  const liveAssetReference = structuredClone(getAssetReference(root));
  let parentAddress: string | null | undefined = null;
  if (parent !== defaultParent) {
    const absolute = parent && registry?.getAddressForNode(parent);
    const occurrence = registry && model ? documentOccurrenceOfNode(registry, model) : null;
    parentAddress = (absolute && occurrence !== null ? relativeAddress(occurrence, absolute) : null) ?? undefined;
    // Missing identity omits only the address, never the independent reference.
    // Undo reports this fallback without persisting a guessed address or path.
  }
  return { ...(parentAddress !== undefined ? { parentAddress } : {}), liveAssetReference };
}

/** The build checks liveness after every await and stamps identity before registration. */
export interface PlacementRestoreBuildOptions {
  current(): boolean;
  prepare(node: Object3D): void;
  /** Preserve the final root pose; fresh content still gets its normal pivot. */
  skipFloorAlign: true;
  disabled: boolean;
  occurrence: string;
}

/** Internal host seam, following ParametricSwapHost; no command policy here. */
export interface PlacementRestoreHost {
  readonly store: LayoutStore;
  readonly _viewer: RVViewer | null;
  readonly _placements: PlacementInstancer;
  readonly _catalogsLoaded: Promise<unknown>;
  readonly _objectMap: Map<string, Object3D>;
  _documentScope(): DocumentScope;
  getPlacementParent(): Object3D;
  _findCatalogEntryById(id: string): LibraryCatalogEntry | null;
  _buildPlacementFromRecord(p: PlacedComponent, url?: string, baked?: BakedAsset,
    parent?: Object3D, restore?: PlacementRestoreBuildOptions): Promise<Object3D | null>;
  _deferredHooks(recordOf: (id: string) => PlacedComponent | undefined, occurrence?: string): DeferredPlacementHooks;
  _scheduleSnapPairingRebuild(): void;
}

/** Registry callbacks only select the parent; no stale callback publishes anything. */
async function restoreParent(viewer: RVViewer, address: string | null, current: () => boolean, defaultParent: Object3D): Promise<Object3D | null> {
  const model = viewer.currentModelRoot!, registry = viewer.registry!;
  if (address === null) return defaultParent;
  return new Promise(resolve => {
    const result = registry.whenResolved(model, { address }, node => resolve(current() ? node : null),
      reason => resolve(reason === 'unloaded' || !current() ? null : defaultParent),
      { context: { occurrence: documentOccurrenceOfNode(registry, model) ?? '' } });
    // A synchronous miss has no callback. Only pending may wait for one.
    if (result.status === 'resolved') resolve(current() ? result.node : null);
    else if (result.status !== 'pending') resolve(current() ? defaultParent : null);
  });
}

function spliceChildTo(node: Object3D, index: number | undefined): void {
  const children = node.parent?.children;
  if (!children || index === undefined || index < 0) return;
  const at = children.indexOf(node);
  if (at < 0) return;
  children.splice(at, 1);
  children.splice(Math.min(index, children.length), 0, node);
}

function abortRestore(): never {
  // RvDocument keeps its object across opens and moves history stacks only
  // after the inverse resolves. Reject cancellation so the old undo cannot
  // pop or append an entry in the NEXT document's history.
  throw new DOMException('The document for this placement undo is no longer active', 'AbortError');
}

/** One entry point for record-only restore and the optional remove/undo identity. */
export async function restorePlacementRecord(
  host: PlacementRestoreHost, p: PlacedComponent, liveAssetOverrides?: AssetOverrides | null,
  restore?: PlacementRestoreOptions,
): Promise<void> {
  // Capture before the first wait, including boot's catalog barrier.
  const viewer = host._viewer, model = viewer?.currentModelRoot, registry = viewer?.registry;
  const defaultParent = restore ? host.getPlacementParent() : undefined;
  const sceneStore = restore ? getSceneStore() : null;
  const document = sceneStore?.document, identity = sceneStore?.documentIdentity?.();
  const current = () => host._viewer === viewer && viewer?.currentModelRoot === model && viewer?.registry === registry
    && host.getPlacementParent() === defaultParent
    && getSceneStore() === sceneStore && sceneStore?.document === document
    && (identity ? sameDocumentBase(sceneStore?.documentIdentity?.() ?? null, identity) : !sceneStore?.documentIdentity?.());
  await host._catalogsLoaded;
  if (restore && !current()) abortRestore();
  if (host._objectMap.has(p.id)) return;
  // Only the original record enters the store (plan-2670); own layers never alias the op.
  const buildRecord = { ...p, assetOverrides: structuredClone(
    (liveAssetOverrides === undefined ? p.assetOverrides : liveAssetOverrides) ?? undefined,
  ) };
  let parent: Object3D | undefined, baked: BakedAsset | undefined, build: PlacementRestoreBuildOptions | undefined;
  let fallback: 'undo-placement-parent-unresolved' | 'undo-placement-parent-unaddressable' | undefined;
  if (restore) {
    if (!viewer || !current()) abortRestore();
    if (restore.parentAddress != null && (!model || !registry)) abortRestore();
    const resolved = restore.parentAddress == null ? defaultParent!
      : await restoreParent(viewer, restore.parentAddress, current, defaultParent!);
    if (!resolved || !current()) abortRestore();
    parent = resolved;
    if (restore.parentAddress === undefined) fallback = 'undo-placement-parent-unaddressable';
    else if (restore.parentAddress !== null && parent === defaultParent) fallback = 'undo-placement-parent-unresolved';
    const prepare = (node: Object3D) => {
      setNodeId(node, p.id);
      if (restore.liveAssetReference !== undefined) {
        if (restore.liveAssetReference === null) delete node.userData.realvirtual?.AssetReference;
        else setAssetReference(node, structuredClone(restore.liveAssetReference));
      }
      node.position.fromArray(p.position);
      node.rotation.set(MathUtils.degToRad(p.rotation[0]), MathUtils.degToRad(p.rotation[1]), MathUtils.degToRad(p.rotation[2]));
      node.scale.set(p.scale?.[0] || 1, p.scale?.[1] || 1, p.scale?.[2] || 1);
      node.updateMatrix();
    };
    const ref = restore.liveAssetReference;
    const parentOccurrence = registry ? (registry.isReferenceNode(parent)
      ? registry.contentOccurrenceOf(parent) : documentOccurrenceOfNode(registry, parent)) : null;
    build = { current, prepare, skipFloorAlign: true, disabled: ref?.enabled === false && ref.embedded !== true,
      occurrence: childOccurrence(parentOccurrence ?? '', p.id) };
    const entry = host._findCatalogEntryById(p.catalogId);
    if (!build.disabled && !p.splatUrl && !(entry?.virtual && entry.desType)) {
      // Prepare before entering the synchronous materialize/register window.
      baked = await host._placements.resolveBaked(refOfRecord(buildRecord), {
        overrides: buildRecord.assetOverrides ?? null, scope: host._documentScope(),
      });
      if (!current()) abortRestore();
    }
  }
  const node = await host._buildPlacementFromRecord(buildRecord, undefined, baked, parent, build);
  if (restore && !current()) abortRestore();
  if (!node) return;
  if (build) spliceChildTo(node, restore?.siblingIndex);
  if (build && !referenceEnabled(node)) {
    // Remember the empty root through PlacementEnabled.skipDisabled, with the
    // same hooks an authored deferred placement uses when enabled later.
    setAssetOverrides(node, structuredClone(buildRecord.assetOverrides ?? null));
    registry!.registerNodeIdInParentDocument(node);
    host._placements.materializeDeferred([{
      node, id: p.id, label: p.label, occurrence: build.occurrence,
      ref: refOfRecord(p), scope: host._documentScope(), pivot: true,
    }], host._deferredHooks(id => host.store.getSnapshot().placed.find(record => record.id === id), build.occurrence));
  }
  host.store.addComponent({ ...p });
  if (build && current()) {
    clearProblem(`undo-placement-parent-unresolved:${p.id}`);
    clearProblem(`undo-placement-parent-unaddressable:${p.id}`);
    if (fallback) reportProblem({ id: `${fallback}:${p.id}`, severity: 'warning',
      code: fallback === 'undo-placement-parent-unaddressable' ? 'undo-placement-parent-unaddressable' : 'undo-placement-parent-unresolved',
      title: fallback === 'undo-placement-parent-unaddressable' ? 'Undo placement parent unaddressable' : 'Undo placement parent unresolved',
      detail: `Undo restored "${p.label}" under the planner's default parent because ${restore!.parentAddress === undefined
        ? 'its original parent had no document-relative address'
        : `parent ${restore!.parentAddress} could not be resolved`}. The stored parent assignment has not changed.` });
  }
  host._scheduleSnapPairingRebuild();
  host._viewer?.markRenderDirty();
}
