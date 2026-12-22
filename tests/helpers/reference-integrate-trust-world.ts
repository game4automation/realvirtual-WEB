// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real byte loader and document history; only the transport's origin is injected. */
import { Group, type Object3D } from 'three';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../../src/core/editor/active-asset-store';
import { resetProjectStore } from '../../src/core/project/project-store';
import { clearAllDocumentAliases } from '../../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../../src/core/ops/rv-document-drafts';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import { clearAllBlobs } from '../../src/core/storage/rv-opfs-blobs';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { ModelCache } from '../../src/core/engine/rv-model-cache';
import { gltfLoader } from '../../src/core/engine/rv-glb-parse';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { carryByteOrigin, type ByteOrigin } from '../../src/core/engine/rv-script-trust';
import { setAssetReference, setAssetOverrides } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { identityIdOf } from '../../src/core/engine/rv-decode-identity';
import { registerLibrarySourceProvider, resetLibrarySourceRegistryForTests } from '../../src/core/library/library-source-registry';
import { parseGlbChunks, rebuildGlbWithJson, ensureDefaultSceneExtras } from '../../src/core/persistence/rv-glb-chunks';
import { RV_SIG_PLACEHOLDER } from '../../src/core/persistence/rv-sig-verify';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { installFakeDocumentProject } from './fake-document-project';
import { bootRealLoaderViewer, makeInner, referenceNode, dataUrlOf } from './nested-placement-fixture';
import { expect } from 'vitest';
import { WebComponentPlugin } from '../../src/plugins/web-component-plugin';

export const TRUST_LIBRARY = { providerId: 'library-projects', sourceId: 'trust-library' };
export async function resetIntegrationTrustWorld(): Promise<void> {
  localStorage.clear(); clearAllScenes(); setDraftScope(null); clearAllDocumentAliases(); clearSceneMutationListeners();
  clearSceneSyncNotices(); setOpenDocumentBase(null); resetProjectStore(); resetLibrarySourceRegistryForTests(); clearAllProblems();
  await __clearDraftStoresForTests(); await clearAllBlobs();
}

export function brokenSignature(bytes: ArrayBuffer): ArrayBuffer {
  const chunks = parseGlbChunks(bytes);
  ensureDefaultSceneExtras(chunks.json as Record<string, unknown>).rv_sig = RV_SIG_PLACEHOLDER;
  const out = rebuildGlbWithJson(chunks);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}

export async function integrationTrustWorld(opts: {
  origin?: 'online' | 'local' | 'project'; nestedBroken?: boolean; bothBroken?: boolean; partBroken?: boolean; disabled?: boolean; scripts?: boolean;
  placements?: number; rejectSecond?: boolean;
} = {}) {
  const origin = opts.origin ?? 'project';
  const part = makeInner(); part.name = 'TrustPart'; setNodeId(part, 'part-root');
  if (opts.scripts) {
    const script = new Group(); script.name = 'TrustScript'; setNodeId(script, 'trust-script');
    script.userData.realvirtual.WebComponent = { Active: true, Code: 'function setup(self) { return {}; }' };
    part.add(script);
  }
  if (opts.nestedBroken) {
    const leaf = makeInner(); leaf.name = 'InnerPart'; setNodeId(leaf, 'inner-root');
    part.add(referenceNode('InnerPlacement', 'inner-placement', dataUrlOf(brokenSignature(await objectToGlb(leaf))), true, [4, 0, 0], 'cat:inner-trust'));
  }
  const unsigned = await objectToGlb(part);
  const partBytes = opts.bothBroken || opts.partBroken ? brokenSignature(unsigned) : unsigned;
  const urls: string[] = [];
  const origins = new Map<string, ByteOrigin>();
  const sourceUrl = URL.createObjectURL(new Blob([partBytes])); urls.push(sourceUrl);
  origins.set(sourceUrl, origin === 'online'
    ? { originClass: 'foreign-or-unknown', sourceUrl: 'https://library.test/part.glb', sourceOrigin: 'https://library.test' }
    : { originClass: 'local-input', sourceUrl: null });
  if (origin !== 'project') registerLibrarySourceProvider({
    id: TRUST_LIBRARY.providerId, subscribe: () => () => {}, listSources: () => [{
      id: TRUST_LIBRARY.sourceId, label: 'Trust library', kind: origin === 'online' ? 'url' : 'local',
      location: origin === 'online' ? 'hosted' : 'folder', writable: false, loaded: true,
      listEntries: () => [], getEntry: id => id === 'part' ? { id, name: 'Part', category: 'custom', glbUrl: sourceUrl } : null,
      resolveAsset: async () => ({ url: sourceUrl }),
    }],
  });
  const placement = referenceNode('Placement', 'p', '', true, [2, 0, 0], 'part');
  setAssetReference(placement, { assetId: 'part', ...(origin !== 'project' ? TRUST_LIBRARY : {}), ...(opts.disabled ? { enabled: false } : {}) });
  const root = new Group(); root.name = 'TrustDocument'; root.add(placement);
  if (opts.placements === 2) {
    const second = referenceNode('SecondPlacement', 'q', '', true, [6, 0, 0], 'part');
    setAssetReference(second, { assetId: 'part', ...(origin !== 'project' ? TRUST_LIBRARY : {}) });
    if (opts.rejectSecond) setAssetOverrides(second, { byAddress: { '#nid-slide': { ParametricComponent: { Values: {} } } } });
    root.add(second);
  }
  const normalDocument = await objectToGlb(root);
  const bytes = opts.bothBroken ? brokenSignature(normalDocument) : normalDocument;
  const booted = await bootRealLoaderViewer(); const viewer = booted.h.viewer;
  class OriginCache extends ModelCache {
    protected override async _fetchBytes(url: string): Promise<ArrayBuffer> {
      const bytes = await super._fetchBytes(url);
      const origin = origins.get(url); if (origin) carryByteOrigin(bytes, origin);
      return bytes;
    }
  }
  viewer.placements.setModelCache(new OriginCache(gltfLoader, { uber: () => viewer.placementUberMaterial,
    isWebGPU: () => viewer.isWebGPU, pickPort: () => createPickBuildPort({ createWorker: () => null }),
    ensureComponentTypes: types => viewer.features.ensureForComponentTypes(types) }));
  const planner = new LayoutPlannerPlugin(); viewer.modes.register({ id: 'planner', label: 'Planner' }); viewer.use(planner);
  const entered = await viewer.modes.setModeAsync('planner');
  expect(entered, `trust fixture planner mode=${viewer.modes.activeMode}`).toBe(true);
  const scripts = opts.scripts ? new WebComponentPlugin({ allowScripts: true }) : undefined;
  if (scripts) viewer.use(scripts);
  const project = installFakeDocumentProject({ documents: [
    { id: 'trust-doc', path: 'scenes/Trust.glb', name: 'Trust' },
    { id: 'part', path: 'library/Part.glb', name: 'Part' },
  ] as never, files: { 'scenes/Trust.glb': new Uint8Array(bytes), 'library/Part.glb': new Uint8Array(partBytes) } });
  // The fake backend deliberately implements readDocumentUrl as null. Supply
  // the same project-provider seam the real app installs; a manifest row alone
  // cannot supply an instancer URL in this test backend.
  if (origin === 'project') registerLibrarySourceProvider({
    id: 'project', subscribe: () => () => {}, listSources: () => [{
      id: project.project().id, label: 'Own project', kind: 'project', location: 'browser', writable: true, loaded: true,
      listEntries: () => [], getEntry: id => id === 'part' ? { id, name: 'Part', category: 'custom', glbUrl: sourceUrl } : null,
      resolveAsset: async () => ({ url: sourceUrl }),
    }],
  });
  const store = new SceneStore(viewer); setSceneStore(store);
  await store.openDocument('trust-doc', { updateUrl: false, modeDecidedByCaller: true }); await viewer.whenSceneReady();
  const sw = await store.baseSwitch();
  const find = (id: string): Object3D | undefined => {
    let result: Object3D | undefined;
    viewer.currentModelRoot?.traverse(node => { if (identityIdOf(node) === id) result = node; }); return result;
  };
  const live = find('p'); const instance = live && viewer.placements.instanceOf(live);
  const diagnostic = `trust fixture origin=${origin}, referenceId=p, disabled=${opts.disabled}, label=${live?.name}, progress=${JSON.stringify(viewer.placements.progress)}`;
  if (opts.disabled) expect(instance, diagnostic).toBeNull();
  else expect(instance, diagnostic).toBeTruthy();
  if (scripts) await scripts.whenWired();
  return { viewer, store, sw, find, project, scripts,
    bake: () => (store as unknown as { _bakeCurrent(): Promise<Uint8Array> })._bakeCurrent(),
    async dispose() {
      await sw.bases.settled(); store.dispose(); setSceneStore(null as never); project.restore(); booted.h.dispose();
      urls.forEach(url => URL.revokeObjectURL(url)); resetLibrarySourceRegistryForTests(); clearSceneMutationListeners();
    },
  };
}
