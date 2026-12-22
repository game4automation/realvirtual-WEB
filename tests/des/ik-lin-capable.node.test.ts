// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2384 Phase 4: linCapable is linAvailable without the live-solve budget clause; linAvailable is unchanged.
import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { linAvailable, linCapable } from '../../src/core/engine/rv-ik-path';
import { ikSolverRegistry, type OpwParams } from '../../src/core/engine/rv-ik-solver';

afterEach(() => { ikSolverRegistry.resetLiveSolveClaims(); ikSolverRegistry.register(null); });

describe('linCapable', () => {
  it('equals linAvailable while the budget grants and ignores only the budget', () => {
    const robot = { node: new Object3D(), WristType: 'Spherical', getAxisDrives: () => [],
      getOpwParams: (): OpwParams => ({ a1: 0, a2: 0, b: 0, c1: 1, c2: 1, c3: 1, c4: 0, elbowInUnityX: false, toolOffset: [0, 0, 0] }),
      getJointChain: () => null } as unknown as Parameters<typeof linAvailable>[0];
    expect(linCapable(robot, 6)).toBe(false); expect(linAvailable(robot, 6)).toBe(false);
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [] });
    expect(linCapable(robot, 6)).toBe(true); expect(linAvailable(robot, 6)).toBe(true);
    expect(linCapable(robot, 5)).toBe(false); expect(linAvailable(robot, 5)).toBe(false);
    ikSolverRegistry.claimLiveSolve('another-robot');
    expect(linCapable(robot, 6)).toBe(true); expect(linAvailable(robot, 6)).toBe(false);
  });
});
