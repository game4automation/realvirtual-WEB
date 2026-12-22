// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { coupledPathPort } from '../src/core/engine/rv-ik-path-workobject';
import { startRobotPath } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner, claimAxes } from '../src/core/engine/rv-axis-ownership';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { makeSlotId, claimForced } from '../src/core/engine/rv-slot-authority';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);
it.each([false, true])('External leaves a moving rail and its overwrite untouched (live=%s)', live => {
  const h = workobjectRig({ rail: true, points: [20] });
  h.path.CarriageFollowMode = 'External'; h.rail.liveControlled = live;
  robotTools.current!.pathStart = startRobotPath;
  h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.path.PathIsActive).toBe(true);
  expect(h.bool('InSync')).toBe(true);
  for (let k = 0; k < 100; k++) {
    h.rail.currentPosition = k * 0.1; h.rail.applyToNode();
    const overwrite = h.rail.positionOverwrite;
    h.tick();
    expect(h.rail.currentPosition).toBe(k * 0.1);
    expect(h.rail.positionOverwrite).toBe(overwrite);
    expect(h.bool('TrackFault')).toBe(false);
    expect(h.bool('InSync')).toBe(true);
  }
  h.set('SignalHold', true); h.tick();
  const held = h.rail.currentPosition;
  h.path.cancel(); expect(h.rail.currentPosition).toBe(held);
  h.set('SignalHold', false); h.path.startPath(); h.tick();
  expect(h.rail.currentPosition).toBe(held);
});
it('External retains the WorkObject DES refusal', () => {
  const h = workobjectRig({ rail: true }); h.path.CarriageFollowMode = 'External';
  coupledPathPort.step(h.path, 0.01, 'des'); h.path.startPath();
  expect(h.path.PathIsActive).toBe(false);
  expect(h.bool('TrackFault')).toBe(true);
});

it.each(['forced', 'MC'])('starts with a rail already owned by %s', owner => {
  const h = workobjectRig({ rail: true, points: [20] });
  h.path.CarriageFollowMode = 'External';
  if (owner === 'MC') claimAxes([h.rail], { name: 'MC rail driver' });
  else claimForced(makeSlotId('cell', NodeRegistry.computeNodePath(h.rail.node), 'Drive', 'TargetPosition'));
  const overwriteBeforeStart = h.rail.positionOverwrite, ownerBeforeStart = axisOwner(h.rail);
  // plan-2645 Schritt 3, signals 6: External preserves the foreign rail writer.
  const expectRailUnchanged = () => {
    expect(h.rail.positionOverwrite).toBe(overwriteBeforeStart);
    expect(axisOwner(h.rail)).toBe(ownerBeforeStart);
  };
  robotTools.current!.pathStart = startRobotPath;
  h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  expect(h.bool('TrackFault')).toBe(false);
  expectRailUnchanged();
  h.set('SignalHold', true); h.tick();
  expectRailUnchanged();
  h.path.cancel();
  expectRailUnchanged();
});

it.each(['Ratio', 'Off'] as const)('releases a previously owned rail on %s -> External', mode => {
  const h = workobjectRig({ rail: true, points: [20] });
  h.path.CarriageFollowMode = mode;
  h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.rail.positionOverwrite).toBe(true);
  h.path.CarriageFollowMode = 'External'; h.tick();
  expect(h.rail.positionOverwrite).toBe(false);
  const before = h.rail.currentPosition;
  h.rail.TargetSpeed = 100; h.rail.UseAcceleration = false;
  // The released rail is free (no owner, no overwrite, no hold); a jog needs more than one tick to leave standstill.
  h.rail.jogForward = true;
  for (let k = 0; k < 10; k++) {
    h.tick();
    expect(h.rail.positionOverwrite).toBe(false);
    expect(axisOwner(h.rail)).toBe(null);
  }
  expect(h.rail.currentPosition).toBeGreaterThan(before);
});
it('keeps the rail channel for an uncoupled path saved with External', () => {
  const h = workobjectRig({ rail: true, uncoupled: true, points: [20] });
  h.path.CarriageFollowMode = 'External';
  h.path.targets[0].ExternalAxisPos = 50;
  h.path.startPath(); h.until(() => h.path.PathIsFinished);
  expect(h.path.PathIsFinished).toBe(true);
  expect(h.rail.currentPosition).toBeCloseTo(50, 6);
});
