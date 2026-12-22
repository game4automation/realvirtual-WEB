// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.8: the open registry of "own program" kinds (rv-robot-own-program.ts).
 * Default provider: an IKPath with Role != Sample, at least one point, effective robot =
 * this robot. A registered provider (the PLC feature's MotionGroups) counts as well; its
 * registration and its unregistration invalidate the cached sample state at once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { onSamplesInvalidated, registerOwnProgramProvider, resetOwnProgramForTests, robotHasOwnProgram,
  sampleStateOf } from '../src/core/engine/rv-robot-own-program';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';

afterEach(() => { resetOwnProgramForTests(); vi.restoreAllMocks(); });

function world() {
  const registry = new NodeRegistry();
  const robot = { node: new Object3D() } as RVRobotIK, other = { node: new Object3D() } as RVRobotIK;
  const target = { node: new Object3D() };
  const sample = { Role: 'Sample', targets: [target], robot, node: new Object3D() } as unknown as RVIKPath;
  registry.register('IKPath', 'Robot/Sample', sample);
  return { registry, robot, other, target, sample };
}

describe('own program providers (plan-2585 9.8)', () => {
  it('default provider: Role != Sample, >= 1 point, same robot', () => {
    const { registry, robot, other, target } = world();
    expect(robotHasOwnProgram(registry, robot)).toBe(false); // the sample itself does not count
    registry.register('IKPath', 'Own/Empty', { Role: 'Program', targets: [], robot, node: new Object3D() });
    expect(robotHasOwnProgram(registry, robot)).toBe(false);
    registry.register('IKPath', 'Other/Path', { Role: 'Program', targets: [target], robot: other, node: new Object3D() });
    expect(robotHasOwnProgram(registry, robot)).toBe(false);
    registry.register('IKPath', 'Own/Path', { Role: 'Program', targets: [target], robot, node: new Object3D() });
    expect(robotHasOwnProgram(registry, robot)).toBe(true);
    expect(robotHasOwnProgram(registry, other)).toBe(true);
  });

  it('a registered provider counts; register and unregister invalidate the cached sample state', () => {
    const { registry, robot, sample } = world();
    const invalidated = vi.fn(); const off = onSamplesInvalidated(invalidated);
    expect(sampleStateOf(registry, sample)).toBe('active');
    const provider = vi.fn((_r: NodeRegistry, r: RVRobotIK) => r === robot);
    const unregister = registerOwnProgramProvider(provider);
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(sampleStateOf(registry, sample)).toBe('inactive');
    expect(sampleStateOf(registry, sample)).toBe('inactive');
    expect(provider).toHaveBeenCalledTimes(1); // cached until the next invalidation
    unregister();
    expect(invalidated).toHaveBeenCalledTimes(2);
    expect(sampleStateOf(registry, sample)).toBe('active');
    unregister(); // idempotent: no second invalidation
    expect(invalidated).toHaveBeenCalledTimes(2);
    off();
  });

  it('a Program path has no sample state', () => {
    const { registry, robot } = world();
    const program = { Role: 'Program', targets: [], robot, node: new Object3D() } as unknown as RVIKPath;
    expect(sampleStateOf(registry, program)).toBeNull();
  });
});
