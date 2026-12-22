// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D } from 'three';
import '../src/core/engine/rv-load-stack';
import { getCapabilities, registerCapabilities } from '../src/core/engine/rv-component-registry';
import { analyzeTemplate } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';

function template(component?: string, onChild = false): Object3D {
  const root = new Object3D(); root.name = 'Pallet';
  root.userData.realvirtual = { MU: {} };
  const mesh = new Mesh(new BoxGeometry(1.2, 0.144, 0.8), new MeshBasicMaterial());
  root.add(mesh);
  if (component) (onChild ? mesh : root).userData.realvirtual = { MU: {}, [component]: {} };
  return root;
}

describe('LoadStack template clone path (plan-2477 R2-2)', () => {
  it.each([
    [undefined, false, true], ['LoadStack', false, false], ['LoadStack_1', false, false], ['LoadStack', true, false],
  ] as const)('analyzes %s (on child: %s) and spawns with instancing=%s', (type, onChild, instanced) => {
    const world = new Object3D();
    const pallet = template(type, onChild); world.add(pallet);
    const node = new Object3D(); node.name = 'Source'; world.add(node);
    world.updateMatrixWorld(true);
    const analysis = analyzeTemplate(pallet);
    expect(analysis !== null).toBe(instanced);
    expect(analysis?.ownsGeometry ?? false).toBe(false);
    const source = new RVSource(node);
    source.muName = pallet.name; source.sourceIsTemplate = false; source.spawnParent = world;
    source.spawnMode = 'Interval'; source.spawnInterval = 0.01;
    let spawned: ReturnType<RVSource['update']> = null;
    try {
      source.setTemplate(pallet);
      spawned = source.update(1, true);
      expect(spawned).toBeTruthy();
      expect(spawned!.isInstanced).toBe(instanced);
      if (!spawned!.isInstanced) {
        expect(spawned!.node).not.toBe(pallet);
        expect(spawned!.node.parent).toBe(world);
      }
    } finally {
      spawned?.dispose(); source.dispose(); source.pool?.dispose();
      const mesh = pallet.children.find(child => (child as Mesh).isMesh) as Mesh;
      mesh.geometry.dispose(); (mesh.material as MeshBasicMaterial).dispose();
    }
  });

  it('uses a component capability, including future component types, without a LoadStack type list', () => {
    expect(getCapabilities('LoadStack').needsOwnNode).toBe(true);
    expect(getCapabilities('MU').needsOwnNode).toBe(false);
    registerCapabilities('OwnNodeTest', { needsOwnNode: true });
    const pallet = template('OwnNodeTest');
    try { expect(analyzeTemplate(pallet)).toBeNull(); }
    finally {
      registerCapabilities('OwnNodeTest', {});
      const mesh = pallet.children[0] as Mesh;
      mesh.geometry.dispose(); (mesh.material as MeshBasicMaterial).dispose();
    }
  });
});
