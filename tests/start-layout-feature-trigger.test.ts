// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Group, Scene, Mesh, BoxGeometry, MeshStandardMaterial } from 'three';
import { collectComponentTypes, addPatchTypes } from '../src/core/engine/rv-component-types';
import { defineWebStartLayoutFeature } from '../src/features/web-start-layout.register';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { createTestViewer } from './helpers/create-test-viewer';

const rootOf = (settings: Record<string, unknown>) => {
  const root = new Group(); root.userData.realvirtual = { SceneSettings: settings }; return root;
};

describe('main-model start-layout feature trigger (plugins 9, tier-boundary 7)', () => {
  it('retains legacy activation and declares a lazy body', () => {
    const definitions: unknown[] = [];
    defineWebStartLayoutFeature({ define: (d: unknown) => { definitions.push(d); } } as unknown as FeatureLoader);
    expect(definitions).toMatchObject([{ id: 'web-start-layout', activation: ['component:WebStartLayout'], load: expect.any(Function) }]);
  });

  it('activates for true on the main scene root, never grid-only, sharing-only, false or a child', () => {
    defineWebStartLayoutFeature({ define() {} } as unknown as FeatureLoader);
    for (const fields of [{ gridSizeMm: 250 }, { ShareLockMode: 'planner' }, { StartEnabled: false }, { StartEnabled: 'true' }]) {
      expect(collectComponentTypes(rootOf(fields), null, null, { mainModel: true }).has('WebStartLayout')).toBe(false);
    }
    const root = rootOf({ StartEnabled: true });
    expect(collectComponentTypes(root, null, null, { mainModel: true }).has('WebStartLayout')).toBe(true);
    expect(collectComponentTypes(root, null, new Set(['WebStartLayout']), { mainModel: true })).toEqual(new Set(['WebStartLayout']));
    const parent = new Group(); parent.add(root);
    expect(collectComponentTypes(parent, null, null, { mainModel: true }).has('WebStartLayout')).toBe(false);
    expect(collectComponentTypes(root, null, null, { mainModel: false }).has('WebStartLayout')).toBe(false);
    expect(addPatchTypes(new Set(), { wrapper: { SceneSettings: { StartEnabled: true } } }).has('WebStartLayout')).toBe(false);
    root.userData.realvirtual = { WebStartLayout: {} };
    expect(collectComponentTypes(root).has('WebStartLayout')).toBe(true);
  });
});

function featureProbe() {
  defineWebStartLayoutFeature({ define() {} } as unknown as FeatureLoader);
  const features = new FeatureLoader({} as RVViewer);
  const load = vi.fn(async () => ({ activate() {} }));
  features.define({ id: 'web-start-layout', label: 'Start', origin: 'core', activation: ['component:WebStartLayout'], load });
  return { features, load };
}

it('the real main-model prescan awaits StartEnabled activation before bake', async () => {
  const source = new Scene(); source.name = 'Main';
  source.userData.realvirtual = { SceneSettings: { StartEnabled: true } };
  source.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
  const { features, load } = featureProbe();
  const registry = new BakeRegistry();
  const loaded = await loadBakedGLB('start-trigger.glb', new Scene(), { data: await objectToGlb(source),
    features, bakeRegistry: registry, loadKinematicsSidecar: false });
  try { expect(load).toHaveBeenCalledTimes(1); expect(features.isActive('web-start-layout')).toBe(true); }
  finally { registry.releaseAll(); loaded.bakedAsset!.retired = true; loaded.bakedAsset!.dispose(); }
});

it('the real placement ModelCache excludes both asset-root and wrapper StartEnabled triggers', async () => {
  const wrapper = new Group(); wrapper.name = 'Scene';
  wrapper.userData.realvirtual = { SceneSettings: { StartEnabled: true } };
  const asset = rootOf({ StartEnabled: true }); asset.name = 'Asset';
  asset.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())); wrapper.add(asset);
  const { features, load } = featureProbe();
  const registry = new BakeRegistry();
  const instancer = new PlacementInstancer({ bakeRegistry: () => registry,
    loader: { loadAsync: async () => ({ scene: wrapper }) } as unknown as GLTFLoader,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
    ensureComponentTypes: types => features.ensureForComponentTypes(types) });
  try {
    await instancer.resolveBaked({ catalogId: 'cat:start-placement', glbUrl: 'blob:start-placement' });
    expect(load).not.toHaveBeenCalled(); expect(features.isActive('web-start-layout')).toBe(false);
  } finally { registry.releaseAll(); instancer.dispose(); }
});

it('a recovered main-root op tail activates the start feature even when base bytes contain no start block', async () => {
  const source = new Scene(); source.name = 'Recovered';
  source.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
  const handle = await createTestViewer('webgl');
  try {
    expect(handle.viewer.features.isActive('web-start-layout')).toBe(false);
    await handle.viewer.loadModel('recovered-start.glb', { data: await objectToGlb(source), selfContained: true,
      rootComponents: { SceneSettings: { StartEnabled: true, StartMode: 'keep' } } });
    expect(handle.viewer.features.isActive('web-start-layout')).toBe(true);
    expect(handle.viewer.currentModelRoot!.userData.realvirtual.SceneSettings).toMatchObject({ StartEnabled: true, StartMode: 'keep' });
  } finally { handle.dispose(); }
});

it('recovered WebStartLayout field edits activate its feature before replay', async () => {
  const source = new Scene(); source.name = 'RecoveredLegacy';
  source.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
  const handle = await createTestViewer('webgl');
  try {
    expect(handle.viewer.features.isActive('web-start-layout')).toBe(false);
    await handle.viewer.loadModel('recovered-legacy.glb', { data: await objectToGlb(source), selfContained: true,
      rootComponents: { WebStartLayout: { Enabled: false, Mode: 'hmi' } } });
    expect(handle.viewer.features.isActive('web-start-layout')).toBe(true);
    expect(handle.viewer.currentModelRoot!.userData.realvirtual.WebStartLayout).toEqual({ Enabled: false, Mode: 'hmi' });
  } finally { handle.dispose(); }
});
