// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #468 guard (2026-11-20): a station that stops a conveyor on its part count
 * must HOLD the part in DES.
 *
 * Conveyor `des.onArrival` → `onPartAtSensor` writes `Flow.PartCount` and, in the
 * SAME event, `tryRelease` reads `Flow.Run` — still true, so the part leaves. The
 * station logic reading `PartCount` is a settle participant; its settle runs at
 * `SETTLE_PRIORITY`, after every model event of that time, so its `Run=false`
 * lands on an empty belt (continuous holds the part, DES does not: the concept
 * cell's two-station parity is 44 % off).
 *
 * Decision (DES, 20.11.2026): fixed by plan-2464 4c (ordered evaluation), not on
 * the conveyor: "A component that writes a signal in an event that a settle
 * participant reads makes its hand-off decision only after that settle; without a
 * reader the event sequence stays bit-identical." The `it.fails` below turns
 * green — and must then become a plain `it` — once 4c is in.
 */

import '../../src/behaviors/Conveyor';
import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import type { SignalValue } from '../../src/interfaces/base-industrial-interface';
import { resetDESMUCounter } from '../../src/plugins/des/rv-des-mu';
import { runnerFixture } from './runner-fixture';

/** Source → Conveyor → Sink (one part); `stopOnPart` adds the settle participant. */
function world(stopOnPart: boolean) {
  resetDESMUCounter();
  const scene = new Scene();
  const add = (name: string, kind: string, props = {}) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = { [kind]: props }; scene.add(node); return node;
  };
  const src = add('Source', 'Source', { Interval: 1, LimitNumber: true, MaxNumberMUs: 1 });
  src.position.z = -1;
  const conv = add('Conveyor', 'Conveyor', { TargetSpeed: 900 });
  const belt = new Mesh(new BoxGeometry(1, 0.1, 1)); belt.name = 'Transport-X'; conv.add(belt);
  const sensor = new Object3D(); sensor.name = 'Sensor'; conv.add(sensor);
  const sink = add('Sink', 'Sink');
  sink.position.z = 1;
  for (const [owner, name, z] of [[src, 'Snap-ZP-convroll', 0.5], [conv, 'Snap-ZN-convroll', -0.5],
    [conv, 'Snap-ZP-convroll', 0.5], [sink, 'Snap-ZN-convroll', -0.5]] as const) {
    const s = new Object3D(); s.name = name; s.position.z = z; owner.add(s);
  }
  const fx = runnerFixture(scene);
  const line = ['Source', 'Conveyor', 'Sink'].map(n => fx.components.find(c => c.node.name === n)!);
  for (let i = 1; i < line.length; i++) { line[i - 1].nextComponents = [line[i]]; line[i].previousComponents = [line[i - 1]]; }

  let consumed = 0;
  fx.runner.simEvents.onMuArrived!('#468/Test', (e) => { if (e.componentKey === line[2].desId) consumed++; });
  fx.runner.start([], { root: scene, host: fx.host });

  const store = fx.signalStore;
  const nameOf = (key: string): string | undefined =>
    [...store.getAll().keys()].find(n => n === `Flow.${key}` || n.endsWith(`/Flow.${key}`));
  const partCount = nameOf('PartCount');
  const run = nameOf('Run');
  let stops = 0;
  if (stopOnPart) {
    expect(partCount, 'Flow.PartCount of the conveyor is in the store').toBeTruthy();
    expect(run, 'Flow.Run of the conveyor is in the store').toBeTruthy();
    // The station logic: a settle participant that reads PartCount and stops the belt.
    fx.runner.simEvents.registerEventParticipant('test.468-station', 10, {
      readSet: () => [partCount!],
      settle: (_t: number, image: ReadonlyMap<string, SignalValue>) => {
        if (Number(image.get(partCount!) ?? 0) < 1 || store.get(run!) === false) return false;
        store.set(run!, false, 0);
        stops++;
        return true;
      },
      dueTime: () => null,
    });
  }
  const runUntil = (t: number) => { let g = 0; while (fx.manager.currentTime < t && g++ < 100000) fx.manager.processAnimated(0.25); };
  return { fx, conveyor: line[1], runUntil, consumed: () => consumed, stops: () => stops, run: () => (run ? store.get(run) : undefined) };
}

describe('LOP #468: conveyor + settle participant stopping it on PartCount', () => {
  it('without the participant the part passes to the sink (setup check)', () => {
    const w = world(false);
    w.runUntil(30);
    expect(w.consumed()).toBe(1);
  });

  it('the participant sees the part count and stops the belt', () => {
    const w = world(true);
    w.runUntil(30);
    expect(w.stops()).toBe(1);
    expect(w.run()).toBe(false);
  });

  // Flips with plan-2464 4c — then turn it into a plain `it` (LOP #468).
  it.fails('#468: the stopped conveyor HOLDS the part in DES (as continuous does)', () => {
    const w = world(true);
    w.runUntil(30);
    expect(w.consumed(), 'the part must not reach the sink').toBe(0);
    expect(w.conveyor.currentLoad, 'the part stays on the conveyor').toBe(1);
  });
});
