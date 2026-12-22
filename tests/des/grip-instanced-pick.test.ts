// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #496 regression guard, DES side: a DES run (DESRunner started on the real
 * transport manager, so the grip inventory, pulse watch and snapshot owner are live)
 * where a Source from a primitive spawns an INSTANCED MU and a Grip picks it by signal
 * within range. The instance must be promoted and held. The red proof for the
 * unfixed `findNearestMU` is the continuous test `tests/grip-instanced-pick.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three';
import { loadBakedGLB } from '../helpers/load-baked-glb';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import { CR, node, sceneToGlb } from '../helpers/migrate-769-fixtures';
import { cycleRunnerFixture } from './cycle-runner-fixture';

afterEach(() => clearAllProblems());

describe('LOP #496 - DES run: Grip picks an instanced MU by signal', () => {
  it('holds the promoted MU after the pick signal while the DES runner is running', async () => {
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
    const gripNode = node('Grip', {
      Grip: { GripRange: 1000, OneBitControl: false, SignalPick: CR('Signals/PickSig', 'PLCOutputBool') },
    });
    gripNode.position.set(0, 1, 0);
    scene.add(part, free, signals, gripNode);
    const buf = await sceneToGlb(scene);
    const result = await loadBakedGLB('grip-instanced-des.glb', new Scene(), { data: buf.slice(0), loadKinematicsSidecar: false, expectChunks: false });
    const tm = result.transportManager;
    tm.update(1 / 60);
    const grip = tm.grips.find((g) => g.node.name === 'Grip')!;
    expect(tm.mus.filter((m) => m.isInstanced).length, 'one instanced MU spawned').toBe(1);

    const w = cycleRunnerFixture({ cycleTime: 0.02, host: { transportManager: tm as never, signalStore: result.signalStore } as never });
    w.start();
    result.signalStore.set('PickSig', true);
    for (let i = 0; i < 5; i++) { w.runner.tick(0.02); tm.update(0.02); }

    expect(grip.grippedMUs.length).toBe(1);
    const held = grip.grippedMUs[0];
    expect(held.isInstanced).toBe(false);
    expect(held.heldBy).toBe('grip');
    expect(held.node.parent).toBe(grip.node);
    expect(tm.mus.some((m) => m.isInstanced)).toBe(false);
  });
});
