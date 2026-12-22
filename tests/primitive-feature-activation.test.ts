// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { definePrimitiveFeature, PRIMITIVE_FEATURE } from '../src/features/primitive.register';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './helpers/load-baked-glb';

describe('Primitive lazy feature (plan-2347 9.19)', () => {
  it('declares the component and future editor commands with a lazy body', () => {
    const definitions: FeatureDefinition[] = [];
    definePrimitiveFeature({ define: (d: FeatureDefinition) => { definitions.push(d); } } as unknown as FeatureLoader);
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({ id: PRIMITIVE_FEATURE, origin: 'core', activation: ['component:Primitive', 'command:editor.createPrimitive', 'command:editor.regeneratePrimitive'] });
    expect(definitions[0].load).toBeTypeOf('function');
  });

  it('activates from GLB extras before bake and component construction', async () => {
    const root = new Group(); root.name = 'Concept';
    const node = new Group(); node.name = 'Block';
    node.userData.realvirtual = { Primitive: { Shape: 'Box', Length: 1000 } };
    const mesh = new Mesh(new BoxGeometry(1, 0.5, 0.5), new MeshStandardMaterial());
    mesh.name = '_Shape'; node.add(mesh); root.add(node);
    const features = new FeatureLoader({} as RVViewer);
    definePrimitiveFeature(features);
    expect(features.isActive(PRIMITIVE_FEATURE)).toBe(false);
    const result = await loadBakedGLB('primitive-prescan.glb', new Scene(), { data: await objectToGlb(root), features, loadKinematicsSidecar: false });
    try {
      expect(features.isActive(PRIMITIVE_FEATURE)).toBe(true);
      const block = result.root.getObjectByName('Block')!;
      expect(block).toBeDefined();
      const components = result.registry.getComponentsAt(result.registry.getPathForNode(block)!);
      // rv-primitive.ts has no import side effect: importing it here registers nothing.
      const { RVPrimitive } = await import('../src/core/engine/rv-primitive');
      expect(components?.find(([type]) => type === 'Primitive')?.[1]).toBeInstanceOf(RVPrimitive);
      expect(result.root.getObjectByName('_Shape')).toBeUndefined();
    } finally {
      disposeComponentsInSubtree(result.registry, result.root);
      mesh.geometry.dispose(); (mesh.material as MeshStandardMaterial).dispose();
    }
  });
});
