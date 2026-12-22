// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push.test.ts — plan-2325 Phase 1: `TransportStopper.Push`.
 *
 * Tests 9.1–9.4, 9.3b, 9.3c, 9.3d and 9.4c of the plan: a moving box that pushes
 * the free MUs it moves into — swept, with a deterministic cascade, a visible
 * warning at a fixed obstacle, a contact end when the box dives below the part,
 * the never-pushed MU classes, the belt clamp with and without accumulation,
 * the tick order (new MUs, zones), the `PreciseTiming` sweep and the explicit
 * discontinuities. Same deterministic style as `transport-accumulation.test.ts`:
 * synchronous fixed-dt loops over `manager.update(dt)`.
 */

import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { loadStopperPush } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { Object3D, Scene, Vector3 } from 'three';
import { RVTransportStopper, STOPPER_PUSH_BLOCKED_CODE } from '../src/core/engine/rv-transport-stopper';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVZone } from '../src/core/engine/rv-zone';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import { setComponentInstance } from '../src/core/engine/rv-component-registry';
import { PUSH_CONTACT_EPS } from '../src/core/engine/rv-stopper-push';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

// plan-2325: the push step and the replica builder are lazy modules — load them once up front.
beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });

const DT = 1 / 60;
const MU_HALF = new Vector3(0.05, 0.05, 0.05);
const TOL = 1e-6;

function createManager(): RVTransportManager {
  const m = new RVTransportManager();
  m.scene = new Scene();
  return m;
}

function createMU(manager: RVTransportManager, name: string, x: number, y = 0.15, z = 0): RVMovingUnit {
  const node = new Object3D();
  node.name = name;
  node.position.set(x, y, z);
  const mu = new RVMovingUnit(node, 'test-source', MU_HALF.clone());
  manager.mus.push(mu);
  return mu;
}

/** A pushing stopper box (default 20 × 100 × 200 mm) on its own axis node. */
function createStopper(
  manager: RVTransportManager, x: number, y = 0.15, z = 0, push = true, size: [number, number, number] = [20, 100, 200],
): { stopper: RVTransportStopper; axis: Object3D } {
  const axis = new Object3D();
  axis.position.set(x, y, z);
  const stopper = new RVTransportStopper(axis);
  stopper.Size.set(...size);
  stopper.Push = push;
  stopper.init({ transportManager: manager } as never);
  return { stopper, axis };
}

function createSurface(speed: number, dir = new Vector3(1, 0, 0), accumulate = true): RVTransportSurface {
  const node = new Object3D();
  node.position.set(0, 0, 0);
  const surface = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(5, 0.1, 5)));
  surface.TransportDirection.copy(dir);
  surface.Radial = false;
  surface.TextureScale = 1;
  surface.HeightOffsetOverride = 0;
  surface.Accumulate = accumulate;
  surface.reapplyConfig();
  surface.initTransport();
  surface.drive = { currentSpeed: speed, name: 'mock-drive' } as unknown as RVTransportSurface['drive'];
  return surface;
}

/** Move the stopper axis by (dx, dz) per tick for `ticks` ticks. */
function drive(manager: RVTransportManager, axis: Object3D, ticks: number, dx: number, dz = 0, each?: () => void): void {
  for (let i = 0; i < ticks; i++) {
    axis.position.x += dx;
    axis.position.z += dz;
    manager.update(DT);
    each?.();
  }
}

const pushProblems = () => getProblems().filter((p) => p.code === STOPPER_PUSH_BLOCKED_CODE);

afterEach(() => {
  clearAllProblems();
  RVTransportSurface.accumulateDefault = true;
});

describe('9.1 TransportStopper.Push — the basic push', () => {
  it('a moving pushing stopper carries a free MU at its front face, at its own speed', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const { stopper, axis } = createStopper(manager, 0);
    manager.update(DT); // history
    const step = 0.02;
    let prevX = mu.getWorldPosition(new Vector3()).x;
    let contactTicks = 0;
    drive(manager, axis, 40, step, 0, () => {
      const x = mu.getWorldPosition(new Vector3()).x;
      if (x !== prevX) {
        contactTicks++;
        // In contact: rear face sits the contact epsilon in front of the stopper front.
        expect(mu.aabb.min.x - stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
        if (contactTicks > 1) expect(x - prevX).toBeCloseTo(step, 9);
      }
      prevX = x;
    });
    expect(contactTicks).toBeGreaterThan(20);
  });

  it('a stopper without Push moves through a standing MU without moving it', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const { axis } = createStopper(manager, 0, 0.15, 0, false);
    manager.update(DT);
    drive(manager, axis, 40, 0.02);
    expect(mu.getWorldPosition(new Vector3()).x).toBe(0.3);
  });
});

describe('9.2 swept push — no tunnelling', () => {
  it('a step longer than the MU still catches it and puts it in front of the stopper', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const { stopper, axis } = createStopper(manager, 0);
    manager.update(DT);
    axis.position.x = 0.6; // 0.6 m in one tick, the MU is 0.1 m long
    manager.update(DT);
    expect(mu.aabb.min.x - stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });
});

describe('9.3 cascade and obstacle', () => {
  it('two MUs in a row are pushed together and keep their order', () => {
    const manager = createManager();
    const a = createMU(manager, 'a', 0.3);
    const b = createMU(manager, 'b', 0.41);
    const { stopper, axis } = createStopper(manager, 0);
    manager.update(DT);
    drive(manager, axis, 40, 0.02, 0, () => {
      expect(a.aabb.min.x).toBeGreaterThanOrEqual(stopper.bounds.max.x - TOL);
      expect(b.aabb.min.x).toBeGreaterThanOrEqual(a.aabb.max.x - TOL);
    });
    expect(b.aabb.min.x - a.aabb.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });

  it('a fixed obstacle cannot hold the pusher: overlap, exactly one Problems entry, cleared on dispose', () => {
    const manager = createManager();
    const a = createMU(manager, 'a', 0.3);
    createStopper(manager, 0.8, 0.15, 0, false); // fixed obstacle, no Push
    const { stopper, axis } = createStopper(manager, 0);
    manager.update(DT);
    drive(manager, axis, 50, 0.02);
    expect(a.aabb.max.x).toBeGreaterThan(0.79); // pushed into the obstacle face
    expect(pushProblems()).toHaveLength(1);
    expect(pushProblems()[0].severity).toBe('warning');
    drive(manager, axis, 5, 0.02);
    expect(pushProblems()).toHaveLength(1); // once per stopper
    stopper.dispose();
    expect(pushProblems()).toHaveLength(0);
    expect(manager.stoppers.has(stopper)).toBe(false);
  });
});

describe('9.4 contact end, never-pushed MUs, reset', () => {
  it('a stopper diving below the MU underside does not push it (F5)', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const { axis } = createStopper(manager, 0.2);
    manager.update(DT);
    axis.position.set(0.32, -0.01, 0); // down and forward: box top 0.04 < MU bottom 0.10
    manager.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBe(0.3);
  });

  it('gripped / held, physics-owned and marked MUs are never pushed (F3)', () => {
    const manager = createManager();
    const held = createMU(manager, 'held', 0.3, 0.15, 0);
    held.heldBy = 'grip';
    const phys = createMU(manager, 'phys', 0.3, 0.15, 0.5);
    phys.owner = 'rapier';
    const marked = createMU(manager, 'marked', 0.3, 0.15, 1.0);
    const { axis } = createStopper(manager, 0, 0.15, 0.5, true, [20, 100, 1400]);
    manager.update(DT);
    marked.markedForRemoval = true;
    drive(manager, axis, 30, 0.02);
    expect(held.getWorldPosition(new Vector3()).x).toBe(0.3);
    expect(phys.getWorldPosition(new Vector3()).x).toBe(0.3);
    expect(marked.getWorldPosition(new Vector3()).x).toBe(0.3);
  });

  it('a passive load rides along with its pushed carrier', () => {
    const manager = createManager();
    const carrier = createMU(manager, 'carrier', 0.3);
    const loadNode = new Object3D();
    loadNode.position.set(0, 0.1, 0);
    carrier.node.add(loadNode);
    const load = new RVMovingUnit(loadNode, 'test-source', MU_HALF.clone());
    load.loadedOn = carrier;
    carrier.loadedMus.push(load);
    const { axis } = createStopper(manager, 0);
    manager.update(DT);
    drive(manager, axis, 30, 0.02);
    const c = carrier.getWorldPosition(new Vector3());
    const l = load.getWorldPosition(new Vector3());
    expect(c.x).toBeGreaterThan(0.4);
    expect(l.x).toBeCloseTo(c.x, 9);
  });
});

describe('9.3b belts and directions', () => {
  for (const accumulate of [true, false]) {
    it(`a counter-running belt never drives the pushed MU into the dog (Accumulate=${accumulate})`, () => {
      const manager = createManager();
      manager.surfaces.push(createSurface(-300, new Vector3(1, 0, 0), accumulate));
      const mu = createMU(manager, 'part', 0.3);
      const { stopper, axis } = createStopper(manager, 0);
      manager.update(DT);
      let contact = false;
      drive(manager, axis, 60, 0.01, 0, () => {
        if (mu.aabb.min.x - stopper.bounds.max.x < 0.01) contact = true;
        if (contact) expect(mu.aabb.min.x).toBeGreaterThanOrEqual(stopper.bounds.max.x - TOL);
      });
      expect(contact).toBe(true);
    });

    it(`a faster co-running belt carries the MU ahead of the dog (Accumulate=${accumulate})`, () => {
      const manager = createManager();
      manager.surfaces.push(createSurface(1200, new Vector3(1, 0, 0), accumulate));
      const mu = createMU(manager, 'part', 0.12);
      const { stopper, axis } = createStopper(manager, 0);
      manager.update(DT);
      drive(manager, axis, 30, 0.01, 0, () => {
        expect(mu.aabb.min.x).toBeGreaterThanOrEqual(stopper.bounds.max.x - TOL);
      });
      expect(mu.aabb.min.x - stopper.bounds.max.x).toBeGreaterThan(0.2);
    });
  }

  it('pushes in negative and diagonal directions', () => {
    const neg = createManager();
    const a = createMU(neg, 'a', -0.3);
    const s1 = createStopper(neg, 0);
    neg.update(DT);
    drive(neg, s1.axis, 30, -0.02);
    expect(s1.stopper.bounds.min.x - a.aabb.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);

    const diag = createManager();
    const b = createMU(diag, 'b', 0.3, 0.15, 0.3);
    const s2 = createStopper(diag, 0, 0.15, 0, true, [100, 100, 100]);
    diag.update(DT);
    const k = 0.02 / Math.SQRT2;
    drive(diag, s2.axis, 30, k, k);
    const p = b.getWorldPosition(new Vector3());
    expect(p.x).toBeGreaterThan(0.35);
    expect(p.x - 0.3).toBeCloseTo(p.z - 0.3, 6); // pushed along the diagonal
  });

  it('three MUs cascade; two dogs push their own parts', () => {
    const manager = createManager();
    const a = createMU(manager, 'a', 0.3);
    const b = createMU(manager, 'b', 0.42);
    const c = createMU(manager, 'c', 0.53);
    const d = createMU(manager, 'd', 0.3, 0.15, 1);
    const s1 = createStopper(manager, 0);
    const s2 = createStopper(manager, 0, 0.15, 1);
    manager.update(DT);
    for (let i = 0; i < 40; i++) {
      s1.axis.position.x += 0.02;
      s2.axis.position.x += 0.01;
      manager.update(DT);
    }
    expect(b.aabb.min.x - a.aabb.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
    expect(c.aabb.min.x - b.aabb.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
    expect(d.aabb.min.x - s2.stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });
});

describe('9.3c order within the tick', () => {
  it('on the grid path, an MU added in the contact tick is pushed in that tick', () => {
    const manager = createManager();
    manager.bruteForceThreshold = 0;
    for (let i = 0; i < 10; i++) createMU(manager, `far${i}`, 10 + i, 0.15, 10);
    const { stopper, axis } = createStopper(manager, 0);
    manager.update(DT);
    const late = createMU(manager, 'late', 0.15);
    axis.position.x = 0.2;
    manager.update(DT);
    expect(late.aabb.min.x - stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });

  it('a Block zone switched on in the push tick is seen (warning); switched off it is not', () => {
    for (const on of [true, false]) {
      clearAllProblems();
      const manager = createManager();
      const mu = createMU(manager, 'part', 0.3);
      const zAxis = new Object3D();
      zAxis.position.set(0.4, 0.15, 0);
      const zone = new RVZone(zAxis);
      zone.Size.set(20, 300, 300);
      zone.Block = true;
      zone.Activation = on ? 'Signal' : 'Always';
      manager.zones.add(zone);
      const { axis } = createStopper(manager, 0.24);
      manager.update(DT);
      zone.Activation = on ? 'Always' : 'Signal';
      axis.position.x = 0.3;
      manager.update(DT);
      expect(mu.getWorldPosition(new Vector3()).x).toBeGreaterThan(0.3);
      expect(pushProblems(), `zone switched ${on ? 'on' : 'off'}`).toHaveLength(on ? 1 : 0);
    }
  });

  it('a Hold zone switched on in the push tick takes the MU before the push', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const zAxis = new Object3D();
    zAxis.position.set(0.3, 0.15, 0);
    const zone = new RVZone(zAxis);
    zone.Size.set(300, 300, 300);
    zone.Hold = true;
    zone.Activation = 'Signal';
    manager.zones.add(zone);
    const { axis } = createStopper(manager, 0.2);
    manager.update(DT);
    zone.Activation = 'Always';
    axis.position.x = 0.3;
    manager.update(DT);
    expect(mu.heldBy).toBe('zone');
    expect(mu.getWorldPosition(new Vector3()).x).toBeCloseTo(0.3, 9);
  });
});

describe('9.3d PreciseTiming sweep (F12)', () => {
  for (const belt of [false, true]) {
    it(`a part pushed through a PreciseTiming sensor within one tick raises the edge (${belt ? 'with' : 'without'} belt)`, () => {
      const manager = createManager();
      if (belt) manager.surfaces.push(createSurface(60));
      const sensorNode = new Object3D();
      sensorNode.position.set(0.5, 0.15, 0);
      const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(0.001, 0.2, 0.2)));
      sensor.PreciseTiming = true;
      manager.sensors.push(sensor);
      const changes: boolean[] = [];
      sensor.onChanged = (v: boolean) => changes.push(v);
      createMU(manager, 'part', 0.3);
      const { axis } = createStopper(manager, 0.24);
      manager.update(DT);
      axis.position.x = 0.7; // pushes the part from 0.3 to ~0.76 — through the sensor at 0.5
      manager.update(DT);
      expect(changes[0]).toBe(true);
    });
  }
});

describe('9.4c discontinuities (F14)', () => {
  it('a long regular travel pushes; a jump of the drive moving the stopper does not', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const carriage = new Object3D();
    const fakeDrive = { discontinuityRev: 0 };
    setComponentInstance(carriage, fakeDrive);
    const axis = new Object3D();
    axis.position.set(0, 0.15, 0);
    carriage.add(axis);
    const stopper = new RVTransportStopper(axis);
    stopper.Size.set(20, 100, 200);
    stopper.Push = true;
    manager.stoppers.add(stopper);
    manager.update(DT);
    manager.update(DT);
    // Drive position overwrite: the carriage jumps over the part.
    carriage.position.x = 0.6;
    fakeDrive.discontinuityRev++;
    manager.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBe(0.3);
    // Back behind the part by a jump, then a long regular step through it pushes.
    carriage.position.x = 0;
    fakeDrive.discontinuityRev++;
    manager.update(DT);
    carriage.position.x = 0.6;
    manager.update(DT);
    expect(mu.aabb.min.x - stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });

  it('a transform op (topology change) and a sim reset do not push', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const { axis } = createStopper(manager, 0);
    manager.update(DT);
    axis.position.x = 0.6;
    manager.notifyTopologyChanged();
    manager.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBe(0.3);

    manager.reset();
    const again = createMU(manager, 'again', 0.3);
    axis.position.x = 0;
    manager.update(DT); // first tick after the reset: no history
    expect(again.getWorldPosition(new Vector3()).x).toBe(0.3);
  });

  it('a layout-transform-update event marks the stopper discontinuous', () => {
    const manager = createManager();
    const mu = createMU(manager, 'part', 0.3);
    const axis = new Object3D();
    axis.position.set(0, 0.15, 0);
    const stopper = new RVTransportStopper(axis);
    stopper.Size.set(20, 100, 200);
    stopper.Push = true;
    const listeners: (() => void)[] = [];
    const events = { on: (_e: string, cb: () => void) => { listeners.push(cb); return () => {}; } };
    stopper.init({ transportManager: manager, events } as never);
    manager.update(DT);
    axis.position.x = 0.6;
    for (const cb of listeners) cb();
    manager.update(DT);
    expect(mu.getWorldPosition(new Vector3()).x).toBe(0.3);
  });
});
