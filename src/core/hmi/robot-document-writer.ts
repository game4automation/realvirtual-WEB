// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Document-bound node edits shared by on-demand robot and mechanism tools. */
import type { RVViewer } from '../rv-viewer';
import type { RuntimeNodeSpec } from '../engine/rv-scene-loader';
import type { RvDocument, RvApplyOptions } from '../ops/rv-document';
import type { RvNodeTransform } from '../ops/rv-unified-ops';
import { makeAssetComposite, makeSceneComposite, type RvTransformNodeOp, type RvSetFieldOp } from '../ops/rv-unified-ops';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { addressedReferenceValue, storingContextFor } from '../engine/rv-reference-live-writer';
import { getActiveEditTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-singleton';
import { freshOpId } from './scene/rv-scene-edits';
import { makeAddNodeOp } from './scene/rv-scene-node-ops';
import { enqueueDocumentEdit } from './rv-bind-queue';
import { runLeaseBlocker } from './rv-run-lease';
import { reserveNodeId, type NodeCreationIdentity } from './node-identity-reserve';

export interface RobotDocumentWriter {
  readonly document: RvDocument;
  readonly persistence: 'asset' | 'scene';
  isCurrent(): boolean;
  withTransaction(label: string, fn: () => Promise<void>): Promise<void>;
  /** Call inside withTransaction; supplied identity is checked again in that queue. */
  createNode(spec: RuntimeNodeSpec, identity?: NodeCreationIdentity): Promise<void>;
  deleteNode(nodePath: string, spec: RuntimeNodeSpec): Promise<void>;
  setTransform(nodePath: string, transform: RvNodeTransform, prev: RvNodeTransform, options?: RvApplyOptions): Promise<void>;
  applyPose(label: string, ops: readonly (RvTransformNodeOp | RvSetFieldOp)[], options?: RvApplyOptions): Promise<void>;
  setField(nodePath: string, componentType: string, fieldName: string, value: unknown, prev: unknown): Promise<void>;
  /** The Inspector's Revert op (`unsetField`): on placed content it removes the override, the asset's value is back. */
  unsetField(nodePath: string, componentType: string, fieldName: string, prev: unknown): Promise<void>;
  /** Existing list entries are stored values; only the caller's new entries are addressed. */
  setStoredReferenceList(nodePath: string, componentType: string, fieldName: string, value: unknown[], prev: unknown): Promise<void>;
}

/** Allocation-free availability check for command enablement and hover refresh. */
export function robotDocumentAvailable(viewer: RVViewer): boolean {
  return !!viewer.registry && !!(getActiveEditTarget().assetDocument ?? getSceneStore());
}

/** Capture once per command/gesture; queued work must never follow a document switch. */
export function robotDocumentWriter(viewer: RVViewer): RobotDocumentWriter | undefined {
  // Routing needs the live document, not its autosave/durability policy. The
  // command's document gate has already checked whether authoring is allowed.
  const asset = getActiveEditTarget().assetDocument, store = asset ? undefined : getSceneStore();
  const source = asset ?? store, registry = viewer.registry;
  const root = viewer.currentModelRoot, openId = viewer.documentOpenId;
  if (!source || !registry) return;
  const isCurrent = () => viewer.registry === registry && viewer.currentModelRoot === root
    && viewer.documentOpenId === openId && (asset
    ? getActiveEditTarget().assetDocument === asset
    : !getActiveEditTarget().assetDocument && getSceneStore() === store);
  const assertCurrent = () => {
    const lease = runLeaseBlocker();
    if (lease) throw new Error(lease.reason);
    if (!isCurrent()) throw new Error('Document changed while editing robot points');
    const lock = asset?.lockOwner;
    if (lock) throw new Error(lock.kind === 'test-run' ? 'Stop the test run to teach' : 'The document is locked');
  };
  const header = () => ({ id: freshOpId(), ts: Date.now(), schemaV: 1 as const });
  return {
    document: source.document ?? source as unknown as RvDocument, persistence: asset ? 'asset' : 'scene', isCurrent,
    withTransaction: (label, fn) => enqueueDocumentEdit(source, async () => {
      assertCurrent();
      await source.withTransaction(label, async () => { await fn(); assertCurrent(); });
    }),
    async createNode(spec, identity) {
      assertCurrent();
      // K10: a reservation made before dispatch can be occupied by queued work.
      const nodeId = identity ? reserveNodeId(registry, root, identity.nodeId, identity.occupiedCode) : undefined;
      const refusal = refuseAddInPlacedContent(registry, spec.parentPath);
      if (refusal) throw new Error(refusal);
      const path = `${spec.parentPath}/${spec.name}`;
      if (registry.getNode(path)) throw new Error(`The node "${path}" already exists`);
      if (asset) {
        const transform = { position: spec.position, quaternion: spec.quaternion, scale: spec.scale };
        if (identity) {
          await asset.applyOp({ ...header(), kind: 'createNode', nodePath: path, transform, idMap: { node: nodeId! } });
        } else {
          const created = await asset.createEmptyNode(spec.parentPath, spec.name, { transform });
          if (created !== path) throw new Error('The robot point destination changed');
        }
        for (const [type, fields] of Object.entries(spec.components)) {
          asset.addComponent(path, type, fields);
          await asset.whenIdle();
        }
      } else {
        const op = makeAddNodeOp(registry, spec);
        if (identity) op.idMap = { node: nodeId! };
        await store!.applyOp(op);
      }
      const node = registry.getNode(path);
      if (!node || Object.keys(spec.components).some(type => !registry.componentOn(node, type))) {
        throw new Error(`The node "${path}" could not be created`);
      }
    },
    async deleteNode(nodePath, spec) {
      assertCurrent();
      if (asset) { asset.deleteNode(nodePath); await asset.whenIdle(); }
      else {
        const node = registry.getNode(nodePath);
        const authored = !!node && node.userData.__rvAdded !== true;
        // P4-5 force can remove an authored point leaf. Preserve the authored
        // removal flag for undo and GLB replay; the loader owns eligibility.
        if (authored) {
          const { isAuthoredRemovalEligible } = await import('../engine/rv-scene-loader');
          assertCurrent();
          if (!isAuthoredRemovalEligible(node)) throw new Error('This point has authored structure. Open the asset editor to delete the complete subtree.');
        }
        await store!.applyOp({ ...header(), kind: 'removeNode', nodePath, spec, ...(authored ? { authored: true } : {}) });
      }
      if (registry.getNode(nodePath)) throw new Error(`The node "${nodePath}" could not be deleted`);
    },
    async setTransform(nodePath, transform, prev, options) {
      assertCurrent();
      if (asset) {
        const node = registry.getNode(nodePath);
        if (!node) throw new Error(`The node "${nodePath}" is unavailable`);
        // Asset transforms are complete. Preserve the authored scale (including
        // mirrored Unity targets) when a pose-only gesture omits it.
        const scale = node.scale.toArray();
        await asset.transformNode(nodePath, { ...transform, scale: transform.scale ?? scale },
          { ...prev, scale: prev.scale ?? scale }, options);
        await asset.whenIdle();
      }
      else await store!.applyOp({ ...header(), kind: 'transformNode', nodePath, transform, prev }, options);
    },
    async setStoredReferenceList(nodePath, componentType, fieldName, value, prev) {
      assertCurrent();
      const refusal = refuseAddInPlacedContent(registry, nodePath);
      if (refusal) throw new Error(refusal);
      await source.applyOp(makeSceneComposite('Edit stored reference list', [{ ...header(), kind: 'setField',
        nodePath, componentType, fieldName, value: structuredClone(value), prev: structuredClone(prev),
      }], { referenceRewrite: true }));
      assertCurrent();
    },
    async applyPose(label, ops, options) {
      assertCurrent();
      // The participant must see the caller's solved AxisPos alongside the
      // transform, including an explicitly stored unreachable pose's empty list.
      const prepared = ops.map(op => {
        const node = registry.getNode(op.nodePath);
        if (!node) throw new Error(`The node "${op.nodePath}" is unavailable`);
        if (op.kind === 'setField') return { ...op, value: addressedReferenceValue(registry, node,
          op.componentType, op.fieldName, op.value, {
            storingContext: storingContextFor(registry, node, viewer.currentModelRoot), inputRoot: viewer.currentModelRoot,
          }) };
        if (!asset) return op;
        const scale = node.scale.toArray();
        return { ...op, transform: { ...op.transform, scale: op.transform.scale ?? scale },
          prev: { ...op.prev, scale: op.prev.scale ?? scale } };
      });
      if (asset) await asset.applyOp(makeAssetComposite(label, prepared), options);
      else await store!.applyOp(makeSceneComposite(label, prepared), options);
      assertCurrent();
    },
    async setField(nodePath, componentType, fieldName, value, prev) {
      assertCurrent();
      const node = registry.getNode(nodePath);
      if (!node) throw new Error(`The node "${nodePath}" is unavailable`);
      value = addressedReferenceValue(registry, node, componentType, fieldName, value, {
        storingContext: storingContextFor(registry, node, viewer.currentModelRoot), inputRoot: viewer.currentModelRoot,
      });
      if (asset) await asset.setFieldAwaited(nodePath, componentType, fieldName, value, prev);
      else await store!.applyOp({ ...header(), kind: 'setField', nodePath, componentType, fieldName, value, prev });
    },
    async unsetField(nodePath, componentType, fieldName, prev) {
      assertCurrent();
      if (!registry.getNode(nodePath)) throw new Error(`The node "${nodePath}" is unavailable`);
      if (asset) await asset.unsetFieldAwaited(nodePath, componentType, fieldName, structuredClone(prev));
      else await store!.applyOp({ ...header(), kind: 'unsetField', nodePath, componentType, fieldName, prev: structuredClone(prev) });
    },
  };
}
