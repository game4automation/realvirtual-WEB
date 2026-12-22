// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { namedChainFlange } from '../src/core/engine/rv-robot-flange';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVDrive } from '../src/core/engine/rv-drive';
import { measureRobotToolPose } from '../src/core/robot-program/rv-robot-tool-pose';

function node(name: string, parent?: Object3D): Object3D {
  const n = new Object3D(); n.name = name; parent?.add(n); return n;
}

describe('physical flange choice on the resolved last-drive-to-TCP chain', () => {
  it('prefers tool0 over a downstream gripper Flange', () => {
    const last = node('A6'), tool0 = node('tool0', last);
    const gripper = node('Flange', tool0), tcp = node('TCP', gripper);
    expect(namedChainFlange(last, tcp)).toBe(tool0);
  });

  it('falls back to the nearest flange when there is no tool0', () => {
    const last = node('A6'), flange = node('flange', last);
    const gripper = node('Flange', flange), tcp = node('TCP', gripper);
    expect(namedChainFlange(last, tcp)).toBe(flange);
  });

  it('returns null for disconnected or absent chains and warns on the export fallback', () => {
    const root = node('Robot'), last = node('A6', root), tcp = node('TCP', root);
    node('tool0', last); // A sibling outside the resolved TCP chain is ineligible.
    expect(namedChainFlange(last, tcp)).toBeNull();
    expect(namedChainFlange(null, tcp)).toBeNull();
    expect(namedChainFlange(last, null)).toBeNull();
    const robot = new RVRobotIK(root);
    // Keep the production selection and warning path, supplying only its resolved
    // endpoints; this intentionally incomplete chain cannot vouch for a tool pose.
    robot.getAxisDrives = () => [new RVDrive(last)];
    robot.getTcpNode = () => tcp;
    robot.getJointChain = () => null;
    const result = measureRobotToolPose(robot);
    expect(result.pose).toBeUndefined();
    expect(result.warnings.join(' ')).toContain('last-axis drive frame');
    expect(result.warnings.join(' ')).toContain('physical flange orientation is unverified');
  });
});
