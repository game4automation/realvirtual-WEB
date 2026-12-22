// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeAll, describe, expect, it } from 'vitest';
import { Box3, Matrix4, Mesh, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { readMUColliderTemplate } from '../src/core/engine/rv-mu-collider-template';
import { devAssetAvailable } from './fixtures/dev-asset-available';

// The delivered Festo.glb carries the logo at 0.75 x its original size. The GLB is the source
// (2026-11-12); the private build module that scaled it is archived.
const LOGO_SCALE = 0.75;
const URL = '/private-assets/festo/Festo.glb';
const AVAILABLE = await devAssetAvailable(URL);
const TOLERANCE = 1e-6;

// ORIGINAL: Festo-src.glb from commit 7565a89. Mesh POSITION accessor min/max
// transformed by the arm matrix into LogoSource's frame; collider half-axes = size/2.
const ORIGINAL = [
  {
    name: 'LogoArm0',
    min: [-0.010444616480205202, -0.010444616080722072, -0.010444616080722072],
    max: [0.02088923235383258, -0.0016711383326856863, -0.0016711383326856863],
    half: [0.015666923810441068, 0.004386738666923499, 0.004386738666923499],
  },
  {
    name: 'LogoArm1',
    min: [-0.010444616080722072, -0.010444616480205202, -0.010444616080722072],
    max: [-0.0016711383326856863, 0.02088923235383258, -0.0016711383326856863],
    half: [0.004386738666923499, 0.015666923810441068, 0.004386738666923499],
  },
  {
    name: 'LogoArm2',
    min: [-0.010444616080722072, -0.010444616080722072, -0.010444616480205202],
    max: [-0.0016711383326856863, -0.0016711383326856863, 0.02088923235383258],
    half: [0.004386738666923499, 0.004386738666923499, 0.015666923810441068],
  },
];

describe.skipIf(!AVAILABLE)('Festo delivered logo scale', () => {
  let root: Object3D;
  beforeAll(async () => {
    const { scene } = await new GLTFLoader().loadAsync(URL);
    root = scene.getObjectByName('LogoSource')!;
    expect(root, 'LogoSource is present').toBeDefined();
    root.updateWorldMatrix(true, true);
  }, 120_000);

  for (const original of ORIGINAL) {
    it(`${original.name} mesh bounds equal 0.75 x original in the MU frame`, () => {
      const arm = root.children.find(child => child.name === original.name);
      expect(arm, `${original.name} is a child of LogoSource`).toBeDefined();
      const inverse = root.matrixWorld.clone().invert();
      const bounds = new Box3();
      arm!.traverse(node => {
        if (!(node instanceof Mesh)) return;
        node.geometry.computeBoundingBox();
        const matrix = new Matrix4().multiplyMatrices(inverse, node.matrixWorld);
        bounds.union(node.geometry.boundingBox!.clone().applyMatrix4(matrix));
      });
      expect(bounds.isEmpty()).toBe(false);
      for (const [i, axis] of (['x', 'y', 'z'] as const).entries()) {
        expect(Math.abs(bounds.min[axis] - original.min[i] * LOGO_SCALE)).toBeLessThanOrEqual(TOLERANCE);
        expect(Math.abs(bounds.max[axis] - original.max[i] * LOGO_SCALE)).toBeLessThanOrEqual(TOLERANCE);
      }
    });

    it(`${original.name} collider half-axes equal 0.75 x original`, () => {
      // Match traversal order by name rather than fixed source/rebuilt glTF indices.
      const colliderNodes: Object3D[] = [];
      root.traverse(node => {
        const box = node.userData.realvirtual?.BoxCollider;
        if (box && box.isTrigger !== true && box.enabled !== false) colliderNodes.push(node);
      });
      const index = colliderNodes.findIndex(node => node.name === original.name);
      expect(index).toBeGreaterThanOrEqual(0);
      const template = readMUColliderTemplate(root);
      expect(template).toBeDefined();
      const half = template!.shapes[index].halfExtents;
      for (const [i, axis] of (['x', 'y', 'z'] as const).entries()) {
        expect(Math.abs(half[axis] - original.half[i] * LOGO_SCALE)).toBeLessThanOrEqual(TOLERANCE);
      }
    });
  }
});
