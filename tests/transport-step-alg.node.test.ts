// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, MeshBasicMaterial, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { DenseSpatialGridXZ, SpatialGridXZ } from '../src/core/engine/rv-spatial-grid';
import { MUInstancePool, RVMovingUnit, type InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RV_SENSOR_BOX_KEY } from '../src/core/engine/rv-pre-bake-keys';

afterEach(() => vi.restoreAllMocks());

function rng(seed: number): () => number {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
}

function box(x: number, z: number, half = 0.5): AABB {
  const a = new AABB();
  a.min.set(x - half, -1, z - half); a.max.set(x + half, 1, z + half);
  return a;
}

describe('dense MU grid parity', () => {
  for (const cellSize of [0.25, 1, 4]) {
    it(`matches Map candidates, order and metadata through mutations (${cellSize} m)`, () => {
      const random = rng(2297);
      const dense = new DenseSpatialGridXZ<{ aabb: AABB }>(cellSize);
      const map = new SpatialGridXZ<{ aabb: AABB }>(cellSize);
      const items = Array.from({ length: 180 }, () => ({ aabb: box((random() - 0.5) * 30, (random() - 0.5) * 30, random() * 0.4) }));
      const a: typeof items = [], b: typeof items = [];
      for (let tick = 0; tick < 40; tick++) {
        dense.currentTick = map.currentTick = tick;
        if (tick === 0 || tick === 25) { dense.rebuild(items); map.rebuild(items); }
        for (let i = 0; i < 20; i++) {
          const item = items[Math.floor(random() * items.length)];
          if (i % 5 === 0) { dense.remove(item); map.remove(item); }
          else {
            // Include same-span Y changes and large multi-cell jumps.
            if (i % 3 === 0) item.aabb.max.y += 0.25;
            else {
              const delta = new Vector3((random() - 0.5) * 12, 0, (random() - 0.5) * 12);
              item.aabb.min.add(delta); item.aabb.max.add(delta);
            }
            expect(dense.update(item)).toBe(map.update(item));
          }
          expect(dense.has(item)).toBe(map.has(item));
        }
        expect(dense.size).toBe(map.size);
        for (let q = 0; q < 30; q++) {
          const query = box((random() - 0.5) * 35, (random() - 0.5) * 35, random() * 3);
          const exactCount = dense.queryXZ(query, a);
          expect(exactCount).toBe(map.queryXZ(query, b));
          expect(a.slice(0, exactCount)).toEqual(b.slice(0, exactCount));
          const unionCount = dense.queryCellUnion(query, a);
          expect(unionCount).toBe(map.queryCellUnion(query, b));
          expect(a.slice(0, unionCount)).toEqual(b.slice(0, unionCount));
          expect(dense.spanKey(query)).toBe(map.spanKey(query));
          expect(dense.maxCellChangeTick(query)).toBe(map.maxCellChangeTick(query));
          expect(dense.maxTopYOverSpan(query)).toBe(map.maxTopYOverSpan(query));
        }
      }
      dense.clear(); map.clear();
      expect(dense.queryXZ(box(0, 0), a)).toBe(0);
      expect(a.every(item => item === undefined)).toBe(true);
      expect(dense.maxCellChangeTick(box(1000, 1000))).toBe(map.maxCellChangeTick(box(1000, 1000)));
    });
  }

  it('keeps touching edges, negative/distant cells and remove/reinsert ordering exact', () => {
    const dense = new DenseSpatialGridXZ<{ aabb: AABB }>(1);
    const map = new SpatialGridXZ<{ aabb: AABB }>(1);
    const items = [-100000, -1, 0, 1, 100000].map(x => ({ aabb: box(x, x, 1) }));
    for (const grid of [dense, map]) {
      grid.rebuild(items); grid.insert(items[0]);
      grid.remove(items[2]); grid.insert(items[2]);
    }
    const a: typeof items = [], b: typeof items = [];
    for (const item of items) {
      const count = dense.queryXZ(item.aabb, a);
      expect(count).toBe(map.queryXZ(item.aabb, b));
      expect(a.slice(0, count)).toEqual(b.slice(0, count));
    }
  });
});

function fixture(instanced = false, reference = false) {
  const manager = new RVTransportManager();
  manager.scene = new Scene(); manager.bruteForceThreshold = 0;
  if (reference) {
    (manager as unknown as { _muGrid: SpatialGridXZ<RVMovingUnit | InstancedMovingUnit> })._muGrid = new SpatialGridXZ(1);
  }
  const belt = new Object3D(); manager.scene.add(belt);
  const surface = new RVTransportSurface(belt, AABB.fromHalfSize(belt, new Vector3(5, 0.05, 0.5)));
  surface.TransportDirection.set(1, 0, 0); surface.initTransport();
  surface.drive = { currentSpeed: 600 } as never;
  manager.surfaces.push(surface);
  const parent = new Object3D(); manager.scene.add(parent);
  const sensorNode = new Object3D(); parent.add(sensorNode);
  const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(0.12, 1, 0.5)));
  sensor.UseRaycast = false; sensor.invertSignal = false;
  if (reference) vi.spyOn(sensor, 'updateAABBIfMoved').mockImplementation(() => sensor.updateAABB());
  manager.sensors.push(sensor);
  const geometry = new BoxGeometry(0.1, 0.1, 0.1), material = new MeshBasicMaterial();
  const pool = instanced ? new MUInstancePool(geometry, material, 'box', new Vector3(0.05, 0.05, 0.05)) : null;
  for (let i = 0; i < 12; i++) {
    const node = new Object3D(); node.position.set(-0.5 - i * 0.15, 0.1, 0); manager.scene.add(node);
    manager.mus.push(pool ? pool.spawn(node.position, new Quaternion(), 'box', 'test')
      : new RVMovingUnit(node, 'test', new Vector3(0.05, 0.05, 0.05)));
  }
  return { manager, parent, sensor, dispose: () => { pool?.dispose(); geometry.dispose(); material.dispose(); } };
}

describe('transport bounds and event parity', () => {
  for (const threshold of [0, Infinity]) {
    it(`uses counts for accumulation, zone and ray queries after larger results (threshold=${threshold})`, () => {
      const f = fixture();
      f.manager.bruteForceThreshold = threshold;
      try {
        f.manager.update(1 / 60);
        const mus = f.manager.mus;
        const out: (RVMovingUnit | InstancedMovingUnit)[] = Array(30).fill(mus[0]);
        const capacity = out.length;
        const dir = new Vector3(-1, 0, 0), mu = mus[0];
        mus[3].markedForRemoval = true;
        for (const lookahead of [2, 0, 0.4]) {
          const qa = new AABB();
          qa.min.copy(mu.aabb.min); qa.max.copy(mu.aabb.max);
          qa.min.x -= lookahead;
          const expected = mus.filter(other => other !== mu && !other.markedForRemoval && other.owner !== 'rapier'
            && other.aabb.overlapsXZ(qa) && other.aabb.min.y <= qa.max.y && other.aabb.max.y >= qa.min.y);
          const count = f.manager.queryLeadingMU(mu, dir, lookahead, out);
          expect(out.slice(0, count)).toEqual(expected);
          expect(count).toBe(expected.length);
          expect(out.length).toBe(capacity);
          expect(out.slice(count).every(value => value === undefined)).toBe(true);
        }
        for (const query of [box(-3, -1, 5), box(100, 100), box(-0.6, -0.1, 0.2)]) {
          const expected = threshold === Infinity ? mus : mus.filter(other => other.aabb.overlapsXZ(query));
          const zoneBox = new Box3(query.min, query.max);
          const count = f.manager.zoneCandidates(zoneBox, out);
          expect(count).toBe(expected.length);
          expect(out.slice(0, count)).toEqual(expected);
          expect(out.length).toBe(capacity);
          expect(out.slice(count).every(value => value === undefined)).toBe(true);
          const rayCount = f.manager.queryMUsXZ(query.min.toArray(), query.max.toArray(), out);
          expect(rayCount).toBe(expected.length);
          expect(out.slice(0, rayCount)).toEqual(expected);
          expect(out.length).toBe(capacity);
          expect(out.slice(rayCount).every(value => value === undefined)).toBe(true);
        }
      } finally { f.dispose(); }
    });
  }

  it('sensor and sink ignore stale or undefined candidates beyond count', () => {
    const f = fixture();
    const sinkNode = new Object3D();
    const sink = new RVSink(sinkNode, AABB.fromHalfSize(sinkNode, new Vector3(5, 1, 1)));
    try {
      f.manager.update(1 / 60);
      const mu = f.manager.mus[0];
      f.parent.position.x = mu.aabb.center.x;
      f.sensor.updateAABB();
      const candidates = [mu, undefined] as (RVMovingUnit | InstancedMovingUnit)[];
      for (const raycast of [false, true]) {
        f.sensor.UseRaycast = raycast;
        for (const precise of [false, true]) {
          f.sensor.PreciseTiming = precise;
          f.sensor.checkOverlap(candidates, 1 / 60, 1, 0);
          expect(f.sensor.occupied).toBe(false);
        }
      }
      f.sensor.UseRaycast = false;
      f.sensor.checkOverlap(candidates, 0, 0, 1);
      expect(f.sensor.occupiedMU).toBe(mu);
      sink.markOverlapping(candidates, 0);
      expect(mu.markedForRemoval).toBe(false);
      sink.markOverlapping(candidates, 1);
      expect(mu.markedForRemoval).toBe(true);
    } finally { sink.dispose(); f.dispose(); }
  });

  it('updates pre-baked extents only when their world transform changes', () => {
    const parent = new Object3D(), node = new Object3D(); parent.add(node);
    node.userData[RV_SENSOR_BOX_KEY] = { c: [0.4, 0.2, -0.1], h: [0.5, 0.1, 0.2] };
    const cached = new RVSensor(node, AABB.fromHalfSize(node, new Vector3()));
    const reference = new RVSensor(node, AABB.fromHalfSize(node, new Vector3()));
    const update = vi.spyOn(cached.aabb, 'update');
    for (let tick = 0; tick < 20; tick++) {
      if (tick === 5) parent.rotation.y = 0.7;
      if (tick === 10) parent.scale.set(-1.2, 0.7, 0.8);
      cached.updateAABBIfMoved(); reference.updateAABB();
      expect(cached.aabb.center.toArray()).toEqual(reference.aabb.center.toArray());
      expect(cached.aabb.halfSize.toArray()).toEqual(reference.aabb.halfSize.toArray());
      expect(cached.aabb.min.toArray()).toEqual(reference.aabb.min.toArray());
      expect(cached.aabb.max.toArray()).toEqual(reference.aabb.max.toArray());
    }
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('direct node-backed AABB updates match the former position closure bit for bit', () => {
    const node = new Object3D(), parent = new Object3D(); parent.add(node);
    const direct = AABB.fromHalfSize(node, new Vector3(0.3, 0.2, 0.1), new Vector3(0.7, 0.2, -0.4));
    const reference = AABB.fromHalfSize(node, direct.halfSize, direct.localCenter);
    reference.setPositionFn(out => node.getWorldPosition(out));
    for (let i = 0; i < 20; i++) {
      parent.position.set(i * 0.1, -i * 0.3, i * 0.2);
      parent.rotation.set(i * 0.01, i * 0.07, i * 0.02);
      parent.scale.set(i < 10 ? 1 : -1.2, 0.7, 0.8);
      direct.update(); reference.update();
      expect(direct.center.toArray()).toEqual(reference.center.toArray());
      expect(direct.min.toArray()).toEqual(reference.min.toArray());
      expect(direct.max.toArray()).toEqual(reference.max.toArray());
    }
  });

  for (const instanced of [false, true]) {
    it(`keeps positions, occupancy, selected MU and event order bit-identical (instance=${instanced})`, () => {
      const dense = fixture(instanced), reference = fixture(instanced, true);
      const events: boolean[][] = [[], []];
      dense.sensor.onChanged = value => events[0].push(value);
      reference.sensor.onChanged = value => events[1].push(value);
      const bounds = vi.spyOn(dense.sensor.aabb, 'update');
      try {
        for (let tick = 0; tick < 240; tick++) {
          for (const f of [dense, reference]) {
            if (tick === 80) f.parent.position.x = 0.3;
            if (tick === 120) f.parent.rotation.y = 0.2;
            if (tick === 160) f.parent.scale.set(1.2, 1, 0.8);
            if (tick === 180) f.manager.removeMU(f.manager.mus[0]);
            f.manager.update(1 / 60);
          }
          expect(dense.manager.mus.map(mu => mu.getPosition().toArray())).toEqual(reference.manager.mus.map(mu => mu.getPosition().toArray()));
          expect(dense.sensor.occupied).toBe(reference.sensor.occupied);
          expect(dense.manager.mus.indexOf(dense.sensor.occupiedMU!)).toBe(reference.manager.mus.indexOf(reference.sensor.occupiedMU!));
          expect(dense.sensor.aabb.min.toArray()).toEqual(reference.sensor.aabb.min.toArray());
          expect(dense.sensor.aabb.max.toArray()).toEqual(reference.sensor.aabb.max.toArray());
          expect(events[0]).toEqual(events[1]);
        }
        expect(bounds).toHaveBeenCalledTimes(4);
        expect(events[0]).toContain(true); // scenario keeps the sensor occupied; event parity vs reference is asserted per tick above
      } finally { dense.dispose(); reference.dispose(); }
    });
  }

  it('detects frozen-local/manual-world matrices, reparenting and explicit bounds edits', () => {
    const node = new Object3D(), parent = new Object3D(); parent.add(node);
    node.updateMatrix(); node.matrixAutoUpdate = false;
    const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(1, 1, 1)));
    const bounds = vi.spyOn(sensor.aabb, 'update');
    sensor.updateAABBIfMoved(); sensor.updateAABBIfMoved();
    expect(bounds).toHaveBeenCalledTimes(1);
    parent.position.x = 2; sensor.updateAABBIfMoved();
    expect(sensor.aabb.center.x).toBe(2);
    node.matrixWorldAutoUpdate = false; node.matrixWorld.makeTranslation(3, 0, 0);
    sensor.updateAABBIfMoved(); expect(sensor.aabb.center.x).toBe(3);
    node.matrixWorldAutoUpdate = true;
    const other = new Object3D(); other.position.x = 4; other.add(node);
    sensor.updateAABBIfMoved(); expect(sensor.aabb.center.x).toBe(4);
    sensor.aabb.localCenter.x = 1; sensor.updateAABBIfMoved();
    expect(sensor.aabb.center.x).toBe(5);
    sensor.aabb.halfSize.x = 2; sensor.updateAABBIfMoved();
    expect(sensor.aabb.min.x).toBe(3);
    expect(bounds).toHaveBeenCalledTimes(6);
    sensor.updateAABB(); // Explicit refresh must never be gated by pose.
    expect(bounds).toHaveBeenCalledTimes(7);
  });
});
