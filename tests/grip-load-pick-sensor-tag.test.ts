// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Quaternion, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVGrip } from '../src/core/engine/rv-grip';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { loadMu } from '../src/core/engine/rv-mu-load';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { clearAllProblems } from '../src/core/hmi/problems-store';

afterEach(() => { clearAllProblems(); });

function cell(count: number, tag: string | null = 'GBTeil1') {
  const scene = new Scene(), tm = new RVTransportManager();
  tm.scene = scene;
  const grip = new RVGrip(new Object3D());
  scene.add(grip.node);
  grip.OneBitControl = false;
  grip.GripRange = 1000;
  grip.MaxPickCount = count;
  grip.allMUs = () => tm.mus;
  grip.allGrips = () => tm.grips;
  grip.loadHost = tm;
  tm.grips.push(grip);

  function add(name: string, x: number, half: number) {
    const node = new Object3D();
    node.name = name;
    node.position.x = x;
    scene.add(node);
    node.updateWorldMatrix(true, false);
    const mu = new RVMovingUnit(node, 'test', new Vector3(half, half, half));
    tm.mus.push(mu);
    return mu;
  }

  // The carrier encloses the origin. A closer untagged load competes with both matches.
  const carrier = add('Carrier', 0.1, 0.5);
  const far = add('Far', 0.4, 0.01), near = add('Near', 0.2, 0.01);
  far.node.userData.tag = near.node.userData.tag = 'GBTeil1';
  const others = [add('Left', -0.05, 0.01), add('Right', 0.1, 0.01)];
  const loads = [far, near, ...others];
  for (const load of loads) expect(loadMu(load, carrier, tm)).toBe(true);

  if (tag !== null) {
    const node = new Object3D();
    scene.add(node);
    const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(1, 1, 1)));
    sensor.LimitSensorToTag = tag;
    sensor.loadRoots = tm.mus;
    sensor.updateAABB();
    sensor.checkOverlap(tm.mus);
    grip.PartToGrip = sensor;
  }
  grip.reapplyConfig();

  const pos = carrier.node.getWorldPosition(new Vector3());
  const quat = carrier.node.getWorldQuaternion(new Quaternion());
  function expectCarrierStill() {
    expect(carrier.node.getWorldPosition(new Vector3()).distanceTo(pos)).toBeLessThan(1e-9);
    expect(carrier.node.getWorldQuaternion(new Quaternion()).angleTo(quat)).toBeLessThan(1e-9);
    expect(carrier.isGripped).toBe(false);
  }
  return { grip, carrier, near, far, others, loads, expectCarrierStill };
}

describe('Grip picking passive loads from a carrier (plan-2809)', () => {
  it('F1: MaxPickCount 1 takes only the nearest matching load', () => {
    const { grip, carrier, near, far, others, expectCarrierStill } = cell(1);
    grip.pick();
    expect(grip.grippedMUs).toEqual([near]);
    expect(near.loadedOn).toBeNull();
    for (const load of [far, ...others]) expect(load.loadedOn).toBe(carrier);
    expectCarrierStill();
  });

  it('F2: MaxPickCount 2 takes both matches and leaves the carrier in place', () => {
    const { grip, carrier, near, far, others, expectCarrierStill } = cell(2);
    grip.pick();
    expect(grip.grippedMUs).toEqual([near, far]);
    expect(grip.grippedMUs).not.toContain(carrier);
    for (const load of [near, far]) expect(load.loadedOn).toBeNull();
    for (const load of others) expect(load.loadedOn).toBe(carrier);
    expectCarrierStill();
  });

  it('F2b: waits without picking anything when no tag matches', () => {
    const { grip, carrier, loads, expectCarrierStill } = cell(1, 'Missing');
    grip.pick();
    expect(grip.grippedMUs).toHaveLength(0);
    expect(grip['waitingForPart']).toBe(true);
    for (const load of loads) expect(load.loadedOn).toBe(carrier);
    expectCarrierStill();
  });

  it('F3: known limit, follow-up (plan-2809 follow-up) - MaxPickCount 1 without a sensor picks the enclosing carrier with all loads', () => {
    const { grip, carrier, loads } = cell(1, null);
    grip.pick();
    expect(grip.grippedMUs).toEqual([carrier]);
    expect(carrier.node.parent).toBe(grip.node);
    for (const load of loads) expect(load.loadedOn).toBe(carrier);
  });
});
