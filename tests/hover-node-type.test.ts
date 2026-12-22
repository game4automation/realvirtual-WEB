// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { resolveHoverNodeType, suppressRobotDrive } from '../src/core/engine/rv-hover-node-type';

vi.mock('../src/core/engine/rv-component-registry', () => ({
  getCapabilities: () => ({ pick: 'self' }),
  getPickableTypes: () => ['IKTarget', 'IKPath', 'Sensor', 'Grip', 'Drive', 'RobotIK'],
}));
const external = vi.hoisted(() => ({ drive: null as unknown }));
vi.mock('../src/core/engine/rv-external-axis-link', () => ({
  externalAxisOf: () => external.drive ? { drive: external.drive } : null,
}));

function fixture() {
  const registry = new NodeRegistry();
  const robot = new Object3D(), axis = new Object3D(), link = new Object3D(), gripper = new Object3D();
  robot.add(axis); axis.add(link, gripper);
  const drive = { node: axis }, grip = { node: gripper };
  for (const [path, node] of [['Robot', robot], ['Robot/A2', axis], ['Robot/A2/Link', link], ['Robot/A2/Gripper', gripper]] as const)
    registry.registerNode(path, node);
  registry.register('RobotIK', 'Robot', { node: robot, getAxisDrives: () => [drive] });
  registry.register('Drive', 'Robot/A2', drive);
  registry.register('Drive', 'Robot/A2/Gripper', grip);
  return { registry, robot, axis, link, gripper, drive, grip };
}

describe('robot hover type is limited to inherited axis drives', () => {
  it.each(['IKTarget', 'IKPath', 'Sensor', 'Grip'])('preserves own and inherited %s below a robot', type => {
    const { registry, robot } = fixture();
    const node = new Object3D(), mesh = new Object3D(); robot.add(node); node.add(mesh);
    registry.registerNode('Robot/Part', node);
    registry.register(type, 'Robot/Part', { node });
    expect(resolveHoverNodeType(registry, node)).toBe(type);
    expect(resolveHoverNodeType(registry, mesh)).toBe(type);
    node.userData._rvType = type;
    expect(resolveHoverNodeType(registry, node)).toBe(type);
  });

  it('uses RobotIK for link meshes and Drive for the axis node and gripper', () => {
    const { registry, axis, link, gripper } = fixture();
    expect(resolveHoverNodeType(registry, link)).toBe('RobotIK');
    expect(resolveHoverNodeType(registry, axis)).toBe('Drive');
    expect(resolveHoverNodeType(registry, gripper)).toBe('Drive');
    expect(resolveHoverNodeType(registry, link, true)).toBe('Unknown');
    expect(suppressRobotDrive(registry, link)).toBe(true);
    expect(suppressRobotDrive(registry, axis, [axis])).toBe(false);
    expect(suppressRobotDrive(registry, gripper)).toBe(false);
  });

  it('recognizes a linked external drive below the robot without adding it to getAxisDrives', () => {
    const { registry, robot } = fixture();
    const rail = new Object3D(), mesh = new Object3D(); robot.add(rail); rail.add(mesh);
    const drive = { node: rail };
    registry.registerNode('Robot/Rail', rail); registry.register('Drive', 'Robot/Rail', drive);
    external.drive = drive;
    try {
      expect(resolveHoverNodeType(registry, mesh)).toBe('RobotIK');
      expect(resolveHoverNodeType(registry, rail)).toBe('Drive');
      expect(suppressRobotDrive(registry, rail)).toBe(true);
    } finally { external.drive = null; }
  });
});
