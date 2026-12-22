// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExternalPathDriverImpl } from '../src/core/engine/rv-ik-path-external';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import * as externalRegistry from '../src/core/engine/rv-external-axis-registry';
import { claimAxes, releaseAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import type { ExternalProfile } from '../src/core/engine/rv-ik-external-profile';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { buildRig, RAIL, SIX, type Rig } from './helpers/external-axis-rig';

const fixtures: Rig[] = [];
beforeEach(() => { releaseAllAxes(); externalRegistry.resetExternalAxisLinks(); setDriveSpeedOverride(1); });
afterEach(() => {
  for (const h of fixtures.splice(0)) {
    const robot = h.path.robot; h.path.dispose(); robot?.dispose(); [...h.joints, h.rail].forEach(d => d.dispose());
  }
  vi.restoreAllMocks(); releaseAllAxes(); externalRegistry.resetExternalAxisLinks(); setDriveSpeedOverride(1);
});

interface DriverState {
  kind: 'ptp' | 'lin'; active: boolean; continuingRail: boolean; railProgress: number; jointProgress: number;
  profile: ExternalProfile; fallbackJoints: ExternalProfile;
}
function driverOf(h: Rig): DriverState {
  return (h.path as unknown as { _extDriver: DriverState })._extDriver;
}
function until(h: Rig, condition: () => boolean, max = 5000): void {
  for (let k = 0; k < max && !condition(); k++) h.tick(0.01);
  expect(condition()).toBe(true);
}
function fallbackRig(options: { railEnd?: number; linearSpeed?: number; jointSpeed?: number } = {}) {
  vi.spyOn(externalRegistry, 'externalSolveAvailable').mockReturnValue(true);
  vi.spyOn(ikSolverRegistry, 'claimLiveSolve').mockReturnValue(true);
  let inject = false;
  const prototype = ExternalPathDriverImpl.prototype as unknown as { solveStep(...args: unknown[]): number[] | null };
  vi.spyOn(prototype, 'solveStep').mockImplementation(() => [inject ? 120 : 0, 0, 0, 0, 0, 0]);
  const h = buildRig(SIX({ speed: options.jointSpeed ?? 90, accel: 100, useAccel: false }),
    { ...RAIL, speed: 200 },
    [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 },
      { axisPos: [60, 0, 0, 0, 0, 0], railMm: options.railEnd ?? 1000 }]);
  fixtures.push(h);
  h.path.CarriageFollowMode = 'Off';
  const target = h.path.targets[1];
  target.InterpolationToTarget = 'Linear'; target.LinearSpeedToTarget = options.linearSpeed ?? 200;
  target.LinearAcceleration = 0; target.node.position.x = 1; target.node.updateMatrixWorld(true);
  h.path.startPath();
  until(h, () => driverOf(h)?.kind === 'lin' && driverOf(h).profile.checkpoint().u > 0);
  return { h, inject: () => { inject = true; }, allowLin: () => { inject = false; } };
}

it('finishes a fallback without rail travel with the joints, independently of remaining LIN time', () => {
  const ticks = [1, 100].map(linearSpeed => {
    const { h, inject } = fallbackRig({ railEnd: 0, linearSpeed });
    const reached = vi.fn();
    h.path.addRunListener(e => { if (e.type === 'target-reached' && e.index === 1) reached(); });
    inject(); h.tick(0.01);
    expect(h.events.some(e => e.type === 'lin-fallback' && e.reason === 'step-jump')).toBe(true);
    let remaining = 0, jointEnd = -1;
    while (!h.path.PathIsFinished && remaining < 200) {
      h.tick(0.01); remaining++;
      expect(h.rail.currentPosition).toBe(0);
      if (jointEnd < 0 && h.joints[0].currentPosition === 60) jointEnd = remaining;
    }
    expect(h.path.PathIsFinished).toBe(true); expect(reached).toHaveBeenCalledOnce();
    expect(jointEnd).toBeGreaterThan(0);
    expect(remaining - jointEnd).toBeLessThanOrEqual(1);
    return remaining;
  });
  expect(ticks[0]).toBe(ticks[1]);
});

it.each(['lin', 'ptp'] as const)('clears continuation state when ownership resumes into %s without stop()', kind => {
  const { h, inject, allowLin } = fallbackRig();
  inject(); h.tick(0.01); h.tick(0.01);
  const driver = driverOf(h);
  expect(driver.continuingRail).toBe(true);
  expect(driver.railProgress).toBeGreaterThan(0); expect(driver.jointProgress).toBeGreaterThan(0);
  const stop = vi.spyOn(ExternalPathDriverImpl.prototype, 'stop');
  const dispose = vi.spyOn(driver.fallbackJoints, 'dispose');
  const owner = { name: 'manual motion during fallback' };
  claimAxes([...h.joints, h.rail], owner);
  const held = [...h.joints, h.rail].map(d => d.currentPosition);
  for (let k = 0; k < 10; k++) h.tick(0.01);
  expect([...h.joints, h.rail].map(d => d.currentPosition)).toEqual(held);
  allowLin();
  if (kind === 'lin') {
    // The external owner parks at the original LIN start, allowing a real
    // LIN restart instead of the start-jump PTP branch.
    h.joints.forEach(d => { d.currentPosition = 0; d.applyToNode(); });
    h.rail.currentPosition = 0; h.rail.applyToNode();
  }
  const railBeforeRelease = h.rail.currentPosition;
  releaseAxes(owner);
  expect(stop).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalled();
  expect(driver.kind).toBe(kind); expect(driver.continuingRail).toBe(false);
  expect(driver.railProgress).toBe(0); expect(driver.jointProgress).toBe(0);
  h.tick(0.01);
  expect(h.rail.currentPosition).toBeGreaterThan(railBeforeRelease);
  expect(h.rail.currentPosition - railBeforeRelease).toBeLessThanOrEqual(2 + 1e-9);
  until(h, () => h.path.PathIsFinished);
  expect(h.rail.currentPosition).toBe(1000);
  expect(h.joints[0].currentPosition).toBe(kind === 'ptp' ? 60 : 0);
});

it('clears both progress values and disposes the joint continuation on stop', () => {
  const { h, inject } = fallbackRig(); inject(); h.tick(0.01); h.tick(0.01);
  const driver = driverOf(h), dispose = vi.spyOn(driver.fallbackJoints, 'dispose');
  expect(driver.continuingRail).toBe(true);
  h.path.cancel();
  expect(dispose).toHaveBeenCalled(); expect(driver.active).toBe(false);
  expect(driver.continuingRail).toBe(false); expect(driver.railProgress).toBe(0); expect(driver.jointProgress).toBe(0);
});

it('parks the finished rail exactly at railEnd while slower joints finish the segment', () => {
  const { h, inject } = fallbackRig({ jointSpeed: 5 }); inject(); h.tick(0.01);
  let ticks = 0, railEnd = -1, jointEnd = -1;
  while (!h.path.PathIsFinished && ticks < 2000) {
    h.tick(0.01); ticks++;
    if (railEnd < 0 && h.rail.currentPosition === 1000) railEnd = ticks;
    if (railEnd >= 0) {
      expect(h.rail.currentPosition).toBe(1000);
      if (driverOf(h).active) expect(driverOf(h).railProgress).toBe(1);
    }
    if (jointEnd < 0 && h.joints[0].currentPosition === 60) jointEnd = ticks;
    if (h.joints[0].currentPosition < 60) expect(h.path.PathIsFinished).toBe(false);
  }
  expect(h.path.PathIsFinished).toBe(true);
  expect(railEnd).toBeGreaterThan(0); expect(jointEnd).toBeGreaterThan(railEnd + 100);
  expect(ticks - jointEnd).toBeLessThanOrEqual(1);
});

it('falls back on the final LIN sample at u = 1 and waits only for remaining joints', () => {
  const { h, inject } = fallbackRig({ jointSpeed: 1 }); inject();
  // This real profile step consumes all remaining LIN time in one tick.
  h.tick(20);
  const driver = driverOf(h);
  expect(h.events.filter(e => e.type === 'lin-fallback' && e.reason === 'step-jump')).toHaveLength(1);
  expect(driver.continuingRail).toBe(true); expect(driver.railProgress).toBe(1);
  expect(h.rail.currentPosition).toBe(1000);
  expect(h.joints[0].currentPosition).toBeGreaterThan(0); expect(h.joints[0].currentPosition).toBeLessThan(60);
  expect(h.path.PathIsFinished).toBe(false);
  until(h, () => h.path.PathIsFinished);
  expect(h.rail.currentPosition).toBe(1000); expect(h.joints[0].currentPosition).toBe(60);
});

// plan-2676 D5: only the path override scales a step; the global factor (set here on purpose)
// is more fixed steps per frame and never enters the profile. The path overrides below are the
// former combined factors (0.5 x 0.5 = 0.25, 2 x 1.5 = 3), so the expected motion is unchanged.
it('freezes both continuation profiles on Hold and applies the path override (not the global factor) on release', () => {
  const { h, inject } = fallbackRig(); inject(); h.tick(0.01);
  const driver = driverOf(h);
  const before = [...h.joints, h.rail].map(d => d.currentPosition);
  const progress = [driver.railProgress, driver.jointProgress];
  slotCommand(h.path, 'SignalHold', true);
  for (let k = 0; k < 50; k++) h.tick(0.01);
  expect([...h.joints, h.rail].map(d => d.currentPosition)).toEqual(before);
  expect([driver.railProgress, driver.jointProgress]).toEqual(progress);
  setDriveSpeedOverride(0.5); h.path.SpeedOverride = 0.25;
  slotCommand(h.path, 'SignalHold', false); h.tick(0.01);
  expect(h.rail.currentPosition - before[6]).toBeCloseTo(0.5, 10);
  expect(h.joints[0].currentPosition - before[0]).toBeCloseTo(0.225, 10);
  const rail = h.rail.currentPosition, joint = h.joints[0].currentPosition;
  setDriveSpeedOverride(2); h.path.SpeedOverride = 3; h.tick(0.01);
  expect(h.rail.currentPosition - rail).toBeCloseTo(6, 10);
  expect(h.joints[0].currentPosition - joint).toBeCloseTo(2.7, 10);
  until(h, () => h.path.PathIsFinished);
  expect(h.rail.currentPosition).toBe(1000); expect(h.joints[0].currentPosition).toBe(60);
});

it('starts the next loop with a fresh PTP profile after a LIN continuation', () => {
  const { h, inject } = fallbackRig(); h.path.LoopPath = true;
  inject(); h.tick(0.01);
  expect(driverOf(h).continuingRail).toBe(true);
  until(h, () => h.events.filter(e => e.type === 'started').length === 2);
  const driver = driverOf(h);
  expect(driver.kind).toBe('ptp'); expect(driver.continuingRail).toBe(false);
  expect(driver.railProgress).toBe(0); expect(driver.jointProgress).toBe(0);
  expect(h.path.NumTarget).toBe(0);
  const rail = h.rail.currentPosition; h.tick(0.01);
  expect(h.rail.currentPosition).toBeLessThan(rail);
  expect(rail - h.rail.currentPosition).toBeLessThanOrEqual(2 + 1e-9);
  until(h, () => h.events.filter(e => e.type === 'target-reached' && e.index === 0).length === 2);
  expect(h.rail.currentPosition).toBe(0);
});

it.each([false, true])('commits the fallback tick and keeps the original rail profile, SmoothAcceleration=%s', smooth => {
  vi.spyOn(externalRegistry, 'externalSolveAvailable').mockReturnValue(true);
  vi.spyOn(ikSolverRegistry, 'claimLiveSolve').mockReturnValue(true);
  // Keep the real path, driver, profile, authority and drive updates. Only
  // the IK result is forced to cross the rotational step guard in mid-LIN.
  let inject = false;
  const prototype = ExternalPathDriverImpl.prototype as unknown as { solveStep(...args: unknown[]): number[] | null };
  vi.spyOn(prototype, 'solveStep').mockImplementation((...args) => {
    const rail = args[2] as number;
    return [inject && rail > 100 && rail < 400 ? 120 : 0, 0, 0, 0, 0, 0];
  });
  const run = (fallback: boolean, dts: number[]) => {
    inject = fallback;
    const h = buildRig(SIX(), { ...RAIL, speed: 200, accel: 100, useAccel: true, smooth, jerk: 1000 },
      [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }, { axisPos: [60, 0, 0, 0, 0, 0], railMm: 1000 }]);
    h.path.CarriageFollowMode = 'Off'; h.path.targets[1].InterpolationToTarget = 'Linear';
    h.path.startPath();
    const positions = [0], steps: number[] = [];
    let fallbackTick = -1;
    for (let k = 0; k < 5000 && !h.path.PathIsFinished; k++) {
      const dt = dts[k % dts.length]; h.tick(dt); steps.push(dt); positions.push(h.rail.currentPosition);
      if (fallbackTick < 0 && h.events.some(e => e.type === 'lin-fallback' && e.reason === 'step-jump')) fallbackTick = k + 1;
    }
    expect(h.path.PathIsFinished).toBe(true);
    if (fallback) {
      expect(fallbackTick).toBeGreaterThan(0);
      expect(positions[fallbackTick]).toBeGreaterThan(positions[fallbackTick - 1]);
      expect(h.joints[0].currentPosition).toBe(60);
    }
    const result = { positions, steps, fallbackTick };
    const robot = h.path.robot; h.path.dispose(); robot?.dispose(); [...h.joints, h.rail].forEach(d => d.dispose());
    return result;
  };
  for (const dts of [[0.01], [0.01, 0.02, 0.007, 0.015]]) {
    const normal = run(false, dts), fallback = run(true, dts);
    // Original progress is preserved even across dt changes and a requested
    // smooth profile (provider-free Community degradation also stays unchanged).
    expect(fallback.positions).toEqual(normal.positions);
    let previousVelocity = 0;
    for (let k = 1; k < fallback.positions.length; k++) {
      const velocity = (fallback.positions[k] - fallback.positions[k - 1]) / fallback.steps[k - 1];
      if (dts.length === 1 && k > 2)
        expect(Math.abs(velocity - previousVelocity) / dts[0]).toBeLessThanOrEqual(100 * (1 + 1e-9) + 1e-6);
      if (fallback.positions[k] > 100 && fallback.positions[k] < 900) expect(velocity).toBeGreaterThan(0);
      previousVelocity = velocity;
    }
  }
});

it('honours cancellation from the fallback listener before committing its replacement', () => {
  vi.spyOn(externalRegistry, 'externalSolveAvailable').mockReturnValue(true);
  vi.spyOn(ikSolverRegistry, 'claimLiveSolve').mockReturnValue(true);
  const prototype = ExternalPathDriverImpl.prototype as unknown as { solveStep(...args: unknown[]): number[] | null };
  vi.spyOn(prototype, 'solveStep').mockImplementation((...args) =>
    [(args[2] as number) > 100 && (args[2] as number) < 400 ? 120 : 0, 0, 0, 0, 0, 0]);
  const h = buildRig(SIX(), { ...RAIL, speed: 200, accel: 100, useAccel: true },
    [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }, { axisPos: [60, 0, 0, 0, 0, 0], railMm: 1000 }]);
  h.path.targets[1].InterpolationToTarget = 'Linear';
  let cancelledAt: number | null = null;
  h.path.addRunListener(event => {
    if (event.type === 'lin-fallback' && event.reason === 'step-jump') {
      cancelledAt = h.rail.currentPosition; h.path.cancel();
    }
  });
  try {
    h.path.startPath();
    for (let k = 0; k < 1000 && cancelledAt === null; k++) h.tick(0.01);
    expect(cancelledAt).not.toBeNull();
    for (let k = 0; k < 10; k++) h.tick(0.01);
    expect(h.rail.currentPosition).toBe(cancelledAt);
    expect(h.path.PathIsActive).toBe(false);
  } finally {
    const robot = h.path.robot; h.path.dispose(); robot?.dispose(); [...h.joints, h.rail].forEach(d => d.dispose());
  }
});
