// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Lazy scene integration for the shared target-bound preview service. */
import { randomUuid } from '../engine/rv-random-uuid';
import { Group } from 'three';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { identityIdOf } from '../engine/rv-decode-identity';
import { setNodeId } from '../engine/rv-node-id';
import { getAssetReference, setAssetReference } from '../engine/rv-asset-reference';
import { resolveReferenceUrl } from '../engine/rv-glb-compose';
import { canRegenerate, storedParametricRuntime, type ParametricRuntime } from '../engine/rv-parametric-component';
import { carryByteOrigin, registerLocalInputUrl } from '../engine/rv-script-trust';
import { parametricFamilyByteOrigin, requireParametricGeneratorConsent } from '../engine/rv-parametric-consent';
import { getActiveEditTarget } from '../hmi/rv-edit-target';
import { getActiveAssetContext, getActiveAssetVersion, subscribeActiveAsset } from './active-asset-store';
import { objectToGlb } from '../import/rv-import-object';
import { detachLiveUserData, pruneRuntimeHelpers } from './rv-asset-export-helpers';
import { createParametricPreviewInstance, type ParametricPreviewSource } from './rv-parametric-preview-instance';
import { parametricPreviewFor, type ParametricPreviewHost } from './rv-parametric-preview-service';
import { retireBakedAsset } from '../engine/rv-parametric-cache-bake';
import type { ParametricEditStore } from './rv-parametric-edit-store';
import { pathInPlacedContent } from '../engine/rv-reference-scope';
import { PLACED_CONTENT_CODE, PLACED_CONTENT_MESSAGE } from './rv-parametric-regenerate';

interface PreviewPlanner {
  resolveParametricPreview(node: Object3D, values: Readonly<Record<string, unknown>>): Promise<ParametricPreviewSource>;
}

export function createParametricPreviewHost(viewer: RVViewer, node: Object3D, store: ParametricEditStore): ParametricPreviewHost {
  const session = viewer.currentModelRoot;
  const documentOpenId = viewer.documentOpenId;
  const document = getActiveEditTarget().documentKey;
  const active = getActiveAssetContext();
  const asset = active?.viewer === viewer ? active : null;
  const assetVersion = getActiveAssetVersion();
  const address = viewer.registry?.getAddressForNode(node);
  let closed = false;
  let snapshot: Promise<ArrayBuffer> | undefined;
  let snapshotCode: { text: string; runtime: ParametricRuntime } | undefined;
  const key = `parametric-preview:${randomUuid()}`;
  const valid = () => !closed && viewer.documentOpenId === documentOpenId && viewer.currentModelRoot === session
    && getActiveEditTarget().documentKey === document
    && !!address && viewer.registry?.getAddressForNode(node) === address
    && !!session && isUnder(node, session)
    && canRegenerate(viewer) && getActiveAssetVersion() === assetVersion
    && (!asset || getActiveAssetContext()?.doc === asset.doc);
  const cancelIfInvalid = () => { if (!valid()) parametricPreviewFor(store).cancel(); };
  const offFrame = viewer.onBeforeFrame(cancelIfInvalid);
  const offClear = viewer.on('model-cleared', () => parametricPreviewFor(store).cancel());
  const offMode = viewer.on('mode-changing', () => parametricPreviewFor(store).cancel());
  const offAsset = subscribeActiveAsset(cancelIfInvalid);
  return {
    valid,
    async calculate(values, signal) {
      if (!canRegenerate(viewer)) throw new Error('Stop the simulation to preview geometry.');
      const current = () => !signal.aborted && valid() && canRegenerate(viewer);
      let source: ParametricPreviewSource;
      if (asset) {
        // Fix round 3 (T1): placed content is another file's baked family; its code
        // (or an override of it) never runs from the editor's preview.
        const path = viewer.registry?.getPathForNode(node);
        if (path && pathInPlacedContent(path, viewer.registry)) {
          throw Object.assign(new Error(PLACED_CONTENT_MESSAGE), { code: PLACED_CONTENT_CODE });
        }
        const id = identityIdOf(node);
        if (!id) throw new Error('The parametric family has no node identity');
        // Snapshot the current authoring tree, including unsaved code/parts. All
        // preparation and generation run on the cache's private decoded tree.
        if (!snapshot) {
          // Code and runtime are captured with the snapshot (synchronous part): the run
          // rule below checks exactly what the snapshot will run (fix round Phase 2, finding 2).
          const pc = node.userData.realvirtual?.ParametricComponent as { Code?: unknown } | undefined;
          snapshotCode = { text: typeof pc?.Code === 'string' ? pc.Code : '', runtime: storedParametricRuntime(node) };
          snapshot = snapshotFamily(node, viewer.currentModelUrl ?? '');
        }
        const bytes = await snapshot;
        // The family's own provenance is asked here (plan-2346); the private snapshot is then local input.
        await requireParametricGeneratorConsent(viewer, node, {
          runtime: snapshotCode!.runtime, code: snapshotCode!.text, documentOpenId, allowConsentDialog: true, signal,
        });
        const baked = await viewer.placements.modelCache.getOrLoadBaked(key, async () => {
          const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
          const unregister = registerLocalInputUrl(url);
          return { url, revokeUrl: () => { unregister(); URL.revokeObjectURL(url); } };
        }, { parametric: [{ familyNodeId: id, values }] });
        source = { baked, original: node, pivot: false, overlay: true };
      } else {
        const planner = viewer.getPlugin('layout-planner') as unknown as PreviewPlanner | undefined;
        if (!planner?.resolveParametricPreview) throw new Error('No layout preview target is available');
        source = await planner.resolveParametricPreview(node, values);
      }
      let lease;
      try { lease = await createParametricPreviewInstance(viewer, source, current); }
      catch (e) {
        if (asset) retireBakedAsset(viewer.placements.modelCache, source.baked);
        throw e;
      }
      return {
        show: () => lease.show(),
        release() {
          lease.release();
          // Asset-editor snapshots are private to this host. A superseded
          // preview has no future consumer; retire it at its last release.
          if (asset) retireBakedAsset(viewer.placements.modelCache, source.baked);
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      offFrame(); offClear(); offMode(); offAsset();
      // This source belongs exclusively to this asset-editor snapshot. Cache
      // invalidation retires it; the cache/last release performs disposal.
      if (asset && snapshot) viewer.placements.modelCache.invalidate(key);
    },
  };
}

function isUnder(node: Object3D, root: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) if (n === root) return true;
  return false;
}

async function snapshotFamily(node: Object3D, baseUrl: string): Promise<ArrayBuffer> {
  const restore = detachLiveUserData(node);
  let clone: Object3D;
  try { clone = node.clone(true); } finally { restore(); }
  // Preserve decode-only identities inside this private transport, so the
  // existing variant resolver and component references resolve exactly.
  const originals: Object3D[] = []; node.traverse(n => originals.push(n));
  let index = 0;
  clone.traverse(n => {
    const id = identityIdOf(originals[index++]); if (id) setNodeId(n, id);
    const ref = getAssetReference(n);
    if (ref?.path && baseUrl) setAssetReference(n, { ...ref, path: resolveReferenceUrl(baseUrl, ref.path) });
    const uses = n.userData.realvirtual?.ParametricComponent?.Uses;
    if (Array.isArray(uses) && baseUrl) for (const use of uses) {
      if (typeof use.Path === 'string') use.Path = resolveReferenceUrl(baseUrl, use.Path);
    }
  });
  pruneRuntimeHelpers(clone);
  clone.position.set(0, 0, 0); clone.quaternion.identity(); clone.scale.set(1, 1, 1);
  clone.matrixAutoUpdate = true; clone.updateMatrix();
  const wrapper = new Group(); wrapper.add(clone);
  // The wrapper keeps the family as a node rather than glTF scene extras.
  const bytes = await objectToGlb(wrapper);
  carryByteOrigin(bytes, parametricFamilyByteOrigin(node));
  return bytes;
}
