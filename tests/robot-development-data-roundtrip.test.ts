// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import { NodeIO } from '@gltf-transform/core';
import { identified, robotBytes, robotTree } from './helpers/robot-placement-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { disposeModelSubtree } from '../src/core/engine/rv-dispose-subtree';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { robotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';

afterEach(() => vi.unstubAllGlobals());

it('loads and exports stored robotics and root settings data with every development gate closed', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const tree = robotTree(true);
  tree.userData.realvirtual.RobotIK.ToolSocket = { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' };
  tree.getObjectByName('A6')!.add(identified('ToolMount', 'socket', { AssetSocket: {} }));
  tree.userData.realvirtual.SceneSettings = { fixedTimeStepHz: 90, physicsEnabled: false, gridSizeMm: 250 };
  tree.userData.realvirtual.WebStartLayout = { Enabled: true, SpeedFactor: 2 };
  tree.getObjectByName('Target')!.userData.realvirtual.IKTarget = {
    AxisPos: [10, -20, 30, 40, -50, 60], ExternalAxisPos: 125, ExternalAxisMode: 'Fixed',
  };
  const expected = [tree, tree.getObjectByName('Target')!].map(node => structuredClone(node.userData.realvirtual));
  const bakes = new BakeRegistry();
  const loaded = await loadBakedGLB('development-data.glb', new Scene(), { data: await robotBytes(tree), bakeRegistry: bakes });
  try {
    expect(robotToolTcpProvider()).toBeNull();
    expect(loaded.root.userData.realvirtual).toMatchObject(expected[0]);
    expect(loaded.root.getObjectByName('Target')!.userData.realvirtual).toMatchObject(expected[1]);
    const exported = await new NodeIO().readBinary(new Uint8Array(await objectToGlb(loaded.root)));
    const extras = [...exported.getRoot().listScenes(), ...exported.getRoot().listNodes()]
      .map(item => item.getExtras().realvirtual);
    for (const stored of expected) expect(extras.some(value => value && Object.entries(stored)
      .every(([key, data]) => JSON.stringify((value as Record<string, unknown>)[key]) === JSON.stringify(data)))).toBe(true);
  } finally { bakes.releaseAll(); disposeModelSubtree(loaded.root); }
});
