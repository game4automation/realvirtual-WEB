// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.5c (B9 on a rail, gate R1 finding 5): the reach colour of a coupled point follows
 * the DRAWN pose and the rail value the coupled run would use there, not the teach pose.
 * `CoupledPathPort.displayRail` gives that rail value (Off: the point's own ExternalAxisPos;
 * Ratio: plus the ratio share of the displacement along the rail), and
 * `ExternalAxisHooks.reach` / `reachOfExternalAxis` solve the display pose at that value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Scene, Vector3 } from 'three';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { coupledPathPort, workObjectHomeWorld } from '../src/core/engine/rv-ik-path-workobject';
import { reachOfExternalAxis } from '../src/core/engine/rv-ik-authoring-external';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import * as authoring from '../src/core/engine/rv-ik-authoring';
import { RobotPointTriads } from '../src/core/engine/rv-robot-point-triads';
import type { GizmoHandle } from '../src/core/engine/rv-gizmo-manager';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);

const handle = (): GizmoHandle => {
  const root = new Object3D();
  return { root, setVisible: (v: boolean) => { root.visible = v; }, update: () => {} } as unknown as GizmoHandle;
};
function run(h: ReturnType<typeof workobjectRig>, shiftX: number): Matrix4 {
  const w0 = workObjectHomeWorld(h.path, new Matrix4());
  h.pose(w0); h.path.startPath(); h.until(() => h.bool('InSync'));
  const to = new Matrix4().makeTranslation(shiftX, 0, 0).multiply(w0), m = new Matrix4();
  for (let k = 1; k <= 40; k++) { h.pose(m.makeTranslation(shiftX * k / 40, 0, 0).multiply(w0)); h.tick(); }
  for (let k = 0; k < 10; k++) { h.pose(to); h.tick(); }
  expect(h.path.PathIsActive).toBe(true);
  return to;
}

describe('coupled reach on a rail (plan-2585 9.5c)', () => {
  it('displayRail: undefined when idle, the point\'s own value in Off, plus the ratio share in Ratio', () => {
    const h = workobjectRig({ points: [20, 100], rail: true });
    h.path.targets.forEach((t, i) => { t.ExternalAxisPos = 10 * (i + 1); });
    expect(coupledPathPort.displayRail(h.path, 0, h.path.targets[0].node.matrixWorld)).toBeUndefined();
    run(h, .03);
    const display = new Matrix4();
    expect(coupledPathPort.displayFrame(h.path, display)).toBe(true);
    const shown = display.clone().multiply(h.path.targets[1].node.matrixWorld);
    expect(coupledPathPort.displayRail(h.path, 1, shown)).toBe(20);
    h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = .5;
    const frame = computeExternalAxisFrame(externalAxisOf(h.robot)!)!;
    const axis = new Vector3().fromArray(frame.direction).transformDirection(frame.f0World);
    const delta = new Vector3().setFromMatrixPosition(shown).sub(new Vector3().setFromMatrixPosition(h.path.targets[1].node.matrixWorld))
      .multiplyScalar(1000).dot(axis);
    expect(coupledPathPort.displayRail(h.path, 1, shown)).toBeCloseTo(20 + .5 * delta, 6);
  });

  it('reach follows the display pose and its rail value: teach reachable/display not, and the reverse', () => {
    const h = workobjectRig({ points: [20, 100], rail: true });
    const target = h.path.targets[0], teach = target.node.matrixWorld.clone();
    const display = new Matrix4().makeTranslation(.5, 0, 0).multiply(teach);
    const seen: Array<{ x: number; rail: number | undefined }> = [];
    const limit = { maxX: new Vector3().setFromMatrixPosition(teach).x + .1 };
    vi.mocked(authoring.solveRobotToWorldPose).mockImplementation((_robot, world, _seed, _index, options) => {
      const x = new Vector3().setFromMatrixPosition(world).x;
      seen.push({ x, rail: options?.external?.valueMm });
      const reachable = x <= limit.maxX;
      return { reachable, angles: reachable ? [0, 0, 0, 0, 0, 0] : null, solutions: [], selectedIndex: reachable ? 0 : -1,
        solveFrame: 'chain', tier: 'pro', solver: 'chain', limitRejected: 0, limitRejectedAxes: [], refusal: reachable ? null : 'x',
        refusalCode: null } as never;
    });
    expect(reachOfExternalAxis(h.robot, target)).toBe('reachable');
    expect(reachOfExternalAxis(h.robot, target, display, 123)).toBe('unreachable');
    expect(seen.at(-1)).toEqual({ x: expect.closeTo(new Vector3().setFromMatrixPosition(display).x, 9), rail: 123 });
    limit.maxX = new Vector3().setFromMatrixPosition(display).x + .1;
    const teachOnly = new Matrix4().makeTranslation(1, 0, 0).multiply(display);
    expect(reachOfExternalAxis(h.robot, target, display, 7)).toBe('reachable');
    expect(reachOfExternalAxis(h.robot, target, teachOnly, 7)).toBe('unreachable');
  });

  it('the IK adapter hands the drawn pose and its rail value to the reach check', () => {
    const h = workobjectRig({ points: [20, 100], rail: true });
    h.path.targets.forEach((t, i) => { t.ExternalAxisPos = 10 * (i + 1); });
    run(h, .03);
    const triads = new RobotPointTriads(), key = {}, nodes = h.path.targets.map(t => t.node);
    triads.add(key, new Scene(), nodes, nodes.map(handle), nodes.map(handle), 'robot-paths', true, h.path);
    triads.moved(key);
    for (let i = 0; i < nodes.length; i++) {
      const pose = triads.pose(key, i)!;
      expect(triads.rail(key, i)).toBe(coupledPathPort.displayRail(h.path, i, pose));
      expect(new Vector3().setFromMatrixPosition(pose).x).toBeCloseTo(new Vector3().setFromMatrixPosition(nodes[i].matrixWorld).x + .03, 6);
    }
    triads.remove(key);
  });
});
