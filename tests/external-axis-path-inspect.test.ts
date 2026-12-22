// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { queryValue } from './helpers/query-value';
import { authoringRailFixture, MOVED } from './helpers/external-axis-authoring-fixture';

let rig: Awaited<ReturnType<typeof authoringRailFixture>> | null = null;
afterEach(() => {
  rig?.boot.h.dispose(); rig = null;
  resetExternalAxisLinks(); resetProblemsForTests();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

it.each(['Fixed', 'Auto'] as const)('inspect and check measure stored angles at the saved rail value (%s)', async mode => {
  rig = await authoringRailFixture(true, mode);
  const e = rig;
  const pathPath = e.registry.getPathForNode(e.path.node)!;
  const secondWorld = e.teach(MOVED, 900);
  expect(e.viewer.createComponentNode({ parentPath: pathPath, name: 'Second',
    position: new Vector3().setFromMatrixPosition(secondWorld).toArray(),
    quaternion: new Quaternion().setFromRotationMatrix(secondWorld).toArray(), scale: [1, 1, 1],
    components: { IKTarget: { AxisPos: MOVED, ExternalAxisMode: mode, ExternalAxisPos: 900 } } }, 'nid-second-target')).toBe(true);
  // Runtime nodes need an explicit op identity before an address can be stored in Path[].
  const secondNode = e.registry.getNode(`${pathPath}/Second`)!;
  expect(e.registry.getAddressForNode(secondNode)).toBe('#nid-second-target');
  expect(e.registry.componentOn(secondNode, 'IKTarget')).toBeTruthy();
  e.path.node.userData.realvirtual.IKPath.Path.push({ type: 'ComponentReference', componentType: 'IKTarget', address: e.registry.getAddressForNode(secondNode)! });
  e.path.rebuildTargets(e.registry);
  expect(e.path.targets).toHaveLength(2);
  // Both the current drive value AND the robot's world matrix disagree with the saved value.
  e.poseRail(1700);
  const world = e.robot.node.matrixWorld.clone();
  expect(world.elements[12]).toBeCloseTo(-1.7);
  const raw = JSON.stringify(e.target.node.userData.realvirtual);
  for (const liveMm of [1700, 2400]) {
    // Deliberately leave matrixWorld stale on the second pass (plan 2.8).
    e.rail.currentPosition = liveMm;
    const inspected = JSON.parse(await queryValue(e.viewer, 'ik.path.inspect', { pathPath }));
    expect(inspected.targets.map((t: { storedAnglesReach: unknown }) => t.storedAnglesReach))
      .toEqual([{ positionErrorMm: 0, orientationErrorDeg: 0 }, { positionErrorMm: 0, orientationErrorDeg: 0 }]);
    const checked = JSON.parse(await queryValue(e.viewer, 'ik.path.check', { pathPath }));
    expect(checked.targets[0]).toMatchObject({ reachable: true, storedDriftMm: expect.any(Number), storedDriftDeg: expect.any(Number) });
    expect(checked.targets[0].storedDriftMm).toBeLessThan(0.001);
    expect(checked.targets[0].storedDriftDeg).toBeLessThan(0.001);
    expect(checked.targets[1].storedDriftMm).toBeLessThan(0.001);
    expect(checked.targets[1].storedDriftDeg).toBeLessThan(0.001);
    expect(checked.issues).toEqual([]);
    expect(e.requests.slice(-2).map(r => [r.mode, r.valueMm])).toEqual([['Fixed', 500], ['Fixed', 900]]);
    expect(e.robot.node.matrixWorld.equals(world)).toBe(true);
    expect(e.rail.currentPosition).toBe(liveMm);
    expect(JSON.stringify(e.target.node.userData.realvirtual)).toBe(raw);
  }
});
