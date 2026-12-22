// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.5b (F10, gate R1 finding 4): a point of a coupled path is picked where it is
 * DRAWN. Real viewer, visualizer, RobotTools and point markers (gate `path.visual`); the
 * coupled runtime's display frame is the only stand-in (a running WorkObject coupling needs a
 * PLC). A press on the drawn point selects it, a press on the old teach position finds
 * nothing, and no model node moved (bake-picking 8/15: the pick projects the drawn pose,
 * still through the one marker pipeline).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Vector3 } from 'three';
import { frame, ikPathOf, pathVisualWorld, visualOf, type PathWorld } from './helpers/path-visual-world';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import type { CoupledPathPort } from '../src/core/engine/rv-ik-path-workobject';

const worlds: PathWorld[] = [];
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; worlds.splice(0).forEach(w => w.h.dispose()); vi.unstubAllGlobals(); });

function pixelOf(world: PathWorld, p: Vector3): { clientX: number; clientY: number } {
  const canvas = world.viewer.renderer.domElement, rect = canvas.getBoundingClientRect(), ndc = p.clone().project(world.viewer.camera);
  return { clientX: rect.left + (ndc.x + 1) * rect.width / 2, clientY: rect.top + (1 - ndc.y) * rect.height / 2 };
}

describe('coupled IKPath pick (plan-2585 9.5b)', () => {
  it('picks the drawn (moved) point, not the teach position; no model node moves', async () => {
    const world = await pathVisualWorld(0); worlds.push(world);
    const path = ikPathOf(world), view = visualOf(world), node = view.targetNodes[0];
    const teach = new Vector3().setFromMatrixPosition(node.matrixWorld), before = node.matrixWorld.clone();
    const shift = new Matrix4().makeTranslation(0, .5, 0);
    const coupled = robotTools.current!.coupled!, original = coupled.displayFrame;
    (coupled as CoupledPathPort).displayFrame = (p, out) => p === path ? !!out.copy(shift) : original.call(coupled, p, out);
    restore = () => { (coupled as CoupledPathPort).displayFrame = original; };
    const drawn = teach.clone().add(new Vector3(0, .5, 0));
    const camera = world.viewer.camera;
    camera.position.copy(teach.clone().lerp(drawn, .5)).add(new Vector3(0, 0, 3)); camera.lookAt(teach.clone().lerp(drawn, .5));
    frame(world); frame(world);
    const markers = robotTools.current!.pointMarkers;
    expect(markers.pick(pixelOf(world, drawn))).toBe(node);
    expect(markers.pick(pixelOf(world, teach))).toBeNull();
    // A real press on the drawn point selects it through the one marker pipeline.
    const select = vi.spyOn(world.viewer.selectionManager, 'select');
    const at = pixelOf(world, drawn);
    markers.press(new PointerEvent('pointerdown', { ...at, button: 0, pointerId: 7, bubbles: true }), null);
    expect(select).toHaveBeenCalledWith(world.viewer.registry!.getPathForNode(node));
    window.dispatchEvent(new PointerEvent('pointerup', { ...at, button: 0, pointerId: 7 }));
    expect(node.matrixWorld.equals(before)).toBe(true);
  }, 180_000);
});
