// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 (a), acceptance 4 / R2-15 — a real Unity export with signs
 * (`public/library/PalletHandling/PalletScanner.glb`, six `Sign` nodes) loads with six
 * `Sign` components, unchanged geometry, and a click on a sign selects the Sign node
 * through the one pick backend (bake-picking 15). The whole quad is selectable; nothing
 * here claims a ray passes through a cut-out texel (R2-13).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Mesh, PerspectiveCamera, Scene, Vector3, type BufferGeometry, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { RVSign, registerSignComponent, SIGN_TYPE } from '../src/core/engine/rv-sign';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { loadBakedGLB } from './helpers/load-baked-glb';

const URL = '/library/PalletHandling/PalletScanner.glb';

afterEach(() => { resetProblemsForTests(); });

async function fileBytes(): Promise<ArrayBuffer> {
  const res = await fetch(URL);
  expect(res.ok, `${URL} must be served (real Unity export, plan-2480 R2-15)`).toBe(true);
  return res.arrayBuffer();
}

function triangles(geometry: BufferGeometry): number {
  return (geometry.index ? geometry.index.count : geometry.getAttribute('position').count) / 3;
}

/** Drawn triangles of a tree: every visible-or-not mesh, instanced meshes counted per instance. */
function triangleCount(root: Object3D): number {
  let n = 0;
  root.traverse((o) => {
    const mesh = o as Mesh & { isInstancedMesh?: boolean; count?: number };
    if (!mesh.isMesh) return;
    n += triangles(mesh.geometry) * (mesh.isInstancedMesh ? mesh.count ?? 1 : 1);
  });
  return n;
}

describe('Unity export with signs — PalletScanner.glb (plan-2480 acceptance 4)', () => {
  it('six Sign components, the names of the file, unchanged geometry, and a click selects the sign', async () => {
    registerSignComponent();
    const bytes = await fileBytes();
    const raw = (await new GLTFLoader().parseAsync(bytes.slice(0), '')).scene;
    raw.updateMatrixWorld(true);
    const rawSigns: Mesh[] = [];
    raw.traverse((o) => { if ((o.userData?.realvirtual as Record<string, unknown> | undefined)?.Sign) rawSigns.push(o as Mesh); });
    expect(rawSigns).toHaveLength(6);
    expect(rawSigns.every((s) => s.isMesh), 'Unity form: the quad mesh sits on the sign node itself').toBe(true);

    const bakeRegistry = new BakeRegistry();
    const scene = new Scene();
    const result = await loadBakedGLB('PalletScanner.glb', scene, { data: bytes.slice(0), bakeRegistry, loadKinematicsSidecar: false });
    try {
      // Six Sign components with the names of the file.
      const signs: Array<[string, RVSign]> = [];
      result.registry.forEachNode((path, node) => {
        const entry = result.registry.getComponentsAt(path)?.find(([type]) => type === SIGN_TYPE);
        if (entry && node) signs.push([path, entry[1] as RVSign]);
      });
      expect(signs).toHaveLength(6);
      expect(signs.every(([, c]) => c instanceof RVSign)).toBe(true);
      expect(new Set(signs.map(([, c]) => c.SignName))).toEqual(new Set([
        'danger-ionizing-radiation', 'danger-high-voltage', 'ear-eye-and-head-protection-must-be-worn', 'no-windsurfing',
      ]));

      // Geometry unchanged: the bake neither adds nor drops a triangle, and no _Shape appears.
      expect(triangleCount(result.root)).toBe(triangleCount(raw));
      let shapes = 0;
      result.root.traverse((o) => { if (o.name === '_Shape') shapes++; });
      expect(shapes).toBe(0);

      // A click on the first sign (from its front, along the quad normal) selects the Sign node.
      scene.updateMatrixWorld(true);
      const rawSign = rawSigns.find((s) => s.name === 'Sign')!;
      const signNode = result.root.getObjectByName('Sign')!;
      expect(signNode).toBeDefined();
      rawSign.geometry.computeBoundingBox();
      const centre = rawSign.geometry.boundingBox!.getCenter(new Vector3()).applyMatrix4(signNode.matrixWorld);
      const n = new Vector3().fromBufferAttribute(rawSign.geometry.getAttribute('normal'), 0)
        .transformDirection(signNode.matrixWorld);
      const manager = new RaycastManager(
        { domElement: document.createElement('canvas') }, () => new PerspectiveCamera(), scene, result.registry,
        { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
        { emit() {} },
      );
      manager.addBackend(new PickBackend(bakeRegistry));
      manager.enableHoverType(SIGN_TYPE, true);
      const hit = manager.raycastRay(centre.clone().addScaledVector(n, 0.02), n.clone().negate());
      expect(hit?.path).toBe(NodeRegistry.computeNodePath(signNode));
      manager.dispose();
    } finally {
      disposeComponentsInSubtree(result.registry, result.root);
    }
  });
});
