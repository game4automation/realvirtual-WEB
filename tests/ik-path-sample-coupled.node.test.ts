// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.7 (gate R1 finding 3): the same start release for a COUPLED sample path
 * (WorkObject bound): with an own program StartPath, SignalStart and a Hold release do not
 * start it, an explicit start does; a self-started coupled sample is displaced when the own
 * program appears. The own program comes from a registered provider (9.8).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { createSamplePort, registerOwnProgramProvider, resetOwnProgramForTests, watchSampleDisplacement } from '../src/core/engine/rv-robot-own-program';
import { coupledPathState } from '../src/core/engine/rv-ik-path-workobject';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';

const cleanups: Array<() => void> = [];
beforeEach(installWorkObjectRig);
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); disposeWorkObjectRigs(); resetOwnProgramForTests(); vi.unstubAllGlobals(); });

function coupledSample(gate = true) {
  vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['path.visual'] : []);
  const h = workobjectRig({ points: [20, 100] });
  robotTools.current = { ...robotTools.current, sample: createSamplePort(() => h.registry) } as RobotTools;
  cleanups.push(watchSampleDisplacement(() => h.registry));
  h.path.Role = 'Sample'; h.path.LoopPath = true;
  const settle = () => new Promise<void>(resolve => queueMicrotask(resolve));
  return { h, settle };
}
const running = (h: ReturnType<typeof workobjectRig>) => coupledPathState(h.path)?.running === true;

describe('coupled sample path (plan-2585 9.7)', () => {
  it('starts by itself without an own program', () => {
    const { h } = coupledSample();
    h.path.StartPath = true; h.until(() => running(h), 50);
    expect(running(h)).toBe(true);
    expect(h.path.autoStarted).toBe(true);
  });

  it('with an own program: StartPath, SignalStart and a Hold release do not start it; an explicit start does', () => {
    const { h } = coupledSample();
    cleanups.push(registerOwnProgramProvider(() => true));
    h.path.StartPath = true; for (let i = 0; i < 20; i++) h.tick();
    expect(running(h)).toBe(false);
    h.path.StartPath = false; h.set('SignalStart', true); for (let i = 0; i < 20; i++) h.tick();
    expect(running(h)).toBe(false);
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); for (let i = 0; i < 20; i++) h.tick();
    expect(running(h)).toBe(false);
    h.set('SignalStart', false); h.tick();
    h.path.startPath(); h.until(() => running(h), 50);
    expect(running(h)).toBe(true);
    expect(h.path.autoStarted).toBe(false);
  });

  it('a self-started coupled sample is displaced when an own program appears', async () => {
    const { h, settle } = coupledSample();
    h.path.StartPath = true; h.until(() => running(h), 50);
    expect(running(h)).toBe(true);
    cleanups.push(registerOwnProgramProvider(() => true)); await settle();
    expect(running(h)).toBe(false);
    expect(h.path.PathIsActive).toBe(false);
  });

  it('without the gate a coupled sample never starts by itself', () => {
    const { h } = coupledSample(false);
    h.path.StartPath = true; for (let i = 0; i < 20; i++) h.tick();
    expect(running(h)).toBe(false);
  });
});
