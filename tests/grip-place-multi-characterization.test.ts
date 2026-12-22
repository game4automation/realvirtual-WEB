// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2512 F5: characterize today's Auto placement of an already-held batch.
 * No MaxPickCount or multi-pick implementation is needed for these cases.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVGrip } from '../src/core/engine/rv-grip';
import { RVGripTarget } from '../src/core/engine/rv-grip-target';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import {
  getProblems, resetProblemsForTests, SEAT_OCCUPIED_CODE, seatOccupiedProblemId,
} from '../src/core/hmi/problems-store';
import { muNode, PART, preplacedMU, worldPos, worldPose } from './_mu-preplaced-fixture';

beforeEach(() => resetProblemsForTests());
afterEach(() => resetProblemsForTests());

type Point = [number, number, number];

function addMU(tm: RVTransportManager, parent: Object3D, name: string, size: Point, at: Point): RVMovingUnit {
  const node = muNode(name, size, at);
  parent.add(node);
  const mu = preplacedMU(node);
  tm.mus.push(mu);
  return mu;
}

function heldCell(count = 3) {
  const scene = new Scene();
  const tm = new RVTransportManager();
  tm.scene = scene;

  const station = new Object3D();
  station.name = 'PickStation';
  station.position.x = -2;
  scene.add(station);

  const node = new Object3D();
  node.name = 'BatchGrip';
  node.position.set(0, 1.2, 0);
  scene.add(node);
  const grip = new RVGrip(node);
  grip.PlaceMode = 'Auto';
  grip.GripTargetSearchRadius = 1000;
  grip.allMUs = () => tm.mus;
  grip.allGripTargets = () => tm.gripTargets;
  grip.loadHost = tm;
  tm.grips.push(grip);

  const mus = Array.from({ length: count }, (_, i) =>
    addMU(tm, station, `Part.${i}`, PART, [2 + i * 0.3, 1, 0]));

  // Same exact-MU hold helper as grip-place-on-carrier.test.ts: exercise the
  // shipping hold path also used by DirectlyGrip, without nearest-pick ties.
  for (const mu of mus) {
    (grip as unknown as { fix(m: RVMovingUnit): void }).fix(mu);
  }
  expect(grip.grippedMUs).toEqual(mus);
  for (const mu of mus) {
    expect(mu.node.parent).toBe(grip.node);
    expect(mu.parentBeforeGrip).toBe(station);
    expect(mu.heldBy).toBe('grip');
    expect(mu.isGripped).toBe(true);
    expect(mu.loadedOn).toBeNull();
  }

  // Carry the whole batch away from its saved parent before placing it.
  grip.node.position.set(3, 1.2, 2);
  scene.updateMatrixWorld(true);
  mus.forEach((mu, i) => expectPosition(mu.node, [3 + i * 0.3, 1, 2]));
  return { scene, tm, grip, mus };
}

function addTarget(tm: RVTransportManager, parent: Object3D, name: string, at: Point, loadOnCarrier = false) {
  const node = new Object3D();
  node.name = name;
  node.position.set(...at);
  parent.add(node);
  node.updateWorldMatrix(true, false);
  const target = new RVGripTarget(node);
  target.LoadOnCarrier = loadOnCarrier;
  tm.gripTargets.push(target);
  return target;
}

function expectPosition(node: Object3D, at: Point): void {
  expect(worldPos(node).distanceTo(new Vector3(...at))).toBeLessThan(1e-9);
}

function expectReleased(mu: RVMovingUnit): void {
  expect(mu.heldBy).toBeNull();
  expect(mu.isGripped).toBe(false);
  expect(mu.parentBeforeGrip).toBeNull();
}

function expectOnTarget(mu: RVMovingUnit, target: RVGripTarget, at: Point): void {
  expectReleased(mu);
  expect(target.LoadOnCarrier).toBe(false);
  expect(target.occupiedBy).toBe(mu);
  expect(target.isFree).toBe(false);
  expect(mu.node.parent).toBe(target.node);
  expect(mu.loadedOn).toBeNull();
  expectPosition(mu.node, at);
}

function seatProblems() {
  return getProblems().filter((problem) => problem.code === SEAT_OCCUPIED_CODE);
}

describe('plan-2512 F5: existing multi-MU Auto place behavior', () => {
  it.each([false, true])('one ordinary target, three held MUs: remaining two use fallback (carrier below: %s)', (withCarrier) => {
    const { scene, tm, grip, mus } = heldCell();
    const target = addTarget(tm, scene, 'OnlyTarget', [3, 0.8, 2]);
    // The carrier's top is y=1, under Part.1 and Part.2, outside the target.
    const carrier = withCarrier
      ? addMU(tm, scene, 'FallbackCarrier', [0.8, 0.1, 0.4], [3.45, 0.9, 2])
      : null;
    const before = mus.map((mu) => worldPos(mu.node));

    grip.place();

    expectOnTarget(mus[0], target, [3, 0.8, 2]);
    for (const [i, mu] of mus.entries()) {
      if (i === 0) continue;
      expectReleased(mu);
      expect(mu.node.parent).toBe(carrier?.node ?? scene);
      expect(mu.loadedOn).toBe(carrier);
      expect(worldPos(mu.node).distanceTo(before[i])).toBeLessThan(1e-9);
      expect(tm.mus.includes(mu)).toBe(!withCarrier);
    }
    if (carrier) expect(carrier.loadedMus).toEqual([mus[1], mus[2]]);
    expect(tm.mus).toContain(mus[0]);
    expect(grip.grippedMUs).toEqual([]);
    expect(seatProblems()).toEqual([]);
  });

  it('three free ordinary targets receive one MU each, nearest first, without reusing a target', () => {
    const { scene, tm, grip, mus } = heldCell();
    // Register out of distance order: nearest is measured from the grip.
    const far = addTarget(tm, scene, 'FarTarget', [2.6, 0.8, 2]);
    const near = addTarget(tm, scene, 'NearTarget', [3, 0.8, 2]);
    const middle = addTarget(tm, scene, 'MiddleTarget', [2.8, 0.8, 2]);
    expect(tm.gripTargets.every((target) => target.isFree)).toBe(true);

    grip.place();

    expectOnTarget(mus[0], near, [3, 0.8, 2]);
    expectOnTarget(mus[1], middle, [2.8, 0.8, 2]);
    expectOnTarget(mus[2], far, [2.6, 0.8, 2]);
    expect(new Set(mus.map((mu) => mu.node.parent)).size).toBe(3);
    expect(tm.gripTargets.map((target) => target.occupiedBy)).toEqual([mus[2], mus[0], mus[1]]);
    for (const mu of mus) expect(tm.mus).toContain(mu);
    expect(grip.grippedMUs).toEqual([]);
    expect(seatProblems()).toEqual([]);
  });

  it.each([false, true])('two ordinary targets are exhausted: the third MU uses fallback (carrier below: %s)', (withCarrier) => {
    const { scene, tm, grip, mus } = heldCell();
    const near = addTarget(tm, scene, 'NearTarget', [3, 0.8, 2]);
    const far = addTarget(tm, scene, 'FarTarget', [2.8, 0.8, 2]);
    const carrier = withCarrier
      ? addMU(tm, scene, 'FallbackCarrier', [0.2, 0.1, 0.2], [3.6, 0.9, 2])
      : null;
    const before = worldPos(mus[2].node);

    grip.place();

    expectOnTarget(mus[0], near, [3, 0.8, 2]);
    expectOnTarget(mus[1], far, [2.8, 0.8, 2]);
    expectReleased(mus[2]);
    expect(mus[2].node.parent).toBe(carrier?.node ?? scene);
    expect(mus[2].loadedOn).toBe(carrier);
    expect(worldPos(mus[2].node).distanceTo(before)).toBeLessThan(1e-9);
    expect(tm.mus.includes(mus[2])).toBe(!withCarrier);
    if (carrier) expect(carrier.loadedMus).toEqual([mus[2]]);
    expect(grip.grippedMUs).toEqual([]);
    expect(seatProblems()).toEqual([]);
  });

  it('a carrier target loads the first MU, then refuses the second and immediately leaves it held with a warning', () => {
    // Exactly two held MUs: no later successful placement can clear the warning.
    const { scene, tm, grip, mus: [first, second] } = heldCell(2);
    const carrier = addMU(tm, scene, 'SeatCarrier', [0.2, 0.1, 0.2], [3, 0.7, 2]);
    const target = addTarget(tm, scene, 'CarrierSeat', [3, 0.8, 2], true);
    second.node.rotation.set(0.1, 0.2, 0.3);
    const before = worldPose(second.node);
    const heldPosition = second.node.position.clone();
    const heldQuaternion = second.node.quaternion.clone();
    expect(seatProblems()).toEqual([]);

    grip.place();

    // Inspect synchronously after this single call, without a retry or tick.
    expectReleased(first);
    expect(first.loadedOn).toBe(carrier);
    expect(first.node.parent).toBe(carrier.node);
    expectPosition(first.node, [3, 0.8, 2]);
    expect(carrier.loadedMus).toEqual([first]);
    expect(tm.mus).not.toContain(first);
    expect(target.LoadOnCarrier).toBe(true);
    expect(target.occupiedBy).toBeNull();
    expect(target.isFree).toBe(true);

    expect(grip.grippedMUs).toEqual([second]);
    expect(second.heldBy).toBe('grip');
    expect(second.isGripped).toBe(true);
    expect(second.node.parent).toBe(grip.node);
    expect(second.parentBeforeGrip?.name).toBe('PickStation');
    expect(second.loadedOn).toBeNull();
    expect(tm.mus).toContain(second);
    expectPosition(second.node, [3.3, 1, 2]);
    const after = worldPose(second.node);
    expect(after.pos.distanceTo(before.pos)).toBeLessThan(1e-9);
    expect(after.quat.angleTo(before.quat)).toBeLessThan(1e-7);
    expect(second.node.position.distanceTo(heldPosition)).toBeLessThan(1e-9);
    expect(second.node.quaternion.angleTo(heldQuaternion)).toBeLessThan(1e-7);

    const problems = seatProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0].id).toBe(seatOccupiedProblemId(grip.node.uuid, target.node.uuid));
    expect(problems[0].severity).toBe('warning');
    for (const name of [grip.node.name, target.node.name, first.getName(), second.getName()]) {
      expect(problems[0].detail).toContain(name);
    }
    expect(grip.waitEdges()).toContainEqual(expect.objectContaining({
      waiterId: `mu:${second.id}`,
      resourceId: `grip-target:${target.node.uuid}`,
      ownerIds: [`mu:${first.id}`],
      kind: 'grip',
    }));
  });
});
