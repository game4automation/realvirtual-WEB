// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #496 — a Grip picked by signal (and by a PartToGrip sensor) must find an
 * INSTANCED MU within range like a clone MU: the instance is promoted to a clone
 * (same path as DirectlyGrip, plan-2016 S4) and held.
 *
 *   Cell
 *    ├─ Part (mesh, MU template)             at (-3, 0, 0)
 *    ├─ Free  Source { ThisObjectAsMU: Part } at (0, 1, 0)  (destination-free: instanced)
 *    ├─ Grip  Grip { SignalPick, GripRange 1000 }  at (0, 1, 0)
 *    └─ Signals/PickSig  PLCOutputBool
 */

import { describe, it, expect, afterEach } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import type { RVGrip } from '../src/core/engine/rv-grip';
import { CR, node, sceneToGlb } from './helpers/migrate-769-fixtures';

async function load(opts: { sensor?: boolean; gripX?: number } = {}) {
  const scene = new Scene();
  scene.name = 'Cell';
  const part = new Mesh(new BoxGeometry(0.4, 0.4, 0.3), new MeshBasicMaterial());
  part.name = 'Part';
  part.position.set(-3, 0, 0);
  part.userData.realvirtual = { MU: {} };
  const free = node('Free', { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false, GenerateMU: true } });
  free.position.set(0, 1, 0);
  const signals = node('Signals');
  signals.add(node('PickSig', { PLCOutputBool: { Name: 'PickSig', Status: { Value: false } } }));
  const grip = node('Grip', {
    Grip: {
      GripRange: 1000, OneBitControl: false, DirectlyGrip: false,
      SignalPick: CR('Signals/PickSig', 'PLCOutputBool'),
      ...(opts.sensor ? { PartToGrip: CR('Sens', 'Sensor') } : {}),
    },
  });
  grip.position.set(opts.gripX ?? 0, 1, 0);
  scene.add(part, free, signals, grip);
  if (opts.sensor) {
    const sens = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
    sens.name = 'Sens';
    sens.position.set(0, 1, 0);
    sens.userData.realvirtual = { Sensor: {} };
    scene.add(sens);
  }
  const buf = await sceneToGlb(scene);
  const result = await loadBakedGLB('grip-instanced.glb', new Scene(), { data: buf.slice(0), loadKinematicsSidecar: false, expectChunks: false });
  const tm = result.transportManager;
  tm.update(1 / 60);
  const gripC = tm.grips.find((g) => g.node.name === 'Grip') as RVGrip;
  return { result, tm, grip: gripC, source: tm.sources.find((s) => s.node.name === 'Free')! };
}

const worldPos = (o: Object3D) => { o.updateWorldMatrix(true, false); return o.getWorldPosition(new Vector3()); };

afterEach(() => clearAllProblems());

describe('LOP #496 — Grip picks an instanced MU', () => {
  it('signal pick: the instanced MU within range is promoted and held, and follows the grip', async () => {
    const { result, tm, grip, source } = await load();
    expect(source.useInstancing, 'Part is instanceable').toBe(true);
    const inst = tm.mus.filter((m) => m.isInstanced);
    expect(inst.length, 'one instanced MU spawned').toBe(1);
    result.signalStore.set('PickSig', true);
    tm.update(1 / 60);
    expect(grip.grippedMUs.length).toBe(1);
    const held = grip.grippedMUs[0];
    expect(held.isInstanced).toBe(false);
    expect(held.node.parent).toBe(grip.node);
    expect(held.heldBy).toBe('grip');
    expect(tm.mus.some((m) => m.isInstanced), 'no instance left').toBe(false);
    grip.node.position.y += 0.3;
    grip.node.updateMatrix();
    tm.update(1 / 60);
    expect(worldPos(held.node).y).toBeGreaterThan(1.25);
    expect(tm.totalSpawned).toBe(1);
  });

  it('signal pick: an instanced MU out of range is not picked', async () => {
    const { result, tm, grip } = await load({ gripX: 5 });
    result.signalStore.set('PickSig', true);
    tm.update(1 / 60);
    expect(grip.grippedMUs).toEqual([]);
    expect(tm.mus.filter((m) => m.isInstanced).length).toBe(1);
  });

  it('PartToGrip sensor + signal pick: the instanced MU in the sensor is promoted and held', async () => {
    const { result, tm, grip } = await load({ sensor: true });
    result.signalStore.set('PickSig', true);
    tm.update(1 / 60);
    expect(grip.grippedMUs.length).toBe(1);
    expect(grip.grippedMUs[0].isInstanced).toBe(false);
  });
});
