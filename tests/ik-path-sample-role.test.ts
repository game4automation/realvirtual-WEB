// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.7 (F6): `IKPath.Role = Sample` on the real library CRX (baked load, real runtime).
 *
 * A sample path starts by itself (StartPath, SignalStart) only with the gate `path.visual` and
 * only while its robot has no program of its own. An own IKPath with at least one point makes
 * it inactive: no self start, a SignalStart edge is consumed (not latched), a self-started run
 * (also after its loop restarts and while it waits for the rail) is displaced, an explicit
 * start (`startPath()` = ik.path.run, LogicStep, StartNextPath) still runs and is not
 * displaced. An empty own path does not count. Removing the own program makes it active again.
 * Without the gate a sample never starts by itself (the shipped library CRX). The state is
 * derived and shown in the live state (`SampleState`); the session switch overrides it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { robotRunHarness } from './helpers/robot-run-harness';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { autoStartAllowed, type RVIKPath } from '../src/core/engine/rv-ik-path';
import { createSamplePort, resetOwnProgramForTests, watchSampleDisplacement } from '../src/core/engine/rv-robot-own-program';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';

let h: Awaited<ReturnType<typeof robotRunHarness>> | null = null;
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn());
  h?.dispose(); h = null; resetOwnProgramForTests(); vi.unstubAllGlobals();
});

async function sampleWorld(gate = true) {
  vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['path.visual'] : []);
  h = await robotRunHarness();
  const registry = h.result.registry, previous = robotTools.current;
  // The run harness has no robot tools feature: the path start/reset hooks are inert, the sample port is real.
  robotTools.current = { pathStart: () => undefined, pathReset: () => {}, ...previous,
    sample: createSamplePort(() => registry) } as RobotTools;
  const unwatch = watchSampleDisplacement(() => registry);
  cleanups.push(() => { unwatch(); robotTools.current = previous; });
  const path = h.path;
  path.Role = 'Sample'; path.LoopPath = true;
  /** An own IKPath of the same robot (the default provider reads Role, targets and robot). */
  const own = (points = 1) => {
    const instance = { Role: 'Program', targets: path.targets.slice(0, points), robot: path.robot, node: new Object3D() };
    registry.register('IKPath', 'Own/Path', instance);
    robotTools.current!.sample!.invalidate();
    return () => { registry.unregisterComponent('IKPath', 'Own/Path'); robotTools.current!.sample!.invalidate(); };
  };
  const settle = () => new Promise<void>(resolve => queueMicrotask(resolve));
  return { h: h!, path, own, settle };
}
const live = (path: RVIKPath) => path.getLiveState().SampleState;

describe('IKPath Role = Sample (plan-2585 9.7)', () => {
  it('starts by itself while the robot has no own program, and shows active', async () => {
    const { h, path } = await sampleWorld();
    expect(live(path)).toBe('active');
    expect(autoStartAllowed(path)).toBe(true);
    path.StartPath = true; h.tick();
    expect(path.PathIsActive).toBe(true);
    expect(path.autoStarted).toBe(true);
  }, 120_000);

  it('an own path with a point makes it inactive: no self start, SignalStart edge consumed, explicit start runs', async () => {
    const { h, path, own } = await sampleWorld();
    own(1);
    expect(live(path)).toBe('inactive');
    expect(autoStartAllowed(path)).toBe(false);
    path.StartPath = true; h.tick(5);
    expect(path.PathIsActive).toBe(false);
    // The consumed edge is not replayed when the own program goes away again.
    path.StartPath = false; h.tick();
    // Explicit start (ik.path.run / LogicStep / StartNextPath call startPath directly).
    path.startPath();
    expect(path.PathIsActive).toBe(true);
    expect(path.autoStarted).toBe(false);
  }, 120_000);

  it('an empty own path does not count', async () => {
    const { path, own } = await sampleWorld();
    own(0);
    expect(live(path)).toBe('active');
  }, 120_000);

  it('a self-started run is displaced when an own program appears; an explicit run is not', async () => {
    const { h, path, own, settle } = await sampleWorld();
    path.StartPath = true; h.tick();
    expect(path.PathIsActive).toBe(true);
    const remove = own(1); await settle();
    expect(path.PathIsActive).toBe(false);
    remove(); await settle();
    expect(live(path)).toBe('active');
    path.StartPath = false; h.tick(); path.cancel();
    path.startPath(); expect(path.PathIsActive).toBe(true);
    own(1); await settle();
    expect(path.PathIsActive).toBe(true);
  }, 120_000);

  it('the loop restart keeps the start cause: a self-started loop is displaced after its restart', async () => {
    const { h, path, own, settle } = await sampleWorld();
    path.StartPath = true; h.tick();
    const seq = path.runSeq;
    for (let n = 0; n < 20000 && path.runSeq === seq; n++) h.tick();
    expect(path.runSeq).toBeGreaterThan(seq); // looped
    expect(path.autoStarted).toBe(true);
    own(1); await settle();
    expect(path.PathIsActive).toBe(false);
  }, 180_000);

  it('a sample waiting for its rail does not start once an own program appeared meanwhile', async () => {
    const { h, path, own, settle } = await sampleWorld();
    const p = path as unknown as { railPending(): boolean };
    let pending = true;
    p.railPending = () => pending;
    path.StartPath = true; h.tick();
    expect(path.PathIsActive).toBe(false);
    own(1); await settle();
    pending = false; h.tick(3);
    expect(path.PathIsActive).toBe(false);
  }, 120_000);

  it('the session switch enables an inactive sample (not stored); switching off derives again', async () => {
    const { h, path, own } = await sampleWorld();
    own(1);
    robotTools.current!.sample!.set(path, true);
    expect(live(path)).toBe('enabled');
    path.StartPath = true; h.tick();
    expect(path.PathIsActive).toBe(true);
    expect(path.node.userData.realvirtual?.IKPath?.Role).toBeUndefined();
    robotTools.current!.sample!.set(path, false);
    expect(live(path)).toBe('inactive');
  }, 120_000);

  it('without the gate a sample never starts by itself (the shipped library CRX); Program is unchanged', async () => {
    const { h, path } = await sampleWorld(false);
    expect(autoStartAllowed(path)).toBe(false);
    path.StartPath = true; h.tick(5);
    expect(path.PathIsActive).toBe(false);
    path.Role = 'Program'; path.StartPath = false; path.cancel(); path.StartPath = true; h.tick();
    expect(autoStartAllowed(path)).toBe(true);
    expect(path.PathIsActive).toBe(true);
  }, 120_000);
});
