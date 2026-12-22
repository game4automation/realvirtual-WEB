// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Scene } from 'three';
import { prepareAndBake } from '../src/core/engine/rv-prepare-and-bake';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { exportAssetGlb, dropRuntimePlacementStamps } from '../src/core/editor/rv-asset-glb-export';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { bakeIntoGlb } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { resolveStartLayout } from '../src/core/engine/rv-start-layout-source';
import { START_SHARING_VALUES } from './helpers/scene-settings-start-fixture';
import { startComponents } from './helpers/start-layout-coexistence-fixture';
import { filterPlacementSceneSettings } from '../src/core/engine/rv-scene-settings-fields';

const placementsIn = (bytes: ArrayBuffer | Uint8Array) => {
  const nodes = parseGlbChunks(bytes).json.nodes as { extras?: { realvirtual?: Record<string, unknown> } }[];
  return nodes.map(n => n.extras?.realvirtual).filter(rv => rv?.AssetReference);
};

describe('placement start/sharing isolation (plan-2563)', () => {
  it('filters declared start/sharing fields while preserving unknown future Start-prefixed data', () => {
    const rv = { SceneSettings: { StartEnabled: true, ShareLockMode: 'planner', StartFuture: { keep: true }, gridSizeMm: 125 } };
    expect(filterPlacementSceneSettings(rv)).toBe(true);
    expect(rv.SceneSettings).toEqual({ StartFuture: { keep: true }, gridSizeMm: 125 });
    expect(filterPlacementSceneSettings(rv)).toBe(false);
  });

  it('does not carry Start*/ShareLockMode, while other SceneSettings still carry as runtime state', async () => {
    const master = new Group(); master.name = 'Asset';
    master.userData.realvirtual = { SceneSettings: { ...START_SHARING_VALUES, fixedTimeStepHz: 250 } };
    const asset = await prepareAndBake(master, { assetId: 'start-filter', renamedNodes: new Map(), signatureState: 'none',
      uber: null, isWebGPU: false, destructive: false, pickPort: createPickBuildPort({ createWorker: () => null }) });
    const root = new Group(), placement = new Group(); root.add(placement);
    placement.userData.realvirtual = { AssetReference: { assetId: 'asset' } };
    const registry = new BakeRegistry(); const instance = registry.instantiate(asset, placement);
    try {
      expect(placement.userData.realvirtual.SceneSettings).toEqual({ fixedTimeStepHz: 250 });
      expect(resolveStartLayout(root).source).toBe('none');
      expect(dropRuntimePlacementStamps(root)).toBe(1);
      expect(placement.userData.realvirtual).not.toHaveProperty('SceneSettings');
      expect(asset.template.userData.realvirtual.SceneSettings).toEqual({ ...START_SHARING_VALUES, fixedTimeStepHz: 250 });
    } finally { registry.release(instance); asset.retired = true; asset.dispose(); }
  });

  it('filters authored placement policy from both parent save paths and preserves main-root policy', async () => {
    const root = new Scene(); root.name = 'Parent';
    const own = { StartEnabled: true, StartMode: 'hmi', ShareLockMode: 'viewer' };
    root.userData.realvirtual = { SceneSettings: own };
    const placement = new Group(); placement.name = 'Placed';
    placement.userData.realvirtual = { AssetReference: { assetId: 'asset' }, SceneSettings: { ...START_SHARING_VALUES, gridSizeMm: 125 } };
    root.add(placement);
    const raw = await objectToGlb(root);
    const fast = await bakeIntoGlb(raw, materialise([]), { locate: () => null });
    const exported = await exportAssetGlb(root, 'Parent');
    for (const bytes of [fast.glb, exported]) {
      expect(placementsIn(bytes)).toHaveLength(1);
      expect(placementsIn(bytes)[0]?.SceneSettings).toEqual({ gridSizeMm: 125 });
      expect(startComponents(bytes).SceneSettings).toMatchObject(own);
    }
    expect(resolveStartLayout(root)).toEqual({ source: 'sceneSettings', raw: { Enabled: true, Mode: 'hmi' } });
    expect(placement.userData.realvirtual.SceneSettings).toEqual({ ...START_SHARING_VALUES, gridSizeMm: 125 });
  });
});
