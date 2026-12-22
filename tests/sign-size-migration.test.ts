// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 (a), acceptance 11 / R1-2 / R2-11 — the load migration of Unity
 * `Sign.Size` (0.1..1) to the web-only `Sign.SizeMm` (mm), a new pattern:
 *  - `Size 0.4` → `SizeMm 200` on the real Unity export (R2-15); a stored `SizeMm` wins;
 *  - loading never modifies the file (file-untouched);
 *  - a web save (the asset editor's `exportAssetGlb` of the authoring tree) carries `SizeMm`
 *    and never `Size`; reloading that save gives 200 again;
 *  - `sign-size-mismatch` when the node scale of a Unity sign disagrees with its `Size`
 *    by more than 1 mm, and not when it agrees. Never derived from the node scale.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry, Scene, type Object3D } from 'three';
import { disposeComponentsInSubtree, loadGLB, migrateComponentValues, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { unitySignSizeOf } from '../src/core/engine/rv-sign-unity-size';
import { registerSignComponent, RVSign, SIGN_SIZE_MISMATCH_CODE, SIGN_TYPE } from '../src/core/engine/rv-sign';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { loadBakedGLB } from './helpers/load-baked-glb';

const URL = '/library/PalletHandling/PalletScanner.glb';

type GlbJson = { nodes: Array<{ name?: string; extras?: { realvirtual?: Record<string, Record<string, unknown>> } }> };

afterEach(() => { resetProblemsForTests(); });

async function fileBytes(): Promise<ArrayBuffer> {
  const res = await fetch(URL);
  expect(res.ok, `${URL} must be served (real Unity export, plan-2480 R2-15)`).toBe(true);
  return res.arrayBuffer();
}

function signNodes(glb: ArrayBuffer): Array<{ name?: string; sign: Record<string, unknown> }> {
  const json = parseGlbChunks(glb).json as unknown as GlbJson;
  return json.nodes.filter((n) => n.extras?.realvirtual?.Sign).map((n) => ({ name: n.name, sign: n.extras!.realvirtual!.Sign }));
}

function signOf(result: LoadResult, name: string): { node: Object3D; component: RVSign } {
  const node = result.root.getObjectByName(name)!;
  expect(node, name).toBeDefined();
  const component = result.registry.getComponentsAt(result.registry.getPathForNode(node)!)
    ?.find(([type]) => type === SIGN_TYPE)?.[1] as RVSign;
  expect(component, `${name}: Sign component`).toBeInstanceOf(RVSign);
  return { node, component };
}

const mismatches = () => getProblems().filter((p) => p.code === SIGN_SIZE_MISMATCH_CODE);

describe('Sign Size → SizeMm migration on load (plan-2480 R1-2, R2-11)', () => {
  it('the rule: SizeMm wins, else Size × 500, else the default; never the node scale', () => {
    const node = new Group();
    const rv: Record<string, Record<string, unknown>> = {
      Sign: { Size: 0.4 }, Sign_1: { Size: 0.4, SizeMm: 120 }, Sign_2: {}, Drive: { Size: 0.4 },
    };
    node.scale.setScalar(3);
    migrateComponentValues(rv, node);
    expect(rv.Sign).toEqual({ SizeMm: 200 });
    expect(rv.Sign_1).toEqual({ SizeMm: 120 });
    expect(rv.Sign_2).toEqual({});
    expect(rv.Drive).toEqual({ Size: 0.4 });
    expect(unitySignSizeOf(node)).toBe(0.4);
    const floaty = { Sign: { Size: 0.35 } as Record<string, unknown> };
    migrateComponentValues(floaty);
    expect(floaty.Sign.SizeMm).toBe(175);
  });

  it('PalletScanner.glb: Size 0.4 → SizeMm 200, the file untouched, a web save has SizeMm and no Size, reload 200', async () => {
    registerSignComponent();
    const bytes = await fileBytes();
    const pristine = new Uint8Array(bytes.slice(0));

    // Runtime load (baked, as production).
    const runtime = await loadBakedGLB('PalletScanner.glb', new Scene(), { data: bytes, loadKinematicsSidecar: false });
    try {
      const { node, component } = signOf(runtime, 'Sign');
      expect(component.SizeMm).toBe(200);
      const extras = (node.userData.realvirtual as Record<string, Record<string, unknown>>).Sign;
      expect(extras.SizeMm).toBe(200);
      expect(extras).not.toHaveProperty('Size');
      // The file is consistent (scale 0.2 ↔ Size 0.4): no mismatch problem.
      expect(mismatches()).toEqual([]);
    } finally {
      disposeComponentsInSubtree(runtime.registry, runtime.root);
    }
    // file-untouched: the bytes handed to the loader are the bytes of the file, Size included.
    expect(new Uint8Array(bytes)).toEqual(pristine);
    expect(signNodes(bytes).find((n) => n.name === 'Sign')!.sign.Size).toBe(0.4);
    expect(signNodes(bytes).every((n) => !('SizeMm' in n.sign))).toBe(true);

    // The asset editor's save: authoring load → exportAssetGlb.
    const authoring = await loadGLB('PalletScanner.glb', new Scene(), {
      data: bytes.slice(0), preserveHierarchy: true, preserveAuthoringHierarchy: true, loadKinematicsSidecar: false,
    });
    let saved: ArrayBuffer;
    try {
      saved = await exportAssetGlb(authoring.root, 'PalletScanner');
    } finally {
      disposeComponentsInSubtree(authoring.registry, authoring.root);
    }
    const savedSigns = signNodes(saved);
    expect(savedSigns).toHaveLength(6);
    for (const { name, sign } of savedSigns) {
      expect(sign, `${name}: a web save never writes Size`).not.toHaveProperty('Size');
      expect(typeof sign.SizeMm, `${name}: SizeMm`).toBe('number');
    }
    expect(savedSigns.find((n) => n.name === 'Sign')!.sign.SizeMm).toBe(200);

    // Reload the web save: still 200, and there is no Unity Size left to compare.
    const reloaded = await loadBakedGLB('PalletScanner-saved.glb', new Scene(), { data: saved, loadKinematicsSidecar: false });
    try {
      const { node, component } = signOf(reloaded, 'Sign');
      expect(component.SizeMm).toBe(200);
      expect(unitySignSizeOf(node)).toBeUndefined();
      expect(mismatches()).toEqual([]);
    } finally {
      disposeComponentsInSubtree(reloaded.registry, reloaded.root);
    }
  });

  it('raises sign-size-mismatch when the node scale disagrees with Size, not when it agrees', async () => {
    registerSignComponent();
    const build = (scale: number): { root: Group; quad: Mesh } => {
      const root = new Group(); root.name = 'Machine';
      const quad = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial());
      quad.name = 'Sign'; quad.scale.setScalar(scale);
      quad.userData.realvirtual = { Sign: { SignIndex: 81, SignName: 'danger-ionizing-radiation', Size: 0.4 } };
      root.add(quad);
      return { root, quad };
    };
    for (const [scale, expected] of [[0.2, 0], [0.2009, 0], [0.3, 1]] as const) {
      resetProblemsForTests();
      const { root, quad } = build(scale);
      const result = await loadBakedGLB(`sign-${scale}.glb`, new Scene(), { data: await objectToGlb(root), loadKinematicsSidecar: false });
      try {
        // The size is migrated from Size, never from the scale.
        expect(signOf(result, 'Sign').component.SizeMm).toBe(200);
        const found = mismatches();
        expect(found, `scale ${scale}`).toHaveLength(expected);
        if (expected) expect(found[0]).toMatchObject({ componentType: SIGN_TYPE, nodePath: result.registry.getPathForNode(signOf(result, 'Sign').node) });
      } finally {
        disposeComponentsInSubtree(result.registry, result.root);
        quad.geometry.dispose(); (quad.material as MeshStandardMaterial).dispose();
      }
      expect(mismatches(), 'disposing the sign retires its problem').toEqual([]);
    }
  });
});
