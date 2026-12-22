// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.3: guard bake-picking 13/15/18 and plugins 8 for the drawn path (gate `path.visual`).
 * Every object of the PathVisual sits on HIGHLIGHT_OVERLAY_LAYER, cannot be raycast, is no pick
 * source, no aux target and no marker entry, never reaches a GLB export, and a press next to a
 * point but on the line or ring selects nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Raycaster, Vector2, Vector3 } from 'three';
import type { Mesh, Object3D } from 'three';
import { frame, ikPathOf, pathVisualOf, pathVisualWorld, visualOf, type PathWorld } from './helpers/path-visual-world';
import { HIGHLIGHT_OVERLAY_LAYER } from '../src/core/engine/rv-group-registry';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { exportPrunePredicate } from '../src/core/editor/rv-asset-glb-export';
import { drawnRobotPoints, robotTools } from '../src/core/engine/rv-robot-tools-port';

const worlds: PathWorld[] = [];
afterEach(() => { worlds.splice(0).forEach(w => w.h.dispose()); vi.unstubAllGlobals(); });

describe('path visual overlay contract (plan-2585 9.3)', () => {
  it('overlay layer, no raycast, no pick source, never exported, no marker entry', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world), viewer = world.viewer;
    path.PathIsActive = true; path.CurrentTarget = path.targets[1]; frame(world);
    const objects: Object3D[] = [visual.line!, visual.triads.line, visual.ring.line];
    const point = new Vector3().setFromMatrixPosition(visualOf(world).targetNodes[1].matrixWorld);
    viewer.camera.position.copy(point).add(new Vector3(0, 0, 3)); viewer.camera.lookAt(point); frame(world);
    for (const o of objects) {
      expect(o.layers.mask).toBe(1 << HIGHLIGHT_OVERLAY_LAYER);
      expect(isPickableMesh(o as Mesh)).toBe(false);
      expect(exportPrunePredicate(o)).toBe(true);
      expect(o.userData.realvirtual).toBeUndefined();
      const raycaster = new Raycaster(); raycaster.setFromCamera(new Vector2(0, 0), viewer.camera);
      (raycaster as unknown as { camera: unknown }).camera = viewer.camera;
      const hits: unknown[] = []; o.raycast(raycaster, hits as never); expect(hits).toEqual([]);
    }
    const aux = viewer.raycastManager as unknown as { _auxTargets: Object3D[] };
    for (const o of objects) expect(aux._auxTargets).not.toContain(o);
    expect([...drawnRobotPoints.keys()].some(h => objects.includes(h.root))).toBe(false);
    // The one pick backend sees none of them: a ray through the ring centre yields no overlay hit.
    const canvas = viewer.renderer.domElement, rect = canvas.getBoundingClientRect(), ndc = point.clone().project(viewer.camera);
    const hit = viewer.raycastManager!.pickDetailed({ clientX: rect.left + (ndc.x + 1) * rect.width / 2, clientY: rect.top + (1 - ndc.y) * rect.height / 2 });
    expect(hit === null || !objects.includes(hit.mesh)).toBe(true);
    // The marker entries stay the visualizer's dots, one per point.
    expect([...drawnRobotPoints.values()].filter(m => visualOf(world).targetNodes.includes(m.node))).toHaveLength(3);
    expect(robotTools.current).toBeDefined();
  }, 180_000);
});
