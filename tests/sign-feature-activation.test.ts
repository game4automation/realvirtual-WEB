// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 (a), R2-7 — the minimal `sign` feature: declared with
 * `component:Sign` and (since piece d) `command:editor.placeSign`, activated by a
 * document that carries a Sign before the bake and the component construction, and not
 * loaded by a document without one (plugins 9).
 */

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, PlaneGeometry, Scene } from 'three';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { defineSignFeature, SIGN_FEATURE } from '../src/features/sign.register';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './helpers/load-baked-glb';

describe('Sign lazy feature (plan-2480 R2-7)', () => {
  it('declares the component and the placeSign activation, with a lazy body', () => {
    const definitions: FeatureDefinition[] = [];
    defineSignFeature({ define: (d: FeatureDefinition) => { definitions.push(d); } } as unknown as FeatureLoader);
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({ id: SIGN_FEATURE, origin: 'core', activation: ['component:Sign', 'command:editor.placeSign'] });
    expect(definitions[0].load).toBeTypeOf('function');
  });

  it('activates from GLB extras before bake and component construction', async () => {
    const root = new Group(); root.name = 'Machine';
    const sign = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial());
    sign.name = 'Sign'; sign.scale.setScalar(0.2);
    sign.userData.realvirtual = { Sign: { SignIndex: 78, SignName: 'danger-high-voltage', Size: 0.4 } };
    root.add(sign);
    const features = new FeatureLoader({} as RVViewer);
    defineSignFeature(features);
    expect(features.isActive(SIGN_FEATURE)).toBe(false);
    const result = await loadBakedGLB('sign-prescan.glb', new Scene(), { data: await objectToGlb(root), features, loadKinematicsSidecar: false });
    try {
      expect(features.isActive(SIGN_FEATURE)).toBe(true);
      const node = result.root.getObjectByName('Sign')!;
      expect(node).toBeDefined();
      const components = result.registry.getComponentsAt(result.registry.getPathForNode(node)!);
      const { RVSign } = await import('../src/core/engine/rv-sign');
      expect(components?.find(([type]) => type === 'Sign')?.[1]).toBeInstanceOf(RVSign);
      expect(result.root.getObjectByName('_Shape')).toBeUndefined();
    } finally {
      disposeComponentsInSubtree(result.registry, result.root);
      sign.geometry.dispose(); (sign.material as MeshStandardMaterial).dispose();
    }
  });

  it('a document without a Sign does not load the feature', async () => {
    const root = new Group(); root.name = 'Plain';
    const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); box.name = 'Box';
    root.add(box);
    const features = new FeatureLoader({} as RVViewer);
    defineSignFeature(features);
    const result = await loadBakedGLB('no-sign.glb', new Scene(), { data: await objectToGlb(root), features, loadKinematicsSidecar: false });
    try {
      expect(features.isActive(SIGN_FEATURE)).toBe(false);
    } finally {
      disposeComponentsInSubtree(result.registry, result.root);
      box.geometry.dispose(); (box.material as MeshStandardMaterial).dispose();
    }
  });
});
