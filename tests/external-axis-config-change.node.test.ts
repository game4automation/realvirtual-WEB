// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2, second rework: (C) an OWN effective configuration change during a rail run cancels the run by
 * name (the value is really changed, not only announced); point values stay frozen per plan-2552 F1/S1. (D) while the
 * external-axis feature of a robot is still activating, the path start and the authoring solve wait / refuse by name
 * and nothing runs without the rail.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { commandAxisPosition } from '../src/core/engine/rv-axis-contract';
import { DriveDirection } from '../src/core/engine/rv-drive';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { registerExternalAxisLink, resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { clearDeferredComponentHandler, setDeferredComponentHandler, type DeferredComponentHandler } from '../src/core/engine/rv-component-types';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { buildRig, externalAxisRobotRef, RAIL, SIX } from './helpers/external-axis-rig';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); });

const WP = [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }];

describe('own configuration change during a rail run (C)', () => {
  it('lowering the upper rail limit BELOW the target mid-run cancels by name; the rail never passes the new limit', () => {
    const rig = buildRig(SIX(), RAIL, WP);
    rig.path.startPath();
    for (let i = 0; i < 20; i++) rig.tick(0.01);
    const at = rig.rail.currentPosition;
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(1000);
    rig.rail.UpperLimit = 1000; // really changed, below the target 1500 and above the current position
    for (let i = 0; i < 400; i++) rig.tick(0.01);
    const cancelled = rig.events.filter((e) => e.type === 'cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].reason).toMatch(/external-axis-config-changed/);
    expect(rig.path.PathIsActive).toBe(false);
    expect(rig.path.externalAxisMotionActive).toBe(false);
    expect(rig.rail.currentPosition).toBeLessThanOrEqual(1000);
    expect(rig.rail.currentPosition).toBeLessThan(1500);
    expect(getProblems().some((p) => p.code === 'ik-path-external-axis-config-changed')).toBe(true);
  });

  it.each([
    ['rail TargetSpeed', (rig: ReturnType<typeof buildRig>) => { rig.rail.TargetSpeed = 50; }],
    ['rail Acceleration', (rig: ReturnType<typeof buildRig>) => { rig.rail.UseAcceleration = true; rig.rail.Acceleration = 7; }],
    ['a joint TargetSpeed', (rig: ReturnType<typeof buildRig>) => { rig.joints[2].TargetSpeed = 10; }],
    ['a joint upper limit', (rig: ReturnType<typeof buildRig>) => { rig.joints[0].UseLimits = true; rig.joints[0].UpperLimit = 10; }],
    ['rail Direction', (rig: ReturnType<typeof buildRig>) => { rig.rail.Direction = DriveDirection.LinearZ; }],
    ['rail ReverseDirection', (rig: ReturnType<typeof buildRig>) => { rig.rail.ReverseDirection = !rig.rail.ReverseDirection; }],
    ['rail Offset', (rig: ReturnType<typeof buildRig>) => { rig.rail.Offset += 10; }],
    ['a joint Direction', (rig: ReturnType<typeof buildRig>) => { rig.joints[2].Direction = DriveDirection.RotationX; }],
    ['a joint ReverseDirection', (rig: ReturnType<typeof buildRig>) => { rig.joints[2].ReverseDirection = !rig.joints[2].ReverseDirection; }],
    ['a joint Offset', (rig: ReturnType<typeof buildRig>) => { rig.joints[2].Offset += 10; }],
  ])('%s changed mid-run cancels by name (no silent run with the old profile limits)', (_name, change) => {
    const rig = buildRig(SIX(), RAIL, WP);
    rig.path.startPath();
    for (let i = 0; i < 10; i++) rig.tick(0.01);
    const drives = [...rig.joints, rig.rail], held = drives.map(d => d.currentPosition);
    change(rig);
    rig.tick(0.01);
    expect(rig.events.at(-1)?.type).toBe('cancelled');
    expect(rig.events.at(-1)?.reason).toMatch(/external-axis-config-changed/);
    expect(rig.path.PathIsActive).toBe(false);
    expect(rig.path.externalAxisMotionActive).toBe(false);
    expect(drives.map(d => d.currentPosition)).toEqual(held);
    expect(drives.some(d => d.positionOverwrite)).toBe(false);
  });

  it.each(['robot', 'axis', 'rail'] as const)('changing the %s assignment mid-run cancels by name before another sample', assignment => {
    const rig = buildRig(SIX(), RAIL, WP);
    const replacement = buildRig(SIX(), RAIL, WP);
    try {
      rig.path.startPath();
      for (let i = 0; i < 10; i++) rig.tick(0.01);
      expect(rig.path.externalAxisMotionActive).toBe(true);
      const drives = [...rig.joints, rig.rail], held = drives.map(d => d.currentPosition);
      if (assignment === 'robot') {
        // Change the inherited robot through the public rebind hook, as a reparent does.
        replacement.robotNode.add(rig.path.node);
        rig.registry.registerNode('ReplacementRobot', replacement.robotNode);
        rig.registry.register('RobotIK', 'ReplacementRobot', replacement.path.robot!);
        rig.path.reapplyConfig('RobotIK');
      } else if (assignment === 'axis') {
        const refs = rig.robotNode.userData.realvirtual.RobotIK.Axis;
        rig.robotNode.userData.realvirtual.RobotIK.Axis = [refs[1], refs[0], ...refs.slice(2)];
        rig.path.reapplyConfig('RobotIK');
      } else {
        registerExternalAxisLink({ robot: rig.path.robot!, drive: replacement.rail, unusable: null });
      }
      rig.tick(0.01);
      expect(rig.events.filter(e => e.type === 'cancelled')).toEqual([
        expect.objectContaining({ reason: expect.stringMatching(/external-axis-config-changed: robot, joint or rail assignment changed/) }),
      ]);
      expect(rig.path.PathIsActive).toBe(false);
      expect(rig.path.externalAxisMotionActive).toBe(false);
      expect(drives.map(d => d.currentPosition)).toEqual(held);
      expect(drives.some(d => d.positionOverwrite)).toBe(false);
      expect(getProblems().some(p => p.code === 'ik-path-external-axis-config-changed')).toBe(true);
    } finally { rig.path.dispose(); replacement.path.dispose(); }
  });

  it('counter-check: writing the same values, or a field without effect on the run, does not cancel', () => {
    const rig = buildRig(SIX(), RAIL, WP);
    rig.path.startPath();
    for (let i = 0; i < 10; i++) rig.tick(0.01);
    rig.rail.UpperLimit = rig.rail.UpperLimit; // an event-like write without change
    rig.rail.targetPosition = 42; // overwritten runtime destination has no effect on the active profile
    rig.run();
    expect(rig.events.map((e) => e.type)).toEqual(['started', 'target-reached', 'finished']);
    expect(rig.rail.currentPosition).toBeCloseTo(1500, 9);
  });
});

describe('a rail whose feature is still activating (D)', () => {
  function pendingHandler(state: { pending: boolean }): DeferredComponentHandler {
    return { anyDeferred: () => true, isDeferred: () => false, defer: () => undefined,
      isActivating: (type) => state.pending && type === 'ExternalAxis' };
  }

  it('a started path waits (named, nothing moves, no 6R run without the rail) and runs WITH the rail once the link is there', () => {
    const rig = buildRig(SIX(), RAIL, WP, false);
    rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig) };
    const state = { pending: true };
    const handler = pendingHandler(state);
    setDeferredComponentHandler(handler);
    try {
      rig.path.startPath();
      for (let i = 0; i < 300; i++) rig.tick(0.01);
      expect(rig.path.PathIsActive).toBe(false);
      expect(rig.events).toEqual([]);
      expect(rig.joints[0].currentPosition).toBe(0);
      expect(rig.rail.currentPosition).toBe(0);
      expect(getProblems().some((p) => p.code === 'ik-path-external-axis-pending')).toBe(true);
      // the activation finishes: the link is registered, then the activation settles
      registerExternalAxisLink({ robot: rig.path.robot!, drive: rig.rail, unusable: null });
      state.pending = false;
      rig.run(5000);
      expect(rig.events.map((e) => e.type)).toEqual(['started', 'target-reached', 'finished']);
      expect(rig.rail.currentPosition).toBeCloseTo(1500, 9);
      expect(rig.joints[0].currentPosition).toBeCloseTo(90, 9);
      expect(getProblems().some((p) => p.code === 'ik-path-external-axis-pending')).toBe(false);
    } finally { clearDeferredComponentHandler(handler); }
  });

  it('the authoring solve of such a robot is refused by name instead of answering without the rail', () => {
    const rig = buildRig(SIX(), RAIL, WP, false);
    rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig) };
    const state = { pending: true };
    const handler = pendingHandler(state);
    setDeferredComponentHandler(handler);
    try {
      const out = solveRobotToWorldPose(rig.path.robot!, new Object3D().matrixWorld, null);
      expect(out.reachable).toBe(false);
      expect(out.refusal).toMatch(/external axis.*still being activated/i);
    } finally { clearDeferredComponentHandler(handler); }
  });

  it('counter-check: a robot without any activation in flight runs at once (F15)', () => {
    const rig = buildRig(SIX(), RAIL, WP, false);
    rig.path.startPath();
    expect(rig.path.PathIsActive).toBe(true);
  });
});

it('plan-2552 F1/S1: SpeedToTarget edited during PTP stays frozen without abort; next planning uses it (replaces plan-2397 review #2 cancel by name)', () => {
  // plan-2552 F1/S1 replaces the plan-2397 review #2 cancel-by-name decision for point values.
  // Compare every drive sample to the unchanged profile, then replan the SAME edited point from the same start.
  const baseline = buildRig(SIX(), RAIL, WP);
  const rig = buildRig(SIX(), RAIL, WP);
  try {
    baseline.path.startPath(); rig.path.startPath();
    for (let i = 0; i < 10; i++) { baseline.tick(0.01); rig.tick(0.01); }
    expect(rig.path.externalAxisMotionActive).toBe(true);
    const target = rig.path.targets[0], drives = [...rig.joints, rig.rail];
    target.SpeedToTarget = 0.5;
    let ticks = 10;
    for (; ticks < 2000 && !baseline.path.PathIsFinished; ticks++) {
      baseline.tick(0.01); rig.tick(0.01);
      expect(drives.map(d => d.currentPosition)).toEqual([...baseline.joints, baseline.rail].map(d => d.currentPosition));
    }
    expect(baseline.path.PathIsFinished).toBe(true);
    expect(rig.path.PathIsFinished).toBe(true);
    expect(target.SpeedToTarget).toBe(0.5);
    expect(rig.events.map(e => e.type)).toEqual(['started', 'target-reached', 'finished']);
    expect(rig.rail.currentPosition).toBeCloseTo(1500, 9);
    expect(getProblems().some(p => p.code === 'ik-path-external-axis-config-changed')).toBe(false);

    drives.forEach(d => commandAxisPosition(d, 0, true));
    rig.path.startPath();
    const nextTicks = rig.run();
    expect(rig.path.PathIsFinished).toBe(true);
    expect(nextTicks).toBeGreaterThan(ticks * 1.8);
    expect(rig.rail.currentPosition).toBeCloseTo(1500, 9);
    expect(rig.joints[0].currentPosition).toBeCloseTo(90, 9);
    expect(rig.events.map(e => e.type)).toEqual(Array(2).fill(['started', 'target-reached', 'finished']).flat());
  } finally { rig.path.dispose(); baseline.path.dispose(); }
});
