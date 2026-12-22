// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 review: the rail part of the waypoint tools (rv-mcp-robot-external.ts) as pure helpers on a real
 * rail robot. BLOCKER 2 (commands-mcp rule 6: a recorded `ik.target.add` holds the rail mode and value as VALUES, so a
 * replay after the rail moved stores the same ones) and HIGH 7 (a requested rail choice reaches the solve BEFORE it
 * runs, angles and rail value are stored together). The tool bodies themselves run on the baked Fanuc in the
 * browser suites, which has no rail; this file is where the rail branch of the helpers is exercised.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import {
  freezeRailFields, freezeRailSolve, frozenSolveOpts, isRailFrozen, railEdits, railRequest, railSolveOpts, railStoresField, syncLiveRail,
} from '../src/plugins/mcp-bridge/rv-mcp-robot-external';
import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); });

function railRobot(): ReturnType<typeof buildRig> & { robot: NonNullable<ReturnType<typeof buildRig>['path']['robot']> } {
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 500 }, { axisPos: [10, 0, 0, 0, 0, 0], railMm: 800 }]);
  return { ...rig, robot: rig.path.robot! };
}

describe('a recorded ik.target.add holds the rail choice as values (commands-mcp rule 6, review 2397 #2)', () => {
  it('without a requested rail value the frozen line takes the last waypoint, not the live rail position', () => {
    const rig = railRobot();
    expect(externalAxisOf(rig.robot)).not.toBeNull();
    rig.rail.currentPosition = 123;
    const recorded = freezeRailFields(rig.robot, rig.path.targets[1], undefined)!;
    expect(JSON.parse(recorded)).toEqual({ ExternalAxisMode: 'Fixed', ExternalAxisPos: 800 });
  });

  it('the first waypoint of a path freezes the rail position of the RECORDING; a replay after the rail moved stores the same value', () => {
    const rig = buildRig(SIX(), RAIL, []);
    const robot = rig.path.robot!;
    rig.rail.currentPosition = 123;
    const recorded = freezeRailFields(robot, undefined, undefined)!;
    expect(JSON.parse(recorded)).toEqual({ ExternalAxisMode: 'Fixed', ExternalAxisPos: 123 });
    rig.rail.currentPosition = 2500;                       // the rail moves between recording and replay
    const replayed = freezeRailFields(robot, undefined, recorded)!;   // the replay runs with the recorded args
    expect(replayed).toBe(recorded);
    const opts = railSolveOpts(robot, undefined, railRequest(robot, JSON.parse(replayed)));
    expect(opts).toEqual({ external: { mode: 'Fixed', valueMm: 123 } });
    // and without the freeze the same replay would have solved for the moved rail
    expect(JSON.parse(freezeRailFields(robot, undefined, undefined)!).ExternalAxisPos).toBe(2500);
  });

  it('an Auto mode is kept with its starting value; explicit fields beat the stored ones; other fields pass through', () => {
    const rig = railRobot();
    rig.path.targets[1].ExternalAxisMode = 'Auto';
    const stored = JSON.parse(freezeRailFields(rig.robot, rig.path.targets[1], '{"BlendRadius":40}')!);
    expect(stored).toEqual({ BlendRadius: 40, ExternalAxisMode: 'Auto', ExternalAxisPos: 800 });
    const explicit = JSON.parse(freezeRailFields(rig.robot, rig.path.targets[1], '{"ExternalAxisMode":"Fixed","ExternalAxisPos":950}')!);
    expect(explicit).toEqual({ ExternalAxisMode: 'Fixed', ExternalAxisPos: 950 });
  });

  it('a robot without an external axis is untouched (F15): undefined stays undefined, any text passes through', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }], false);
    const robot = rig.path.robot!;
    expect(externalAxisOf(robot)).toBeNull();
    expect(freezeRailFields(robot, undefined, undefined)).toBeUndefined();
    expect(freezeRailFields(robot, rig.path.targets[0], '{"BlendRadius":1}')).toBe('{"BlendRadius":1}');
    expect(freezeRailFields(robot, undefined, 'not json')).toBe('not json');
    expect(railSolveOpts(robot, rig.path.targets[0], { mode: 'Auto', mm: 5 })).toBeUndefined();
    expect(railRequest(robot, { ExternalAxisPos: 5 })).toEqual({});
    expect(railStoresField(robot, 'ExternalAxisPos')).toBe(false);
    expect(railEdits(robot, 'P', rig.path.targets[0], null, 0)).toEqual([]);
  });
});

describe('a requested rail choice reaches the solve before it runs; angles and rail value are stored together (review 2397 #7)', () => {
  it('the request is merged over the stored choice: a value alone keeps the stored mode, a mode alone keeps the stored value', () => {
    const rig = railRobot();
    const target = rig.path.targets[1];
    target.ExternalAxisMode = 'Auto';
    expect(railSolveOpts(rig.robot, target, railRequest(rig.robot, { ExternalAxisPos: 1000 })))
      .toEqual({ external: { mode: 'Auto', valueMm: 1000 } });
    expect(railSolveOpts(rig.robot, target, railRequest(rig.robot, { ExternalAxisMode: 'Fixed' })))
      .toEqual({ external: { mode: 'Fixed', valueMm: 800 } });
    expect(railSolveOpts(rig.robot, target)).toEqual({ external: { mode: 'Auto', valueMm: 800 } });
    expect(railRequest(rig.robot, { ExternalAxisPos: Number.NaN, ExternalAxisMode: 'Sideways' })).toEqual({});
  });

  it('the stored edits carry the SOLVED rail value and mode in the one batch, and the live target mirrors them', () => {
    const rig = railRobot();
    const target = rig.path.targets[1];
    const edits = railEdits(rig.robot, 'Robot/Path/T1', target, { externalAxisMm: 1111, externalAxisMode: 'Auto' }, 800, true, 'Fixed');
    expect(edits.map(e => [e.fieldName, e.value, e.prev])).toEqual([['ExternalAxisPos', 1111, 800], ['ExternalAxisMode', 'Auto', 'Fixed']]);
    expect(railStoresField(rig.robot, 'ExternalAxisPos')).toBe(true);
    expect(railStoresField(rig.robot, 'ExternalAxisMode')).toBe(true);
    expect(railStoresField(rig.robot, 'BlendRadius')).toBe(false);
    syncLiveRail(rig.robot, target, { externalAxisMm: 1111, externalAxisMode: 'Auto' });
    expect([target.ExternalAxisPos, target.ExternalAxisMode]).toEqual([1111, 'Auto']);
    expect(railEdits(rig.robot, 'Robot/Path/T1', target, null, 800, false)).toEqual([]);
  });
});

// Phase 4 browser regressions replace the deferred cases (real loader / DOM / WebGL):
// external-axis-gizmo.test.ts: gesture + one undo step (9.6b), including the no-axis baseline.
// external-axis-placement.test.ts: inward/outward references, ambiguity and pending materialization (2.8).
// external-axis-target-commands.test.ts: add/set/solve commit route and macro replay through impl.run (9.6c).
// ik-external-axis-commands.test.ts: editor.reparent, implemented in Phase 4a.


it('the resolved macro argument carries the chosen rail, complete joint reference and authoring mode', () => {
  const rig = railRobot();
  const reference = [10, 20, 30, 40, 50, 60];
  const frozen = freezeRailSolve(rig.robot, rig.robot.node.matrixWorld, reference, undefined, 'Fixed', 800)!;
  const line = JSON.parse(JSON.stringify({ railFrozen: frozen }));
  reference.fill(999);
  expect(line).toEqual({ railFrozen: { reference: [10, 20, 30, 40, 50, 60], startMm: 800, mm: 800, mode: 'Fixed' } });
  expect(isRailFrozen(line.railFrozen)).toBe(true);
  rig.rail.currentPosition = 2500;
  rig.joints.forEach(d => { d.currentPosition = 300; });
  expect(frozenSolveOpts(line.railFrozen)).toEqual({ external: { mode: 'Fixed', valueMm: 800, previousMm: 800 } });
});

it('the macro argument of a robot without a rail stays absent', () => {
  const rig = buildRig(SIX(), RAIL, [], false);
  const frozen = freezeRailSolve(rig.path.robot!, rig.robotNode.matrixWorld, [0, 0, 0, 0, 0, 0], undefined, 'Auto', 123);
  const original = { targetPath: 'Robot/Path/T0' };
  expect(JSON.stringify({ ...original, ...(frozen ? { railFrozen: frozen } : {}) })).toBe(JSON.stringify(original));
});

import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { keepFrozenMode, railFieldsFor } from '../src/plugins/mcp-bridge/rv-mcp-robot-external';
it('allowUnreachable stores only frozen start and authoring mode, even without a solver', () => {
  const rig = railRobot();
  const frozen = { reference: [0, 0, 0, 0, 0, 0], startMm: 123, mm: null, mode: 'Auto' as const };
  rig.rail.currentPosition = 2400;
  const result = solveRobotToWorldPose(rig.robot, rig.robot.node.matrixWorld, frozen.reference, undefined, frozenSolveOpts(frozen));
  keepFrozenMode(result, frozen);
  expect(result.reachable).toBe(false);
  expect(railFieldsFor(rig.robot, result, null)).toEqual({ ExternalAxisPos: 123, ExternalAxisMode: 'Auto' });
});
