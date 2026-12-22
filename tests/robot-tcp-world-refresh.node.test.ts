// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2807 fix 6: why the first LIN sample of tests/robot-named-tcp-switch.browser.test.ts
 * read exactly one profile step (0.2 mm) short, for ANY tool TCP.
 *
 * A placed tool's root is a mover (`_layoutId`), so `freezeStaticMatrices` keeps its subtree
 * dynamic but non-local: every TCP leaf has `matrixAutoUpdate = false`, `matrixWorldAutoUpdate
 * = true`. `RVDrive.update` in overwrite mode only writes the axis node's local transform
 * (`applyToNode`). three r185 `getWorldPosition` → `updateWorldMatrix(true, false)` recomputes a
 * node's world matrix only when `matrixWorldNeedsUpdate || force`, and a parent's change does NOT
 * force the queried leaf — so the leaf reports its PRE-step pose, exactly. The render tick's
 * `scene.updateMatrixWorld()` propagates `force` down and shows the drive's pose. Both TCPs (the
 * default jaws and the named screwdriver) behave identically: the stale read is independent of
 * the TCP choice.
 */
import { describe, expect, it } from 'vitest';
import { Group, Object3D, Scene, Vector3 } from 'three';
import { DriveDirection, RVDrive } from '../src/core/engine/rv-drive';
import { freezeStaticMatrices } from '../src/core/engine/rv-freeze-static';

function rig() {
  const scene = new Scene();
  const robot = new Object3D(); robot.name = 'Robot'; scene.add(robot);
  const axis = new Object3D(); axis.name = 'A6'; axis.position.set(.1, 0, .4);
  axis.userData.realvirtual = { Drive: {} }; robot.add(axis);
  const tool = new Group(); tool.name = 'Greifer-Schrauber'; tool.position.set(.04, .02, .1);
  tool.userData._layoutId = 'socket-occurrence'; axis.add(tool);
  const body = new Group(); body.name = 'Body'; body.position.set(0, 0, .02); tool.add(body);
  const jaws = new Object3D(); jaws.name = 'Snap-ZP-robottcp'; jaws.position.set(.025, -.015, .18); jaws.rotation.z = .25;
  const screw = new Object3D(); screw.name = 'Snap-ZP-robottcp_2'; screw.position.set(.03, -.01, .16); screw.rotation.y = .12;
  body.add(jaws, screw);
  freezeStaticMatrices(scene);
  const drive = new RVDrive(axis);
  drive.Direction = DriveDirection.RotationZ;
  drive.UseAcceleration = false;
  drive.initDrive();
  return { scene, axis, drive, tcps: { jaws, screw } };
}

describe('plan-2807 fix 6: a TCP read right after a drive step is stale until the world update', () => {
  it.each(['jaws', 'screw'] as const)('the %s TCP reports its pre-step pose after drive.update, the drive pose after updateMatrixWorld', which => {
    const { scene, axis, drive, tcps } = rig();
    const tcp = tcps[which];
    // The precondition the browser test meets: the TCP leaf is frozen local, live world.
    expect(tcp.matrixAutoUpdate).toBe(false);
    expect(tcp.matrixWorldAutoUpdate).toBe(true);
    expect(axis.matrixAutoUpdate).toBe(true);
    const before = tcp.getWorldPosition(new Vector3());

    // One LIN-style mid-path write: overwrite mode, then the drive tick.
    drive.positionOverwrite = true;
    drive.currentPosition = 30;
    drive.update(.02);

    // Stale: exactly the pre-step pose, whatever TCP — the 0.2 mm = one full step of the browser test.
    expect(tcp.getWorldPosition(new Vector3()).distanceTo(before)).toBe(0);

    // The render tick's update shows the drive's pose.
    scene.updateMatrixWorld();
    const after = tcp.getWorldPosition(new Vector3());
    const expected = new Vector3().setFromMatrixPosition(
      axis.matrixWorld.clone().multiply(tcp.parent!.parent!.matrix).multiply(tcp.parent!.matrix).multiply(tcp.matrix));
    expect(after.distanceTo(expected)).toBeLessThan(1e-12);
    expect(after.distanceTo(before)).toBeGreaterThan(1e-3);
  });
});
