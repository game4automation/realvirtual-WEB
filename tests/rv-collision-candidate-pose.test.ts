// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { CollisionCandidateProvider } from '../src/core/engine/rv-collision-candidate-port';
import { capturePoseRadii, checkPose } from '../src/core/engine/rv-collision-pose-check';
import { sampleSegment, travelBoundMm } from '../src/core/engine/rv-collision-path-sampling';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { checkPath } from '../src/plugins/mcp-bridge/rv-mcp-robot-check';
import { bakeCollisionScene, bodyNode, plainGroup } from './collision-fixture';
import { sampleAllocations, bytesInModules } from './helpers/heap-sampling';

const disposers: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dispose of disposers.splice(0)) dispose(); });

/** Two independent rotary bodies approach the same point at five degrees.
 * The second axis is outside the queried robot root, but moves in the pose vector.
 * Its geometry is a provider counterbody, so relative travel needs both endpoints. */
async function fixture() {
  const angle = 5 * Math.PI / 180, x = Math.cos(angle), z = Math.sin(angle);
  const s = await bakeCollisionScene(plainGroup('Cell',
    bodyNode('ArmA', { role: 'Robot', mover: true, at: [-1, 0, 0], pos: [x, 0, z], size: [0.02, 0.02, 0.02] }),
    bodyNode('ArmB', { role: 'Machine', mover: true, at: [1.002, 0.003, 0.001], pos: [-x, 0, -z], size: [0.02, 0.02, 0.02] }),
  ));
  disposers.push(() => { s.manager.dispose(); s.bakeRegistry.releaseAll(); });
  const a = s.node('ArmA'), b = s.node('ArmB');
  const drives = [a, b].map(node => {
    const drive = new RVDrive(node);
    drive.Direction = DriveDirection.RotationY; drive.ReverseDirection = true;
    drive.UseLimits = false; drive.initDrive();
    return drive;
  });
  const provider: CollisionCandidateProvider = {
    id: 'moving-pair-test',
    derive: () => ({ groups: [a, b].map((root, id) => ({ root, id, kind: 'moving', cuts: [],
      role: id === 0 ? 'Robot' : 'Machine', includeHidden: false })), pairs: [{ a: 0, b: 1, reason: 'checked' }] }),
    excludeMesh: () => false,
    startContact: { capture: () => {}, evaluate: (_key, overlap) => overlap ? 'hit' : 'free',
      preserveOnRebuild: () => {}, reset: () => {}, dispose: () => {} },
  };
  s.manager.register(a, 'Robot'); s.manager.register(b, 'Machine');
  s.manager.setCandidateProvider(provider); s.manager.update(0);
  const robot = new RVRobotIK(a); robot.WristType = 'NonSpherical';
  vi.spyOn(robot, 'getAxisDrives').mockReturnValue(drives);
  vi.spyOn(robot, 'getJointChain').mockReturnValue(null); // stored PTP poses need no IK solver
  const targets = [0, 10].map(value => {
    const target = new RVIKTarget(new Object3D());
    target.AxisPos = [value, value]; target.InterpolationToTarget = 'PointToPoint';
    return target;
  });
  const path = { robot, targets, SpeedOverride: 100 } as unknown as RVIKPath;
  const query = (values: number[]) => {
    const result = checkPose(s.manager, a, drives, values);
    if (result.status !== 'ok') throw new Error(result.hint);
    return result;
  };
  return { ...s, a, b, drives, query, run: () => checkPath(path, 0.02,
    { manager: s.manager, otherRobotNodes: [], sampleDeg: 5 }).collision! };
}

describe('provider pose/path scratch and relative travel', () => {
  it('refines a moving-moving hit with gap sum between the single and double travel bounds', async () => {
    const s = await fixture(), from = [0, 0], to = [10, 10];
    const start = s.query(from), end = s.query(to);
    expect(start.collided).toBe(false); expect(end.collided).toBe(false);
    expect(s.query([5, 5]).collided).toBe(true);
    const bound = travelBoundMm(from, to, capturePoseRadii(s.manager, s.a, s.drives, from)!,
      capturePoseRadii(s.manager, s.a, s.drives, to)!, [true, true]);
    const sum = start.minGapMovingMm! + end.minGapMovingMm!;
    expect(sum).toBeGreaterThan(bound); expect(sum).toBeLessThan(2 * bound);
    expect(sampleSegment(2, t => [10 * t, 10 * t], s.query, 200, () => bound))
      .toMatchObject({ samplesCoarse: 2, samplesRefined: 0 });
    expect(s.run()).toMatchObject({ checked: true, samplesCoarse: 2, samplesRefined: 1,
      hits: [{ t: 0.5, axes: [5, 5] }] });

    // F0: the legacy path keeps its single mover/static bound.
    s.manager.setCandidateProvider(null); s.b.position.set(1, 0.13, Math.sin(5 * Math.PI / 180));
    s.manager.invalidate(); s.manager.update(0);
    const legacyStart = s.query(from), legacyEnd = s.query(to);
    expect(legacyStart.collided).toBe(false); expect(legacyEnd.collided).toBe(false);
    const legacySum = legacyStart.minGapMovingMm! + legacyEnd.minGapMovingMm!;
    expect(legacySum).toBeGreaterThan(bound); expect(legacySum).toBeLessThan(2 * bound);
    expect(s.run()).toMatchObject({ checked: true, samplesCoarse: 2, samplesRefined: 0, hits: [] });
  });

  it('reuses candidate maps and sets across warm path samples and allocates less than fresh probe pools', async () => {
    const s = await fixture();
    const maps = vi.spyOn(Map.prototype, 'clear'), sets = vi.spyOn(Set.prototype, 'clear');
    s.query([0, 0]);
    const mapScratch = [...maps.mock.contexts], setScratch = [...sets.mock.contexts];
    maps.mockClear(); sets.mockClear(); s.query([10, 10]);
    expect(maps.mock.contexts).toHaveLength(mapScratch.length);
    expect(sets.mock.contexts).toHaveLength(setScratch.length);
    for (let i = 0; i < mapScratch.length; i++) expect(maps.mock.contexts[i]).toBe(mapScratch[i]);
    for (let i = 0; i < setScratch.length; i++) expect(sets.mock.contexts[i]).toBe(setScratch[i]);
    maps.mockRestore(); sets.mockRestore();

    const path = () => sampleSegment(8, t => [10 * t, 10 * t], s.query);
    const run = () => { for (let i = 0; i < 20; i++) path(); };
    const warmup = async () => { run(); await new Promise(resolve => setTimeout(resolve, 0)); run(); };
    const pooledResult = path();
    const pooled = await sampleAllocations(run, 128, warmup);
    let generation = s.manager.generation;
    const freshPools = vi.spyOn(s.manager, 'generation', 'get').mockImplementation(() => ++generation);
    const freshResult = path();
    const fresh = await sampleAllocations(run, 128, warmup);
    freshPools.mockRestore();
    expect(freshResult.entries.map(e => [e.index, e.result.collided, e.result.minGapMovingMm]))
      .toEqual(pooledResult.entries.map(e => [e.index, e.result.collided, e.result.minGapMovingMm]));
    if (!pooled || !fresh) {
      console.log('[candidate pose] CDP unavailable: allocation comparison not verified; scratch identity checked');
      return;
    }
    const module = /rv-collision-pose-check/;
    const pooledBytes = bytesInModules(pooled, module), freshBytes = bytesInModules(fresh, module);
    console.log(`[candidate pose] sampled paths: pooled=${pooledBytes} B, fresh pools=${freshBytes} B`);
    expect(freshBytes).toBeGreaterThan(0);
    expect(pooledBytes).toBeLessThan(freshBytes / 2);
  }, 30_000);
});
