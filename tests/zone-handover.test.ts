// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * zone-handover.test.ts — plan-2735: two Hold zones hand an MU over in the SAME
 * tick, before the drives of that tick move the receiving zone.
 *
 * Covers the handover in both registration orders, a receiver on a drive that
 * starts in the handover tick (ContinuousRunner order: logic → hold pass →
 * drives → transport), the flip station in small (180° turns, 5 cycles, no
 * drift), the idempotence of the hold pass against `update()` and the
 * unchanged tick slot of Axis-activated Hold zones.
 */

import { describe, it, expect, vi } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { RVZone } from '../src/core/engine/rv-zone';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { ContinuousRunner } from '../src/core/material-flow/continuous-runner';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

const DT = 1 / 60;
const MU_HALF = new Vector3(0.05, 0.05, 0.05);

interface Cell {
  scene: Scene;
  manager: RVTransportManager;
  store: SignalStore;
}

function cell(): Cell {
  const scene = new Scene();
  const manager = new RVTransportManager();
  manager.scene = scene;
  return { scene, manager, store: new SignalStore() };
}

/** A Signal-activated Hold zone (WhileActive, One — like the flip station). */
function holdZone(c: Cell, name: string, parent: Object3D, at: [number, number, number]): RVZone {
  const node = new Object3D();
  node.name = name;
  node.position.set(...at);
  parent.add(node);
  c.store.register(name, `Signals/${name}`, false);
  const zone = new RVZone(node);
  zone.Size.set(120, 120, 120);
  zone.Detect = true;
  zone.Hold = true;
  zone.HoldAcquire = 'WhileActive';
  zone.HoldCount = 'One';
  zone.Activation = 'Signal';
  zone.ActivationSignal = `Signals/${name}`;
  zone.init({ transportManager: c.manager, signalStore: c.store } as unknown as ComponentContext);
  return zone;
}

function setActive(c: Cell, zone: RVZone, v: boolean): void {
  c.store.setByPath(`Signals/${zone.node.name}`, v);
}

function addMU(c: Cell, name: string, x: number, y = 0, z = 0): RVMovingUnit {
  const node = new Object3D();
  node.name = name;
  node.position.set(x, y, z);
  c.scene.add(node);
  const mu = new RVMovingUnit(node, 'test-source', MU_HALF.clone());
  c.manager.mus.push(mu);
  return mu;
}

function worldPos(n: Object3D): Vector3 {
  n.updateWorldMatrix(true, false);
  return new Vector3().setFromMatrixPosition(n.matrixWorld);
}

/**
 * A ContinuousRunner with a fake core: `drives` advances `step()` while
 * `running` is set — the drive the logic started in the same tick.
 */
function runnerWith(c: Cell, step: () => void): { runner: ContinuousRunner; drive: { running: boolean } } {
  const drive = { running: false };
  const core = {
    early() {},
    drives() { if (drive.running) step(); },
    visuals() {},
  };
  const runner = new ContinuousRunner(c.manager, { tick() {} } as never, core as never);
  return { runner, drive };
}

describe('plan-2735: handover between two Hold zones in the same tick', () => {
  for (const order of ['giver first', 'receiver first'] as const) {
    it(`heldBy changes without a free tick (${order})`, () => {
      const c = cell();
      // Both zones at the same place; the registration order decides who ticks first.
      const giverFirst = order === 'giver first';
      const first = holdZone(c, giverFirst ? 'X' : 'Y', c.scene, [0, 0, 0]);
      const second = holdZone(c, giverFirst ? 'Y' : 'X', c.scene, [0, 0, 0]);
      const x = giverFirst ? first : second;
      const y = giverFirst ? second : first;
      const mu = addMU(c, 'part', 0);
      setActive(c, x, true);
      c.manager.update(DT);
      expect(x.held).toEqual([mu]);

      // Receiver closes while the giver still holds (flip station: clamp both).
      setActive(c, y, true);
      c.manager.update(DT);
      expect(x.held).toEqual([mu]);
      expect(y.held).toHaveLength(0);

      // Giver opens: the receiver takes the MU in this very tick.
      setActive(c, x, false);
      c.manager.update(DT);
      expect(x.held).toHaveLength(0);
      expect(y.held).toEqual([mu]);
      expect(mu.heldBy).toBe('zone');
      expect(mu.node.parent).toBe(y.node);
    });
  }

  it('a receiver on a drive that starts in the handover tick takes the MU in the pose before the motion, then carries it', () => {
    const c = cell();
    const axis = new Object3D();
    axis.name = 'Axis';
    c.scene.add(axis);
    const x = holdZone(c, 'X', c.scene, [0, 0, 0]);
    const y = holdZone(c, 'Y', axis, [0, 0, 0]);
    const mu = addMU(c, 'part', 0);
    // 10 mm per tick along +X — the flip arm at 400 mm radius and 90°/s.
    const { runner, drive } = runnerWith(c, () => { axis.position.x += 0.01; });
    setActive(c, x, true);
    runner.tick(DT);
    setActive(c, y, true);
    runner.tick(DT);
    expect(x.held).toEqual([mu]);

    // One logic tick: giver opens, and the drive under the receiver starts.
    setActive(c, x, false);
    drive.running = true;
    runner.tick(DT);
    expect(y.held).toEqual([mu]);
    expect(mu.node.parent).toBe(y.node);
    // Relative pose to Y = the pose before the motion: no offset.
    expect(mu.node.position.x).toBeCloseTo(0, 9);
    expect(mu.node.position.y).toBeCloseTo(0, 9);
    expect(mu.node.position.z).toBeCloseTo(0, 9);

    for (let i = 0; i < 10; i++) runner.tick(DT);
    expect(y.held).toEqual([mu]);
    expect(worldPos(mu.node).x).toBeCloseTo(worldPos(axis).x, 9);
    expect(worldPos(mu.node).x).toBeCloseTo(0.11, 9);
  });

  it('flip station in small: nest → arm → 180° → other nest and back, 5 cycles, no loose MU, drift ≤ 1 mm', () => {
    const c = cell();
    const pivot = new Object3D();
    pivot.name = 'Pivot';
    c.scene.add(pivot);
    const R = 0.4;
    // Registration order of the model: Nest1, Nest2, FlipArm.
    const nest1 = holdZone(c, 'Nest1', c.scene, [R, 0, 0]);
    const nest2 = holdZone(c, 'Nest2', c.scene, [-R, 0, 0]);
    const arm = holdZone(c, 'FlipArm', pivot, [R, 0, 0]);
    const mu = addMU(c, 'holder', R);
    const STEPS = 60; // 180° in 60 ticks = 3°/tick, MU travels ~21 mm per tick
    let dir = 1;
    let left = 0;
    const { runner, drive } = runnerWith(c, () => {
      pivot.rotation.y += dir * Math.PI / STEPS;
      if (--left <= 0) drive.running = false;
    });
    setActive(c, nest1, true);
    runner.tick(DT);
    expect(nest1.held).toEqual([mu]);

    const handTo = (from: RVZone, to: RVZone, turn: number): void => {
      // The receiver clamps first; then one tick: giver opens + the arm turns at once.
      setActive(c, to, true);
      runner.tick(DT);
      expect(from.held).toEqual([mu]);
      setActive(c, from, false);
      if (turn !== 0) { dir = turn; left = STEPS; drive.running = true; }
      runner.tick(DT);
      expect(to.held, `${from.node.name} → ${to.node.name}`).toEqual([mu]);
      expect(mu.heldBy).toBe('zone');
      while (drive.running) runner.tick(DT);
      runner.tick(DT);
      expect(to.held).toEqual([mu]);
    };

    for (let cycle = 0; cycle < 5; cycle++) {
      handTo(nest1, arm, 1);      // arm picks up at Nest1 and turns 180°
      handTo(arm, nest2, 0);      // arm sets down at Nest2 (arm stays)
      expect(worldPos(mu.node).distanceTo(new Vector3(-R, 0, 0))).toBeLessThanOrEqual(0.001);
      handTo(nest2, arm, -1);     // arm picks up at Nest2 and turns back
      handTo(arm, nest1, 0);      // arm sets down at Nest1
      expect(worldPos(mu.node).distanceTo(new Vector3(R, 0, 0))).toBeLessThanOrEqual(0.001);
    }
  });
});

describe('plan-2735: hold pass idempotence and tick slot', () => {
  it('holdPass() before update() adds no second edge for a level that does not change within the tick', () => {
    const run = (withPass: boolean): void => {
      const c = cell();
      const y = holdZone(c, 'Y', c.scene, [0, 0, 0]);
      const x = holdZone(c, 'X', c.scene, [0, 0, 0]);
      x.HoldAcquire = 'OnActivate';
      const mu = addMU(c, 'part', 0);
      const acquire = vi.spyOn(x as never, 'acquire' as never);
      const releaseAll = vi.spyOn(x, 'releaseAll');
      const tick = (): void => {
        if (withPass) c.manager.holdPass();
        c.manager.update(DT);
      };
      setActive(c, x, true);
      tick();
      setActive(c, y, true);
      tick();
      setActive(c, x, false);
      tick();
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(releaseAll).toHaveBeenCalledTimes(1);
      expect(y.held).toEqual([mu]);
    };
    run(false);
    run(true);
  });

  it('an Axis-activated Hold zone keeps its transport slot: the hold pass does not touch it', () => {
    const c = cell();
    const node = new Object3D();
    node.name = 'AxisZone';
    c.scene.add(node);
    const zone = new RVZone(node);
    zone.Size.set(120, 120, 120);
    zone.Hold = true;
    zone.Activation = 'Axis';
    zone.AxisFrom = -1;
    zone.AxisTo = 1;
    zone.ActivationDrive = {
      currentPosition: 0, isRunning: false, jogForward: false, jogBackward: false, claimedMoveThisTick: false,
    } as never;
    zone.init({ transportManager: c.manager, signalStore: c.store } as unknown as ComponentContext);
    const mu = addMU(c, 'part', 0);
    c.manager.holdPass();
    expect(zone.held).toHaveLength(0);
    c.manager.update(DT);
    expect(zone.held).toEqual([mu]);
  });
});

describe('plan-2735 review: MUs and releases that arrive after the hold pass', () => {
  for (const mode of ['WhileActive', 'OnActivate'] as const) {
    it(`an MU that appears between hold pass and transport is acquired in that tick (${mode}, runner)`, () => {
      const c = cell();
      const zone = holdZone(c, 'Z', c.scene, [0, 0, 0]);
      zone.HoldAcquire = mode;
      const node = new Object3D();
      node.name = 'late';
      c.scene.add(node);
      const late = new RVMovingUnit(node, 'test-source', MU_HALF.clone());
      // The fake drive loop "spawns" the MU: after the hold pass, before update() — like a source.
      const { runner, drive } = runnerWith(c, () => { c.manager.mus.push(late); drive.running = false; });
      if (mode === 'WhileActive') { setActive(c, zone, true); runner.tick(DT); }
      expect(zone.held).toHaveLength(0);
      if (mode === 'OnActivate') setActive(c, zone, true); // rising edge in the spawn tick
      drive.running = true;
      runner.tick(DT);
      expect(zone.held).toEqual([late]);
    });
  }

  for (const order of ['axis first', 'signal first'] as const) {
    for (const mode of ['WhileActive', 'OnActivate'] as const) {
      it(`an Axis zone hands over to a Signal zone in the same tick (${order}, ${mode})`, () => {
        const c = cell();
        const drive = { currentPosition: 0, isRunning: false, jogForward: false, jogBackward: false, claimedMoveThisTick: false };
        const axisZone = (): RVZone => {
          const node = new Object3D();
          node.name = 'AxisGiver';
          c.scene.add(node);
          const z = new RVZone(node);
          z.Size.set(120, 120, 120);
          z.Hold = true;
          z.HoldAcquire = 'WhileActive';
          z.HoldCount = 'One';
          z.Activation = 'Axis';
          z.AxisFrom = -1;
          z.AxisTo = 1;
          z.ActivationDrive = drive as never;
          z.init({ transportManager: c.manager, signalStore: c.store } as unknown as ComponentContext);
          return z;
        };
        const giver = order === 'axis first' ? axisZone() : null;
        const receiver = holdZone(c, 'Receiver', c.scene, [0, 0, 0]);
        receiver.HoldAcquire = mode;
        const axis = giver ?? axisZone();
        const mu = addMU(c, 'part', 0);
        const { runner } = runnerWith(c, () => {});
        runner.tick(DT);
        expect(axis.held).toEqual([mu]);
        if (mode === 'WhileActive') { setActive(c, receiver, true); runner.tick(DT); expect(axis.held).toEqual([mu]); }
        // One tick: the axis starts (giver falls inactive after the drives) and, for OnActivate, the receiver rises.
        drive.isRunning = true;
        if (mode === 'OnActivate') setActive(c, receiver, true);
        runner.tick(DT);
        expect(axis.held).toHaveLength(0);
        expect(receiver.held).toEqual([mu]);
      });
    }
  }
});

describe('plan-2735 D7: activation signals written by the drives', () => {
  it('acquires the MU in the tick when the drive raises the signal', () => {
    const c = cell();
    const zone = holdZone(c, 'Z', c.scene, [0, 0, 0]);
    zone.HoldAcquire = 'OnActivate';
    const mu = addMU(c, 'part', 0);
    const { runner, drive } = runnerWith(c, () => setActive(c, zone, true));

    drive.running = true;
    runner.tick(DT);
    expect(zone.held).toEqual([mu]);
  });

  it('releases the MU in the tick when the drive lowers the signal', () => {
    const c = cell();
    const zone = holdZone(c, 'Z', c.scene, [0, 0, 0]);
    zone.HoldAcquire = 'OnActivate';
    const mu = addMU(c, 'part', 0);
    const { runner, drive } = runnerWith(c, () => setActive(c, zone, false));
    setActive(c, zone, true);
    runner.tick(DT);
    expect(zone.held).toEqual([mu]);

    drive.running = true;
    runner.tick(DT);
    expect(zone.held).toHaveLength(0);
  });

  for (const order of ['giver first', 'receiver first'] as const) {
    it(`an active WhileActive receiver takes the MU in the tick when the drives deactivate the giver (${order})`, () => {
      const c = cell();
      const giver = order === 'giver first' ? holdZone(c, 'X', c.scene, [0, 0, 0]) : null;
      const y = holdZone(c, 'Y', c.scene, [0, 0, 0]);
      const x = giver ?? holdZone(c, 'X', c.scene, [0, 0, 0]);
      const mu = addMU(c, 'part', 0);
      const { runner, drive } = runnerWith(c, () => setActive(c, x, false));
      setActive(c, x, true);
      runner.tick(DT);
      setActive(c, y, true);
      runner.tick(DT);
      expect(x.held).toEqual([mu]);
      expect(y.held).toHaveLength(0);

      drive.running = true;
      runner.tick(DT);
      expect(x.held).toHaveLength(0);
      expect(y.held).toEqual([mu]);
      expect(mu.node.parent).toBe(y.node);

      const acquire = vi.spyOn(y as never, 'acquire' as never);
      runner.tick(DT);
      expect(y.held).toEqual([mu]);
      expect(acquire).toHaveBeenCalledTimes(1);
    });
  }

  it('a pulse raised by the logic and dropped by the drives in one tick ends released', () => {
    const c = cell();
    const zone = holdZone(c, 'Z', c.scene, [0, 0, 0]);
    zone.HoldAcquire = 'OnActivate';
    const mu = addMU(c, 'part', 0);
    const { runner, drive } = runnerWith(c, () => setActive(c, zone, false));
    setActive(c, zone, true);
    drive.running = true;
    runner.tick(DT);
    expect(zone.held).toHaveLength(0);
    expect(mu.heldBy).toBeNull();
  });
});
