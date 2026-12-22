// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.5 (B9, F5): a coupled IKPath (WorkObject bound) that runs is drawn in the moving
 * frame. `CoupledPathPort.displayFrame` is the read-only W(t)·W0⁻¹ of the running coupled path,
 * false otherwise; the IK adapter of the path drawing (rv-robot-point-triads.ts) draws every
 * point at displayFrame·P_i, and the marker entries project that drawn pose (F10). Nothing is
 * stored and no model node moves (component-model 10, bake-picking 8).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Matrix4, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { coupledPathPort, workObjectHomeWorld } from '../src/core/engine/rv-ik-path-workobject';
import { RobotPointTriads } from '../src/core/engine/rv-robot-point-triads';
import { drawnRobotPoints } from '../src/core/engine/rv-robot-tools-port';
import type { GizmoHandle } from '../src/core/engine/rv-gizmo-manager';

beforeEach(installWorkObjectRig);
afterEach(() => { drawnRobotPoints.clear(); disposeWorkObjectRigs(); });

type Rig = ReturnType<typeof workobjectRig>;
const closeMatrix = (a: Matrix4, b: Matrix4, tol = 1e-6) => a.elements.forEach((v, i) => expect(Math.abs(v - b.elements[i])).toBeLessThan(tol));
const handle = (): GizmoHandle => {
  const root = new Object3D();
  return { root, setVisible: (v: boolean) => { root.visible = v; }, update: () => {} } as unknown as GizmoHandle;
};

/** Start, then glide the WorkObject from W0 to `to` within the jump limits and hold it there. */
function runTo(h: Rig, w0: Matrix4, to: Matrix4): void {
  h.pose(w0); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  const p0 = new Vector3().setFromMatrixPosition(w0), p1 = new Vector3().setFromMatrixPosition(to), m = new Matrix4();
  const q0 = new Quaternion().setFromRotationMatrix(w0), q1 = new Quaternion().setFromRotationMatrix(to);
  for (let k = 1; k <= 60; k++) {
    const t = k / 60;
    m.makeRotationFromQuaternion(q0.clone().slerp(q1, t)).setPosition(p0.clone().lerp(p1, t));
    h.pose(m); h.tick();
  }
  for (let k = 0; k < 10; k++) { h.pose(to); h.tick(); }
}

describe('coupled IKPath display frame (plan-2585 9.5)', () => {
  it('is W(t)·W0⁻¹ while the coupled run moves, false before and after; points are drawn at displayFrame·P', () => {
    const h = workobjectRig({ points: [20, 100] });
    const w0 = workObjectHomeWorld(h.path, new Matrix4()), out = new Matrix4();
    expect(coupledPathPort.displayFrame(h.path, out)).toBe(false);
    const moved = new Matrix4().makeRotationZ(.3).setPosition(.05, .02, 0).multiply(w0);
    runTo(h, w0, moved);
    expect(h.path.PathIsActive).toBe(true);
    const teach = h.path.targets.map(t => t.node.matrixWorld.clone());
    expect(coupledPathPort.displayFrame(h.path, out)).toBe(true);
    closeMatrix(out, moved.clone().multiply(w0.clone().invert()));
    // The adapter draws every point at displayFrame·P_i, and the marker entries project it.
    const triads = new RobotPointTriads(), scene = new Scene(), key = {};
    const nodes = h.path.targets.map(t => t.node), markers = nodes.map(handle), labels = nodes.map(handle);
    markers.forEach((m, i) => drawnRobotPoints.set(m, { node: nodes[i], path: h.path.node, robot: h.robot.node }));
    triads.add(key, scene, nodes, markers, labels, 'robot-paths', true, h.path);
    triads.moved(key);
    nodes.forEach((node, i) => {
      const expected = moved.clone().multiply(w0.clone().invert()).multiply(teach[i]);
      closeMatrix(triads.pose(key, i)!, expected);
      const at = drawnRobotPoints.get(markers[i])!.at!(new Vector3());
      expect(at.distanceTo(new Vector3().setFromMatrixPosition(expected))).toBeLessThan(1e-6);
      // No model node moved: the teach pose is untouched.
      expect(node.matrixWorld.equals(teach[i])).toBe(true);
    });
    // Stop: back to the teach pose.
    h.path.cancel(); h.tick();
    expect(coupledPathPort.displayFrame(h.path, out)).toBe(false);
    triads.moved(key);
    nodes.forEach((node, i) => closeMatrix(triads.pose(key, i)!, node.matrixWorld));
    triads.remove(key);
  });

  it('an uncoupled path is drawn at its teach pose', () => {
    const h = workobjectRig({ points: [20, 100], uncoupled: true });
    expect(coupledPathPort.displayFrame(h.path, new Matrix4())).toBe(false);
    const triads = new RobotPointTriads(), scene = new Scene(), key = {};
    const nodes = h.path.targets.map(t => t.node);
    triads.add(key, scene, nodes, nodes.map(handle), nodes.map(handle), 'robot-paths', true, h.path);
    triads.moved(key);
    nodes.forEach((node, i) => closeMatrix(triads.pose(key, i)!, node.matrixWorld));
    triads.remove(key);
  });
});
