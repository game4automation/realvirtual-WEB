// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { Object3D } from 'three';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { getDriveSpeedOverride, isSpeedOverrideNeutral, setDriveSpeedOverride,
  withSpeedOverrideNeutral } from '../../src/core/engine/rv-speed-override';
import { cycleRunnerFixture } from './cycle-runner-fixture';

afterEach(() => setDriveSpeedOverride(1));
// plan-2676 D6: the factor is the loop's time scale (factor 1 while DES is active); no step
// reads it, so the DES neutral scope is a no-op that keeps its API: scope depth and nesting
// across throws, the synchronous-only contract, and the requested factor stays readable.
it('keeps the requested factor readable and preserves nested synchronous neutral scopes across throws', () => {
  setDriveSpeedOverride(2);
  const outside = () => { expect(isSpeedOverrideNeutral()).toBe(false); expect(getDriveSpeedOverride()).toBe(2); };
  const inside = () => { expect(isSpeedOverrideNeutral()).toBe(true); expect(getDriveSpeedOverride()).toBe(2); };
  outside();
  withSpeedOverrideNeutral(() => {
    inside(); withSpeedOverrideNeutral(inside); inside();
    expect(() => withSpeedOverrideNeutral(() => { throw new Error('test'); })).toThrow('test');
    inside();
  }); outside();
  expect(() => withSpeedOverrideNeutral(() => { throw new Error('outer'); })).toThrow('outer'); outside();
});

it('rejects async callbacks and arbitrary thenables and immediately restores the factor', () => {
  setDriveSpeedOverride(2);
  expect(() => withSpeedOverrideNeutral(async () => 1)).toThrow(/synchronous/);
  expect(() => withSpeedOverrideNeutral(() => ({ then() {} }))).toThrow(/synchronous/);
  expect(getDriveSpeedOverride()).toBe(2); expect(isSpeedOverrideNeutral()).toBe(false);
});

it('runs the Continuous CoreSubsystems drive tick nominally at factor 2 (plan-2676: more steps, not faster ones)', () => {
  const drive = new RVDrive(new Object3D()); drive.initDrive(); drive.TargetSpeed = 100; drive.startMove(1000);
  const w = cycleRunnerFixture({ host: { drives: [drive] } });
  const continuous = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }, w.core!);
  setDriveSpeedOverride(2); continuous.earlyTick(0.01); continuous.tick(0.01);
  expect(drive.currentPosition).toBeCloseTo(1, 12);
});
