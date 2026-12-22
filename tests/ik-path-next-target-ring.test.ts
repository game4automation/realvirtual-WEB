// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.4 (F2): an IKPath that runs shows its next target as the solid amber ring
 * (gate `path.visual`). Real viewer, real visualizer, real RobotTools; the run state is the
 * RVIKPath's own `PathIsActive` / `CurrentTarget`, which the runtime writes on start, on
 * every target change and on stop. While the path runs the ring belongs to the next target
 * and a selected point keeps only its dot; when it stops the selected point gets the ring
 * back (plan-2562). One ring per path, never two.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import type { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { frame, ikPathOf, pathVisualOf, pathVisualWorld, visualOf, type PathWorld } from './helpers/path-visual-world';
import { POSE_RING_SEGMENTS } from '../src/core/engine/rv-pose-triad';
import { PATH_RING_COLOR } from '../src/core/engine/rv-path-colors';
import { ikEditStore, type IKEditActive, type IKEditController } from '../src/core/hmi/ik-edit-store';

const worlds: PathWorld[] = [];
afterEach(() => { ikEditStore.clear(); worlds.splice(0).forEach(w => w.h.dispose()); vi.unstubAllGlobals(); });

function ringCentre(line: LineSegments2): Vector3 | null {
  const g = line.geometry, start = g.attributes.instanceStart;
  if (g.instanceCount === 0) return null;
  const c = new Vector3();
  for (let i = 0; i < g.instanceCount; i++) c.add(new Vector3().fromBufferAttribute(start as never, i));
  return c.divideScalar(g.instanceCount);
}
const at = (world: PathWorld, i: number) => new Vector3().setFromMatrixPosition(visualOf(world).targetNodes[i].matrixWorld);
function activeEdit(path: string): IKEditActive {
  return { path, name: path, interpolation: 'Linear', speedToTarget: 1, linearSpeed: 500, linearAccel: 100,
    enableBlending: false, blendRadius: 0, waitForSeconds: 0, pickAndPlace: false, reachable: true,
    solutionCount: 0, solutionIndex: -1, poseMm: [0, 0, 0], poseDeg: [0, 0, 0] };
}

describe('IKPath next target ring (plan-2585 9.4)', () => {
  it('ring on CurrentTarget while running, jumps on the target change, gone on stop', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world);
    frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(0);
    expect(visual.line).not.toBeNull();
    // Start: the runtime sets PathIsActive and the first target.
    path.PathIsActive = true; path.CurrentTarget = path.targets[0]; frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(POSE_RING_SEGMENTS);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 0))).toBeLessThan(1e-4);
    const color = visual.ring.line.geometry.attributes.instanceColorStart;
    expect([color.getX(0), color.getY(0), color.getZ(0)].map(c => Math.round(c * 255)))
      .toEqual([PATH_RING_COLOR >> 16 & 255, PATH_RING_COLOR >> 8 & 255, PATH_RING_COLOR & 255]);
    // Target reached: the next one takes the ring.
    path.CurrentTarget = path.targets[1]; frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(POSE_RING_SEGMENTS);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 1))).toBeLessThan(1e-4);
    path.CurrentTarget = path.targets[2]; frame(world);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 2))).toBeLessThan(1e-4);
    // Stop: no ring.
    path.PathIsActive = false; path.CurrentTarget = null; frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(0);
  }, 180_000);

  it('a selected point keeps its dot but no second ring while running; after stop it gets the ring back', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world), view = visualOf(world);
    ikEditStore.setActive(activeEdit(world.viewer.registry!.getPathForNode(view.targetNodes[2])!), {} as IKEditController);
    frame(world);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 2))).toBeLessThan(1e-4);
    path.PathIsActive = true; path.CurrentTarget = path.targets[0]; frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(POSE_RING_SEGMENTS);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 0))).toBeLessThan(1e-4);
    expect(view.markers[2].root.visible).toBe(true);
    path.PathIsActive = false; path.CurrentTarget = null; frame(world);
    expect(visual.ring.line.geometry.instanceCount).toBe(POSE_RING_SEGMENTS);
    expect(ringCentre(visual.ring.line)!.distanceTo(at(world, 2))).toBeLessThan(1e-4);
  }, 180_000);

  it('the ring shows while running even with DrawTargets off; DrawPath off hides only the line', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world), view = visualOf(world);
    path.DrawTargets = false; path.PathIsActive = true; path.CurrentTarget = path.targets[1]; frame(world);
    expect(visual.triads.line.visible).toBe(false);
    expect(view.markers.every(m => !m.root.visible)).toBe(true);
    expect(visual.ring.line.visible).toBe(true);
    expect(visual.line!.visible).toBe(true);
    path.DrawTargets = true; path.DrawPath = false; frame(world);
    expect(visual.line!.visible).toBe(false);
    expect(visual.triads.line.visible).toBe(true);
    expect(view.markers.every(m => m.root.visible)).toBe(true);
  }, 180_000);

  it('gate off: no ring follows a running path (today\'s picture)', async () => {
    const world = await pathVisualWorld(2, []); worlds.push(world);
    const path = ikPathOf(world), view = visualOf(world);
    path.PathIsActive = true; path.CurrentTarget = path.targets[0]; frame(world);
    expect(view.line).not.toBeNull();
    expect(world.viewer.scene.children.some(o => (o as LineSegments2).isLineSegments2)).toBe(false);
  }, 180_000);
});
