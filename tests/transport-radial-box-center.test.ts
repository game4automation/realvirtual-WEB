// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Mesh, MeshBasicMaterial, Object3D, RingGeometry, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';

const DT = 1 / 60;
const TAU = 2 * Math.PI;
const PIVOT = new Vector3(-0.718, 0.7, 0.718);
const INNER = 0.82;
const OUTER = 1.44;
const MID = (INNER + OUTER) / 2;
const HEIGHT = PIVOT.y + 0.05;

function librarySurface(index: number, speed: number, full: boolean): RVTransportSurface {
  const node = new Object3D();
  node.position.copy(PIVOT);
  node.rotation.y = -index * TAU / 4;
  const ring = new RingGeometry(INNER, OUTER, full ? 96 : 24, 1, -TAU / 4, full ? TAU : TAU / 4);
  ring.rotateX(-Math.PI / 2);
  node.add(new Mesh(ring, new MeshBasicMaterial()));
  node.updateMatrixWorld(true);
  const half = full ? OUTER : OUTER / 2;
  const offset = full ? 0 : half;
  const box = AABB.fromHalfSize(node, new Vector3(half, 0.02, half), new Vector3(offset, -0.02, offset));
  const surface = new RVTransportSurface(node, box);
  surface.TransportDirection.set(0, 1, 0);
  surface.Radial = true;
  surface.reapplyConfig();
  surface.initTransport();
  // Same synthetic library placement as the plan-675 radius-hold fixture.
  (surface as unknown as { _belongsToLibraryObject: boolean })._belongsToLibraryObject = true;
  surface.drive = { currentSpeed: speed } as RVTransportSurface['drive'];
  return surface;
}

function setup(speed: number, offset: number, radius: number, full = false) {
  const manager = new RVTransportManager();
  manager.scene = new Scene();
  const surfaces = (full ? [0] : [0, 1, 2, 3]).map(i => librarySurface(i, speed, full));
  manager.surfaces.push(...surfaces);

  const parent = new Group();
  parent.position.set(0.35, 0.12, -0.27);
  parent.rotation.y = Math.PI / 3;
  manager.scene.add(parent);
  const node = new Object3D();
  parent.add(node);
  node.rotation.y = -Math.PI / 4;
  const localCenter = new Vector3(offset, 0, 0);
  const start = new Vector3(PIVOT.x + radius / Math.SQRT2, HEIGHT, PIVOT.z + radius / Math.SQRT2);
  node.position.copy(parent.worldToLocal(start)).sub(localCenter.clone().applyQuaternion(node.quaternion));
  node.updateMatrixWorld(true);
  const mu = new RVMovingUnit(node, 'probe', new Vector3(0.15, 0.05, 0.2), localCenter.clone());
  manager.mus.push(mu);

  // Independent of the transport AABB and MU pose accessors. Read the actual
  // transformed point, including both the parent and the clone's rotation.
  const point = new Vector3();
  const center = () => node.localToWorld(point.copy(localCenter));
  return { manager, mu, surfaces, center };
}

function radius(p: Vector3): number {
  return Math.hypot(p.x - PIVOT.x, p.z - PIVOT.z);
}

function angle(p: Vector3): number {
  return Math.atan2(PIVOT.z - p.z, p.x - PIVOT.x);
}

describe('plan-2753 — radial centring of the world collider box', () => {
  it.each([90, -90])('holds a 300 mm offset box for 20 laps at %i degrees/s', speed => {
    const { manager, mu, surfaces, center } = setup(speed, 0.3, MID);
    const owners = new Set<RVTransportSurface>();
    let previous = angle(center());
    let travel = 0;
    let maxDeviationMm = 0;
    let maxHeightChange = 0;
    // Allow one extra lap of time, but count only signed travel of the box.
    const limit = Math.ceil(21 * 360 / (Math.abs(speed) * DT));
    for (let tick = 0; tick < limit && travel < 20 * TAU; tick++) {
      manager.update(DT);
      if (!mu.currentSurface) throw new Error(`Lost surface contact at tick ${tick}`);
      owners.add(mu.currentSurface);
      const p = center();
      const current = angle(p);
      const step = current - previous;
      travel += Math.sign(speed) * Math.atan2(Math.sin(step), Math.cos(step));
      previous = current;
      maxDeviationMm = Math.max(maxDeviationMm, Math.abs(radius(p) - MID) * 1000);
      maxHeightChange = Math.max(maxHeightChange, Math.abs(p.y - HEIGHT));
    }
    expect(maxDeviationMm).toBeLessThanOrEqual(2);
    expect(travel / TAU).toBeGreaterThanOrEqual(20);
    expect(owners.size).toBe(surfaces.length);
    expect(maxHeightChange).toBeLessThan(1e-9);
  });

  it.each([0, 0.3])('eases an off-centre box by 10% per tick with %f m offset', offset => {
    const { manager, center } = setup(90, offset, MID + 0.1);
    for (let tick = 1; tick <= 10; tick++) {
      manager.update(DT);
      expect(radius(center())).toBeCloseTo(MID + 0.1 * 0.9 ** tick, 6);
    }
  });

  it('carries an offset box around a full library turntable without centring it', () => {
    const { manager, center } = setup(90, 0.3, MID + 0.1, true);
    const start = angle(center());
    for (let tick = 0; tick < 60; tick++) manager.update(DT);
    expect(angle(center()) - start).toBeCloseTo(Math.PI / 2, 6);
    expect(radius(center())).toBeCloseTo(MID + 0.1, 6);
    expect(center().y).toBeCloseTo(HEIGHT, 9);
  });
});
