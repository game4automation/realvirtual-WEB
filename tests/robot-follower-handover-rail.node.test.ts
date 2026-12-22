// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c, test list 9.2c (gap item "Schienen-Folger"): a local Drive_FollowPosition on the RAIL of a robot
 * with an external axis (K2: the rail of externalAxisOf is a robot axis) keeps out while an IK path moves the rail and
 * holds the reached rail position afterwards (C3) until its input is written again (K6).
 */
import { afterEach, beforeEach, expect, it } from 'vitest';

import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import type { RVViewer } from '../src/core/rv-viewer';
import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { releaseAllAxes(); resetExternalAxisLinks(); });

it('a rail follower is suspended while the path moves the rail and holds the reached rail position afterwards', () => {
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [10, 0, 0, 0, 0, 0], railMm: 1500 }]);
  // The IK lifecycle port (pathMotion) arrives with the RobotIK feature.
  activateRobotTools({ getPlugin: () => ({}), registry: rig.registry } as unknown as RVViewer);
  const store = rig.context.signalStore;
  store.register('RailSet', 'Signals/RailSet', 100, 'PLCOutputFloat');
  // The follower resolves its drive at its own computed node path.
  rig.registry.register('Drive', NodeRegistry.computeNodePath(rig.railNode), rig.rail);
  const follower = new RVDriveFollowPosition(rig.railNode);
  follower.Position = 'Signals/RailSet';
  follower.init(rig.context);
  try {
    rig.tick(0.01);
    expect(rig.rail.currentPosition).toBe(100);
    rig.path.startPath();
    expect(rig.path.PathIsActive).toBe(true);
    expect(rig.rail.robotMotion?.owners.size).toBe(1);
    for (let i = 0; i < 20; i++) rig.tick(0.01);
    // The path moves the rail; the follower does not snap it back to its stale 100 mm.
    expect(rig.rail.currentPosition).toBeGreaterThan(100);
    rig.run();
    expect(rig.path.PathIsActive).toBe(false);
    const reached = rig.rail.currentPosition;
    expect(reached).toBeCloseTo(1500, 3);
    rig.tick(0.01); rig.tick(0.01);
    expect(rig.rail.currentPosition).toBe(reached);
    expect(follower.handoverHold).toBe(true);
    store.set('RailSet', 100); rig.tick(0.01);
    expect(rig.rail.currentPosition).toBe(100);
  } finally {
    follower.dispose();
  }
});
