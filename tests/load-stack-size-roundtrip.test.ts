// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Matrix4, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { applySchema } from '../src/core/engine/rv-component-registry';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { loadStackLayout } from '../src/core/engine/rv-load-stack-layout';
import { disposeLoadStackMesh, LoadStackTemplateView } from '../src/core/engine/rv-load-stack-view';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';

// Pinning tests: both authored and default sizes must behave exactly as before.
describe('LoadStack stored size round trip (plan-2477)', () => {
  it.each([
    { name: 'authored', stored: { x: 400, y: 595, z: 255 }, local: [.4, .255, .595] },
    { name: 'default', stored: { x: 400, y: 300, z: 250 }, local: [.4, .25, .3] },
    { name: 'omitted default', stored: { x: 400, y: 300, z: 250 }, local: [.4, .25, .3] },
  ])('loads, draws and saves the $name size in its original order', async ({ name, stored, local }) => {
    const root = new Group(); root.name = 'Asset';
    const pallet = new Group(); pallet.name = 'Pallet'; root.add(pallet);
    pallet.userData.realvirtual = { LoadStack: name === 'omitted default' ? {} : { CartonSize: stored } };
    // Use the actual GLB save/load boundary before constructing the component.
    const initial = await exportAssetGlb(root);
    const loaded = (await new GLTFLoader().parseAsync(initial, '')).scene;
    const node = loaded.getObjectByName('Pallet')!;
    const extras = node.userData.realvirtual.LoadStack;
    const before = JSON.stringify(extras);
    const config = new RVLoadStack(node);
    applySchema(config as unknown as Record<string, unknown>, RVLoadStack.schema, extras);
    const view = new LoadStackTemplateView(config, node);
    const clone = new Group();
    const mesh = view.createMesh(clone);
    try {
      expect(config.CartonSize).toMatchObject(stored);
      expect(loadStackLayout(config).cartonSize).toEqual([stored.x, stored.y, stored.z]);
      expect(view.geometry).toBeInstanceOf(BoxGeometry);
      const parameters = (view.geometry as BoxGeometry).parameters;
      expect([parameters.width, parameters.height, parameters.depth]).toEqual(local);
      view.update(mesh, { qty: 1 });
      expect(mesh.count).toBe(1); expect(mesh.visible).toBe(true);
      const pose = new Matrix4(); mesh.getMatrixAt(0, pose);
      const centre = new Vector3().setFromMatrixPosition(pose);
      expect(centre.y).toBeCloseTo(.144 + local[1] / 2, 6);
      view.geometry.computeBoundingBox();
      view.geometry.boundingBox!.getSize(new Vector3()).toArray()
        .forEach((extent, axis) => expect(extent).toBeCloseTo(local[axis], 6));
      const json = JSON.parse(JSON.stringify(node.toJSON()));
      expect(JSON.stringify(json.object.userData.realvirtual.LoadStack)).toBe(before);
      const saved = await exportAssetGlb(loaded);
      const doc = parseGlbChunks(saved).json as { nodes: Array<{ name?: string; extras?: { realvirtual?: { LoadStack?: unknown } } }> };
      expect(JSON.stringify(doc.nodes.find(entry => entry.name === 'Pallet')?.extras?.realvirtual?.LoadStack)).toBe(before);
      expect(JSON.stringify(extras)).toBe(before);
      if (name === 'omitted default') expect(extras).not.toHaveProperty('CartonSize');
      else expect(extras.CartonSize).toEqual(stored);
    } finally {
      disposeLoadStackMesh(mesh); view.dispose(); config.dispose();
    }
  });
});
