// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Vector3, Matrix4 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor, rayDetectDist } from '../src/core/engine/rv-sensor';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { MUTransportSweep, sweepRayBox } from '../src/core/engine/rv-sensor-sweep';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

const dt = 1 / 60;

function fixture(precise = true, ray = false, threshold = Infinity, speed = 3000, start = -0.025) {
  const manager = new RVTransportManager();
  manager.scene = new Scene();
  manager.bruteForceThreshold = threshold;
  const beltNode = new Object3D();
  manager.scene.add(beltNode);
  const belt = new RVTransportSurface(beltNode, AABB.fromHalfSize(beltNode, new Vector3(10, 0.1, 1)));
  belt.TransportDirection.set(1, 0, 0);
  belt.HeightOffsetOverride = 0;
  belt.initTransport();
  belt.drive = { currentSpeed: speed, name: 'Drive' } as never;
  manager.surfaces.push(belt);
  const node = new Object3D(); node.name = 'Barrier';
  node.position.set(0, 0.11, ray ? -0.5 : 0);
  manager.scene.add(node);
  const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.001, 0.2, 0.2)));
  sensor.PreciseTiming = precise;
  sensor.UseRaycast = ray;
  sensor.RayCastDirection = { x: 0, y: 0, z: 1 };
  sensor.RayCastLength = 1000;
  manager.sensors.push(sensor);
  const muNode = new Object3D(); muNode.name = 'Part'; muNode.position.set(start, 0.11, 0);
  manager.scene.add(muNode);
  const mu = new RVMovingUnit(muNode, 'Source', new Vector3(0.01, 0.01, 0.01));
  manager.mus.push(mu);
  return { manager, sensor, mu, belt };
}

describe('Sensor.PreciseTiming', () => {
  for (const ray of [false, true]) {
    it(`detects a 20 mm MU at 3 m/s with both endpoints outside (${ray ? 'ray' : 'box'})`, () => {
      const f = fixture(true, ray);
      expect(f.sensor.occupied).toBe(false);
      const changes: boolean[] = [];
      f.sensor.onChanged = value => changes.push(value);
      f.manager.update(dt);
      expect(f.mu.getPosition().x).toBeCloseTo(0.025, 6);
      expect(f.sensor.occupied).toBe(true);
      const half = ray ? 0.01 : 0.011;
      expect(Math.abs(f.sensor.lastEntryTime! - (0.025 - half) / 3)).toBeLessThan(0.0005);
      expect(Math.abs(f.sensor.lastExitTime! - (0.025 + half) / 3)).toBeLessThan(0.0005);
      // Complete crossing produces one full PLC cycle, then clears.
      f.manager.update(dt);
      expect(f.sensor.occupied).toBe(false);
      expect(changes).toEqual([true, false]);
    });

    it(`finds every sub-tick phase at 3 m/s (${ray ? 'ray' : 'box'})`, () => {
      for (let offset = 0; offset < 40; offset++) {
        const f = fixture(true, ray, Infinity, 3000, -0.08 - offset * 0.001);
        let detected = false;
        for (let tick = 0; tick < 5; tick++) { f.manager.update(dt); detected ||= f.sensor.occupied; }
        expect(detected, `offset ${offset}`).toBe(true);
        const half = ray ? 0.01 : 0.011;
        expect(Math.abs(f.sensor.lastEntryTime! - (0.08 + offset * 0.001 - half) / 3)).toBeLessThan(0.0005);
        expect(Math.abs(f.sensor.lastExitTime! - (0.08 + offset * 0.001 + half) / 3)).toBeLessThan(0.0005);
      }
    });
  }

  it('matches brute force above the grid threshold with an entirely missed end-position query', () => {
    for (const threshold of [0, 64, Infinity]) {
      const f = fixture(true, true, threshold);
      for (let i = 0; i < 80; i++) {
        const node = new Object3D(); node.position.set(20 + i * 2, 0.11, 20);
        f.manager.mus.push(new RVMovingUnit(node, 'Source', new Vector3(0.01, 0.01, 0.01)));
      }
      f.manager.update(dt);
      expect(f.sensor.occupiedMU).toBe(f.mu);
      expect(f.sensor.lastEntryTime).toBeCloseTo(0.005, 9);
      expect(f.sensor.lastExitTime).toBeCloseTo(0.035 / 3, 9);
    }
  });

  it('matches tick detection for slow MUs, including falling edges', () => {
    const a = fixture(true, false, 0, 30, -0.025);
    const b = fixture(false, false, 0, 30, -0.025);
    const seen: boolean[] = [];
    for (let i = 0; i < 120; i++) {
      a.manager.update(dt); b.manager.update(dt);
      expect(a.sensor.occupied).toBe(b.sensor.occupied);
      seen.push(a.sensor.occupied);
    }
    expect(seen).toContain(true);
    expect(seen.at(-1)).toBe(false);
  });

  it('default/off leaves the original tick path and MU poses identical, without sweep work', () => {
    const a = fixture(false, true, 0);
    const b = fixture(false, true, Infinity);
    expect(new RVSensor(new Object3D(), new AABB()).PreciseTiming).toBe(false);
    const capture = vi.spyOn(MUTransportSweep.prototype, 'begin');
    try {
      for (let i = 0; i < 10; i++) {
        a.manager.update(dt); b.manager.update(dt);
        expect(a.sensor.occupied).toBe(false); // discrete detection misses this crossing
        expect(a.sensor.occupied).toBe(b.sensor.occupied);
        expect(a.mu.getPosition().toArray()).toEqual(b.mu.getPosition().toArray());
      }
      expect(capture).not.toHaveBeenCalled();
      expect(a.mu.transportSweep).toBeNull();
      expect(a.sensor.lastEntryTime).toBeNull();
      expect(a.sensor.lastExitTime).toBeNull();
    } finally { capture.mockRestore(); }
  });

  it('off reproduces the discrete ray result and its exact edge sequence, including inversion', () => {
    for (const inverted of [false, true]) {
      const f = fixture(false, true, 0, 30, -0.025);
      f.sensor.invertSignal = inverted;
      const edges: boolean[] = [], expectedEdges: boolean[] = [];
      let previous = false;
      f.sensor.onChanged = value => edges.push(value);
      for (let tick = 0; tick < 120; tick++) {
        f.manager.update(dt);
        const hit = rayDetectDist(f.mu, new Vector3(0, 0.11, -0.5), new Vector3(0, 0, 1), 1) >= 0;
        const expected = inverted ? !hit : hit;
        if (expected !== previous) expectedEdges.push(expected);
        previous = expected;
        expect(f.sensor.occupied).toBe(expected);
      }
      expect(edges).toEqual(expectedEdges);
      expect(f.mu.transportSweep).toBeNull();
    }
  });

  it('keeps physics-owned and gripped MUs on tick detection, ignoring stale sweeps', () => {
    for (const owner of ['physics', 'grip'] as const) {
      const f = fixture();
      f.manager.update(dt);
      f.sensor.resetDetection();
      if (owner === 'physics') f.mu.physicsOwned = true;
      else f.mu.heldBy = 'grip';
      f.manager.update(dt);
      expect(f.sensor.occupied).toBe(false);
      expect(f.sensor.lastEntryTime).toBeNull();
    }
  });

  it('honors the live override and resumes without replaying old movement', () => {
    const f = fixture();
    f.sensor.liveControlled = true;
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(false);
    expect(f.mu.transportSweep).toBeNull();
    f.sensor.liveControlled = false;
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(false);
  });

  it('holds an inverted pulse and reports MU-enter once through the ordinary result pipeline', () => {
    const f = fixture();
    f.sensor.invertSignal = true;
    // Establish the inverted free level before the movement interval.
    f.sensor.checkOverlap([]);
    const enter = vi.fn();
    f.sensor.addMuEnterListener(enter);
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(false);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(enter.mock.calls[0][0]).toBe(f.mu);
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(true);
    expect(enter).toHaveBeenCalledTimes(1);
  });

  it('clears local observations on reset and does not sweep a non-transported teleport', () => {
    const f = fixture();
    f.manager.update(dt);
    expect(f.sensor.lastEntryTime).not.toBeNull();
    f.sensor.resetDetection();
    expect(f.sensor.lastEntryTime).toBeNull();
    expect(f.sensor.lastExitTime).toBeNull();
    f.manager.surfaces.length = 0;
    f.mu.node.position.x = -0.025;
    f.mu.updateAABB();
    f.manager.update(dt);
    f.mu.node.position.x = 0.025;
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(false);
    expect(f.sensor.lastEntryTime).toBeNull();
  });

  it('writes the impulse and its falling edge only through the existing identified writer', () => {
    const f = fixture();
    const store = new SignalStore();
    store.register('Occupied', 'Cell/Occupied', false, 'PLCInputBool');
    store.register('Free', 'Cell/Free', true, 'PLCInputBool');
    f.sensor.SensorOccupied = 'Cell/Occupied';
    f.sensor.SensorNotOccupied = 'Cell/Free';
    const createWriter = vi.spyOn(store, 'createWriter');
    f.sensor.init({ signalStore: store, registry: new NodeRegistry(), transportManager: f.manager,
      scene: f.manager.scene, expectSceneReady: false } as unknown as ComponentContext);
    // init registers the sensor; retain exactly one tick consumer.
    f.manager.sensors = [f.sensor];
    const raw = vi.spyOn(store, 'setByPath');
    const writes = vi.spyOn(store, '_setByPathFromWriter');
    try {
      f.manager.update(dt);
      expect(store.getBool('Occupied')).toBe(true);
      expect(store.getBool('Free')).toBe(false);
      f.manager.update(dt);
      expect(store.getBool('Occupied')).toBe(false);
      expect(store.getBool('Free')).toBe(true);
      expect(createWriter).toHaveBeenCalledTimes(1);
      expect(writes).toHaveBeenCalledTimes(4);
      // the writer handle forwards to setByPath internally: every raw call must carry that handle
      for (const call of raw.mock.calls) expect(call[3]).toBeDefined();
      for (const [writer] of writes.mock.calls) {
        expect(writer.writerId).toMatch(/^component:Sensor:/);
        expect(writer.writerKind).toBe('component');
      }
      expect(store.getWriterInventory().every(entry => entry.writerId !== 'unknown')).toBe(true);
    } finally { f.sensor.dispose(); vi.restoreAllMocks(); }
  });

  it('keeps the 2600-MU sensor pass local to the swept candidates (operation budget)', () => {
    const f = fixture(false, true, 0);
    for (let i = 0; i < 2599; i++) {
      const node = new Object3D(); node.position.set(20 + i, 0.11, 20);
      f.manager.mus.push(new RVMovingUnit(node, 'Source', new Vector3(0.01, 0.01, 0.01)));
    }
    const check = vi.spyOn(f.sensor, 'checkOverlap');
    const boxFrames = vi.spyOn(f.mu, 'detectQuaternion');
    f.manager.update(dt);
    const offCandidates = check.mock.calls[0][0].length;
    const offFrames = boxFrames.mock.calls.length;
    expect(f.mu.transportSweep).toBeNull();
    f.mu.node.position.x = -0.025;
    f.mu.updateAABB();
    f.sensor.PreciseTiming = true;
    f.manager.update(dt);
    expect(f.sensor.occupied).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check.mock.calls[1][0]).toEqual([f.mu]);
    expect(check.mock.calls[1][0].length - offCandidates).toBeLessThanOrEqual(1);
    expect(boxFrames.mock.calls.length - offFrames).toBeLessThanOrEqual(2);
    // The expensive box-frame work is confined to that candidate, not all 2600 MUs.
    check.mockRestore();
    boxFrames.mockRestore();
  });

  it('uses an exact oriented-box sweep, rather than the ray bounding rectangle', () => {
    const box = AABB.fromHalfSize(new Object3D(), new Vector3(0.01, 0.01, 0.01));
    box.center.set(0.025, 0, 0);
    const out = new Float64Array(4);
    const count = sweepRayBox(box, new Vector3(0.05, 0, 0), new Vector3(0, 0, -0.5),
      new Vector3(0, 0, 1), 1, new Matrix4().makeRotationY(Math.PI / 4).elements,
      new Vector3(0.01, 0.01, 0.01), out);
    expect(count).toBe(1);
    expect(out[0]).toBeCloseTo((0.025 - Math.SQRT2 * 0.01) / 0.05, 10);
    expect(out[1]).toBeCloseTo((0.025 + Math.SQRT2 * 0.01) / 0.05, 10);
  });
});
